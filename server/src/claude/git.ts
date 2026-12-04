import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DiffFile, RepoDetection, RepoRef } from '@office/shared';

const AUTHOR = [
  '-c', 'user.name=Pixel Office', '-c', 'user.email=office@localhost',
  '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false',
  // deep repos (ASP.NET Zero templates) exceed Windows' 260-char limit inside worktrees
  '-c', 'core.longpaths=true',
];

interface GitResult { code: number; stdout: string; stderr: string }

function run(cwd: string, args: string[], timeoutMs = 0): Promise<GitResult> {
  return new Promise((resolve) => {
    const child = execFile('git', [...AUTHOR, ...args], {
      cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true, timeout: timeoutMs,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0;
      resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') || (err && code ? '' : err?.message ?? '') });
    });
    child.stdin?.end();
  });
}

async function must(cwd: string, args: string[]): Promise<string> {
  const r = await run(cwd, args);
  if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${(r.stderr || r.stdout).trim()}`);
  return r.stdout.trim();
}

export function slug(text: string): string {
  const s = text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/g, '');
  return s || 'ticket';
}

export async function isRepo(dir: string): Promise<boolean> {
  if (!fs.existsSync(dir)) return false;
  const r = await run(dir, ['rev-parse', '--is-inside-work-tree']);
  return r.code === 0 && r.stdout.trim() === 'true';
}

export async function hasCommit(dir: string): Promise<boolean> {
  if (!fs.existsSync(dir)) return false;
  return (await run(dir, ['rev-parse', '--verify', '-q', 'HEAD'])).code === 0;
}

/** Tracked + untracked-but-not-ignored files, repo-relative with '/' (empty when not a repo). */
export async function lsFiles(dir: string): Promise<string[]> {
  if (!fs.existsSync(dir)) return [];
  const r = await run(dir, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']);
  if (r.code !== 0) return [];
  return [...new Set(r.stdout.split('\0').filter(Boolean))];
}

const SKIP_DIRS = new Set(['node_modules']);

/**
 * Single repo: the folder is inside a git work tree. Otherwise its direct subfolders (no dot-folders/node_modules)
 * that are repos with at least one commit make a multi-repo project (sorted by name). Neither: none.
 */
export async function detectRepos(folder: string): Promise<RepoDetection> {
  if (!fs.existsSync(folder)) return { kind: 'none' };
  if (await isRepo(folder)) return { kind: 'single' };
  let entries: fs.Dirent[] = [];
  try { entries = fs.readdirSync(folder, { withFileTypes: true }); } catch { return { kind: 'none' }; }
  const repos: RepoRef[] = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
    const p = path.join(folder, e.name);
    if (await isRepo(p) && await hasCommit(p)) repos.push({ name: e.name, path: p });
  }
  repos.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return repos.length ? { kind: 'multi', repos } : { kind: 'none' };
}

export async function gitInit(dir: string): Promise<void> {
  const dotGit = path.join(dir, '.git');
  const hadGit = fs.existsSync(dotGit);
  const ignore = path.join(dir, '.gitignore');
  const hadIgnore = fs.existsSync(ignore);
  const wasRepo = await isRepo(dir);
  if (hadGit && !wasRepo) {
    throw new Error(
      `${dir} has a .git that git can't read (e.g. safe.directory/ownership or a corrupt .git) — fix it first: ` +
      `run "git status" in that folder to see the error, or add it with "git config --global --add safe.directory ${dir}".`,
    );
  }
  try {
    if (!wasRepo) await must(dir, ['init']);
    if (!hadIgnore) fs.writeFileSync(ignore, 'node_modules/\ndist/\n.env\n');
    await must(dir, ['add', '-A']);
    await must(dir, ['commit', '--no-verify', '--allow-empty', '-m', 'Initial commit (Pixel Office)']);
  } catch (e) {
    // do not leave a half-initialised repo behind
    if (!hadGit) fs.rmSync(dotGit, { recursive: true, force: true, maxRetries: 3 });
    if (!hadIgnore) fs.rmSync(ignore, { force: true });
    throw new Error(`Could not initialize git in ${dir}: ${(e as Error).message}`);
  }
}

export async function baseInfo(dir: string): Promise<{ branch: string; head: string; clean: boolean }> {
  const branch = await must(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const head = await must(dir, ['rev-parse', 'HEAD']);
  const status = await must(dir, ['status', '--porcelain', '-z', '--untracked-files=all']);
  return { branch, head, clean: status.split('\0').filter(Boolean).every(isOfficeUntracked) };
}

/** Pixel Office's own files in the owner's folder (agent definitions, project map): untracked ones aren't "dirty". */
export const OFFICE_PATHS = ['.claude/agents/', '.claude/office/'];
function isOfficeUntracked(entry: string): boolean {
  return entry.startsWith('?? ') && OFFICE_PATHS.some(p => entry.slice(3).startsWith(p));
}

function suffix(): string {
  return Math.random().toString(36).slice(2, 6).padEnd(4, '0');
}

export async function createWorktree(
  repo: string, wtPath: string, branch: string, baseRef: string,
): Promise<{ branch: string; path: string }> {
  await run(repo, ['worktree', 'prune']);
  let lastErr = '';
  for (let attempt = 0; attempt < 4; attempt++) {
    const sfx = attempt === 0 ? '' : `-${suffix()}`;
    let b = branch;
    let p = wtPath;
    const branchExists = (await run(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])).code === 0;
    const pathBusy = fs.existsSync(wtPath) && fs.readdirSync(wtPath).length > 0;
    if (attempt > 0 || branchExists) b = `${branch}${sfx || `-${suffix()}`}`;
    if (attempt > 0 || pathBusy) p = `${wtPath}${sfx || `-${suffix()}`}`;
    if (fs.existsSync(p) && fs.readdirSync(p).length > 0) continue;
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const r = await run(repo, ['worktree', 'add', p, '-b', b, baseRef]);
    if (r.code === 0) return { branch: b, path: p };
    lastErr = (r.stderr || r.stdout).trim();
  }
  throw new Error(`Could not create a git worktree for ${branch}: ${lastErr}`);
}

/** Add a pattern to the repo's info/exclude (as seen from `wt`) so `commitAll` never picks it up. Idempotent. */
export async function excludePath(wt: string, pattern: string): Promise<void> {
  const rel = await must(wt, ['rev-parse', '--git-path', 'info/exclude']);
  const file = path.resolve(wt, rel);
  const cur = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  if (cur.split(/\r?\n/).some(l => l.trim() === pattern)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${cur && !cur.endsWith('\n') ? '\n' : ''}${pattern}\n`);
}

export async function commitAll(wt: string, message: string): Promise<boolean> {
  await must(wt, ['add', '-A']);
  const st = await must(wt, ['status', '--porcelain']);
  if (st === '') return false;
  await must(wt, ['commit', '--no-verify', '-m', message]);
  return true;
}

export async function diff(repo: string, base: string, branch: string): Promise<DiffFile[]> {
  const range = `${base}...${branch}`;
  const names = await must(repo, ['diff', '--name-only', '-z', range]);
  const files = names.split('\0').filter(Boolean);
  const out: DiffFile[] = [];
  for (const f of files) {
    const r = await run(repo, ['diff', range, '--', f]);
    if (r.code !== 0) throw new Error(`git diff failed: ${r.stderr.trim()}`);
    out.push({ path: f, patch: r.stdout });
  }
  return out;
}

/**
 * Why the owner's uncommitted changes stop a merge of `branch`, or null when they don't. Changes to files the branch
 * doesn't touch (an npm-rewritten package-lock.json, say) stay as they are and the merge goes ahead; a change to a file
 * the branch also changes would be overwritten, and anything staged would end up in the merge commit.
 */
export async function mergeBlockers(repo: string, branch: string): Promise<string | null> {
  const status = await run(repo, ['status', '--porcelain', '-z', '--untracked-files=all']);
  if (status.code !== 0) return 'Pixel Office could not read your project folder\'s git status, so it did not merge.';
  const entries = status.stdout.split('\0');
  const dirty = new Set<string>();
  let staged = false;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!e || isOfficeUntracked(e)) continue;
    const x = e[0];
    dirty.add(e.slice(3));
    if (x !== ' ' && x !== '?') staged = true;
    if (x === 'R' || x === 'C') dirty.add(entries[++i] ?? ''); // -z: a rename's source path is the next entry
  }
  if (staged) return 'Your project folder has staged changes (they would end up in the merge commit), so Pixel Office did not merge.';
  const changed = await run(repo, ['diff', '--name-only', '-z', `HEAD...${branch}`]);
  if (changed.code !== 0) return null; // e.g. the branch is gone: the merge itself reports that
  const overlap = changed.stdout.split('\0').filter(f => f && dirty.has(f));
  if (!overlap.length) return null;
  const list = overlap.slice(0, 5).join(', ') + (overlap.length > 5 ? ` and ${overlap.length - 5} more` : '');
  return `Your project folder has uncommitted changes to files this work also changes (${list}), so Pixel Office did not merge.`;
}

/** The owner's uncommitted state, path → porcelain XY (Pixel Office's own untracked files left out). */
export async function statusMap(repo: string): Promise<Map<string, string>> {
  const r = await run(repo, ['status', '--porcelain', '-z', '--untracked-files=all']);
  const out = new Map<string, string>();
  if (r.code !== 0) return out;
  const entries = r.stdout.split('\0');
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!e || isOfficeUntracked(e)) continue;
    out.set(e.slice(3), e.slice(0, 2));
    if (e[0] === 'R' || e[0] === 'C') i++; // -z: a rename's source path is the next entry
  }
  return out;
}

/** Put tracked files back as they are in HEAD (index and working tree). */
export async function restorePaths(repo: string, paths: string[]): Promise<void> {
  for (let i = 0; i < paths.length; i += 50) await must(repo, ['checkout', 'HEAD', '--', ...paths.slice(i, i + 50)]);
}

export type MergeResult = { merged: true; saved?: string[] } | { merged: false; reason: string; instructions: string; saved?: string[] };

/**
 * Commit the owner's changes to tracked files as they are ("Save local changes before merge"), so an approved merge
 * is never blocked by them. Untracked files are left alone (they could be anything); git merges around them unless
 * the branch adds the same path. Returns the files committed ([] = nothing to save).
 */
export async function saveLocalChanges(repo: string, message: string): Promise<string[]> {
  const files = (await run(repo, ['diff', 'HEAD', '--name-only'])).stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  if (!files.length) return [];
  await must(repo, ['add', '-u']);
  await must(repo, ['commit', '--no-verify', '-m', message]);
  return files;
}

// ---- Work in my folder (in place): the ticket edits the owner's folder; these read and commit what changed ----

/** Untracked, not ignored files (repo-relative), Pixel Office's own folders left out. */
export async function untrackedFiles(repo: string): Promise<string[]> {
  const r = await run(repo, ['ls-files', '--others', '--exclude-standard', '-z']);
  return r.stdout.split('\0').filter(f => f && !OFFICE_PATHS.some(p => f.startsWith(p)));
}

const BINARY_PROBE = 8000;
/** A "new file" patch for an untracked file (what `git diff` would show once it is added). */
function newFilePatch(repo: string, file: string): string {
  let body: Buffer;
  try { body = fs.readFileSync(path.join(repo, file)); } catch { return ''; }
  const head = `diff --git a/${file} b/${file}\nnew file mode 100644\n`;
  if (body.subarray(0, BINARY_PROBE).includes(0)) return `${head}Binary files /dev/null and b/${file} differ\n`;
  const lines = body.toString('utf8').split(/\r?\n/);
  if (lines[lines.length - 1] === '') lines.pop();
  return `${head}--- /dev/null\n+++ b/${file}\n@@ -0,0 +1,${lines.length} @@\n${lines.map(l => `+${l}`).join('\n')}\n`;
}

/**
 * What a ticket changed in the owner's folder since `baseHead`: tracked files (commits since then + uncommitted edits)
 * and new untracked files, except the ones that were already untracked when it started (`skip`).
 */
export async function workingDiff(repo: string, baseHead: string, skip: string[] = []): Promise<DiffFile[]> {
  const names = (await must(repo, ['diff', '--name-only', '-z', baseHead])).split('\0').filter(Boolean)
    .filter(f => !OFFICE_PATHS.some(p => f.startsWith(p)));
  const out: DiffFile[] = [];
  for (const f of names) {
    const r = await run(repo, ['diff', baseHead, '--', f]);
    if (r.code !== 0) throw new Error(`git diff failed: ${r.stderr.trim()}`);
    out.push({ path: f, patch: r.stdout });
  }
  const pre = new Set(skip);
  for (const f of await untrackedFiles(repo)) if (!pre.has(f)) out.push({ path: f, patch: newFilePatch(repo, f) });
  return out;
}

/** A fingerprint of the folder's uncommitted state: changes whenever a file is edited, added or removed. */
export async function workingSignature(repo: string): Promise<string> {
  const tracked = (await run(repo, ['diff', 'HEAD'])).stdout;
  const parts = [tracked];
  for (const f of await untrackedFiles(repo)) {
    try { const s = fs.statSync(path.join(repo, f)); parts.push(`${f}:${s.size}:${s.mtimeMs}`); } catch { parts.push(f); }
  }
  return createHash('sha1').update(parts.join('\n')).digest('hex');
}

/**
 * Commit a finished in-place ticket: every tracked change plus the new untracked files, except files that were
 * already untracked when it started (`skip`) and Pixel Office's own folders. Returns the commit sha, or null when
 * there was nothing to commit.
 */
export async function commitWorking(repo: string, message: string, skip: string[] = []): Promise<string | null> {
  await must(repo, ['add', '-u']);
  const pre = new Set(skip);
  const fresh = (await untrackedFiles(repo)).filter(f => !pre.has(f));
  for (let i = 0; i < fresh.length; i += 100) await must(repo, ['add', '--', ...fresh.slice(i, i + 100)]);
  if ((await run(repo, ['diff', '--cached', '--quiet'])).code === 0) return null;
  await must(repo, ['commit', '--no-verify', '-m', message]);
  return must(repo, ['rev-parse', 'HEAD']);
}

/** saveChanges: commit the owner's uncommitted tracked changes first instead of refusing (the office's final merge). */
export async function mergeIntoBase(repo: string, branch: string, base: string, opts: { saveChanges?: boolean } = {}): Promise<MergeResult> {
  const manual = `cd "${repo}"\ngit checkout ${base}\ngit merge --no-ff ${branch}`;
  const info = await baseInfo(repo);
  if (base === 'HEAD' || info.branch === 'HEAD') {
    const target = base === 'HEAD' ? '<your-branch>' : base;
    return {
      merged: false,
      reason: base === 'HEAD'
        ? 'The work started from a detached HEAD (not on a branch), so there is no branch to merge into.'
        : 'Your project folder is not on a branch (detached HEAD), so Pixel Office did not merge.',
      instructions: `cd "${repo}"\ngit checkout ${target}\ngit merge --no-ff ${branch}`,
    };
  }
  if (info.branch !== base) {
    return {
      merged: false,
      reason: `The base branch "${base}" is not checked out (currently on "${info.branch}").`,
      instructions: manual,
    };
  }
  let saved: string[] | undefined;
  if (!info.clean && opts.saveChanges) {
    try {
      saved = await saveLocalChanges(repo, `Save local changes before merging ${branch} (Pixel Office)`);
    } catch (e) {
      return { merged: false, reason: `Could not commit your uncommitted changes first: ${(e as Error).message}`,
        instructions: `cd "${repo}"
# commit or stash your changes, then:
git checkout ${base}
git merge --no-ff ${branch}` };
    }
    if (saved.length) info.head = (await run(repo, ['rev-parse', 'HEAD'])).stdout.trim();
  } else if (!info.clean) {
    // not saving: only changes to files this work also changes (or staged ones) stop the merge
    const blocked = await mergeBlockers(repo, branch);
    if (blocked) {
    return {
      merged: false,
      reason: blocked,
      instructions: `cd "${repo}"\n# commit or stash your changes, then:\ngit checkout ${base}\ngit merge --no-ff ${branch}`,
    };
    }
  }
  const r = await run(repo, ['merge', '--no-ff', '--no-verify', '-m', `Merge ${branch} (Pixel Office)`, branch]);
  if (r.code === 0) return { merged: true, ...(saved?.length ? { saved } : {}) };
  const detail = (r.stderr || r.stdout).trim();
  const inMerge = (await run(repo, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code === 0;
  const unmerged = (await run(repo, ['diff', '--name-only', '--diff-filter=U'])).stdout.trim() !== '';
  const conflict = inMerge || unmerged;
  if (inMerge || unmerged) await run(repo, ['merge', '--abort']);
  const after = await run(repo, ['rev-parse', 'HEAD']);
  const stillMerging = (await run(repo, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code === 0;
  if (stillMerging || after.stdout.trim() !== info.head) {
    return {
      merged: false,
      reason: `The merge failed and your repository needs attention: ${detail}`,
      instructions: `cd "${repo}"\ngit merge --abort\ngit reset --hard ${info.head}\n# then retry:\ngit merge --no-ff ${branch}`,
    };
  }
  return {
    merged: false,
    reason: conflict
      ? `Merge conflict: ${detail.split('\n')[0] || 'conflict'}. The merge was aborted and nothing changed.`
      : `The merge failed: ${detail}`,
    instructions: conflict ? `${manual}\n# resolve the conflicts, then git commit` : manual,
  };
}

/**
 * A pull-conflict ticket: start merging `ref` into the worktree's branch without committing, so the conflicted files
 * hold git's markers for the team to resolve; the office's next commit concludes the merge. Idempotent: nothing
 * happens when the branch already contains `ref` or a merge is already in progress there.
 */
export async function startMerge(wt: string, ref: string): Promise<{ started: boolean; conflicts: string[] }> {
  const conflicts = async () => (await run(wt, ['diff', '--name-only', '--diff-filter=U'])).stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  if ((await run(wt, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code === 0) return { started: false, conflicts: await conflicts() };
  if ((await run(wt, ['merge-base', '--is-ancestor', ref, 'HEAD'])).code === 0) return { started: false, conflicts: [] };
  const r = await run(wt, ['merge', '--no-ff', '--no-commit', '--no-verify', ref]);
  const merging = (await run(wt, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code === 0;
  if (!merging && r.code !== 0) throw new Error(`git merge ${ref} failed: ${(r.stderr || r.stdout).trim()}`);
  return { started: merging, conflicts: await conflicts() };
}

const MARKER = /^(?:<{7}|>{7})(?: |\r?$)|^={7}\r?$/m;
/** The files (worktree-relative) that still contain git conflict markers. */
export async function conflictMarkers(wt: string, files: string[]): Promise<string[]> {
  return files.filter(f => {
    try { return MARKER.test(fs.readFileSync(path.join(wt, f), 'utf8')); } catch { return false; }
  });
}

/** Re-attach an existing branch at wtPath (follow-ups / Resume after the worktree was removed). */
export async function attachWorktree(repo: string, wtPath: string, branch: string): Promise<{ branch: string; path: string }> {
  await run(repo, ['worktree', 'prune']);
  if (fs.existsSync(path.join(wtPath, '.git'))) return { branch, path: wtPath };
  if (fs.existsSync(wtPath)) fs.rmSync(wtPath, { recursive: true, force: true, maxRetries: 5 });
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  await must(repo, ['worktree', 'add', wtPath, branch]);
  return { branch, path: wtPath };
}

export async function branchExists(repo: string, branch: string): Promise<boolean> {
  return (await run(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])).code === 0;
}

export async function removeWorktree(repo: string, wtPath: string): Promise<void> {
  await run(repo, ['worktree', 'remove', '--force', wtPath]);
  if (fs.existsSync(wtPath)) fs.rmSync(wtPath, { recursive: true, force: true, maxRetries: 5 });
  await run(repo, ['worktree', 'prune']);
}

export type BranchResult =
  | { ok: true; branch: string; previous: string; created: boolean }
  | { ok: false; branch?: string; previous?: string; error: string };

/**
 * Create a branch from the checked-out commit and switch to it (git switch -c), or switch to it when it already exists.
 * Uncommitted changes come along (git refuses on its own when a switch would overwrite them). Never resets or forces.
 */
export async function switchBranch(repo: string, name: string): Promise<BranchResult> {
  const branch = name.trim();
  if (!await isRepo(repo)) return { ok: false, branch, error: 'This folder is not a git repository.' };
  const previous = (await run(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim();
  if (!branch || branch.startsWith('-') || (await run(repo, ['check-ref-format', '--branch', branch])).code !== 0) {
    return { ok: false, branch, previous, error: `"${branch}" is not a valid branch name.` };
  }
  if ((await run(repo, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code === 0) {
    return { ok: false, branch, previous, error: 'A merge is in progress in this folder. Finish it (git commit) or cancel it (git merge --abort) first.' };
  }
  if (previous === branch) return { ok: true, branch, previous, created: false };
  const exists = await branchExists(repo, branch);
  const r = await run(repo, exists ? ['switch', branch] : ['switch', '-c', branch]);
  if (r.code !== 0) return { ok: false, branch, previous, error: (r.stderr || r.stdout).trim() || 'git switch failed.' };
  return { ok: true, branch, previous, created: !exists };
}

export type PushResult =
  | { ok: true; branch: string; remote: string; output: string; upToDate: boolean }
  | { ok: false; branch?: string; remote?: string; error: string };

const PUSH_TIMEOUT_MS = 120_000;

/**
 * Push the checked-out branch: to its upstream when it has one, else to `origin` (setting the upstream).
 * Uses the owner's own git credentials; a terminal prompt is never shown (GIT_TERMINAL_PROMPT=0), so a missing
 * login fails with git's message instead of hanging. Never forces.
 */
export async function pushBranch(repo: string, timeoutMs = PUSH_TIMEOUT_MS): Promise<PushResult> {
  if (!await isRepo(repo)) return { ok: false, error: 'This folder is not a git repository.' };
  const branch = (await run(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim();
  if (!branch || branch === 'HEAD') return { ok: false, error: 'The repository is not on a branch (detached HEAD), so there is nothing to push.' };
  const up = await run(repo, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  const upstream = up.code === 0 ? up.stdout.trim() : '';
  const remotes = (await run(repo, ['remote'])).stdout.split(/\r?\n/).map(r => r.trim()).filter(Boolean);
  const remote = upstream ? upstream.slice(0, upstream.indexOf('/')) : remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : '';
  if (!remote) {
    return { ok: false, branch, error: remotes.length
      ? `This repository has several remotes (${remotes.join(', ')}) and the branch "${branch}" tracks none of them.`
      : 'This repository has no remote. Add one first, e.g. git remote add origin https://github.com/<you>/<repo>.git' };
  }
  const args = upstream ? ['push', '--porcelain', remote, `HEAD:${upstream.slice(remote.length + 1)}`] : ['push', '--porcelain', '-u', remote, branch];
  const started = Date.now();
  const r = await run(repo, args, timeoutMs);
  const output = `${r.stdout}${r.stderr}`.trim();
  if (r.code !== 0) {
    const timedOut = Date.now() - started >= timeoutMs - 250;
    return { ok: false, branch, remote, error: timedOut
      ? `git push did not finish within ${Math.round(timeoutMs / 1000)}s (it may be waiting for a login). Run it once in a terminal to sign in: git push ${remote} ${branch}`
      : output || 'git push failed.' };
  }
  // --porcelain ref lines are "<flag>\t<from>:<to>\t<summary>"; '=' means already up to date
  const refs = r.stdout.split(/\r?\n/).filter(l => /^[ +\-*!=]\t/.test(l));
  return { ok: true, branch, remote, output, upToDate: refs.length > 0 && refs.every(l => l.startsWith('=')) };
}

export type PullResult =
  | { ok: true; branch: string; remote: string; upToDate: boolean; commits: number; fastForward: boolean; output: string; saved?: string[] }
  | { ok: false; branch?: string; remote?: string; error: string; conflicts?: string[]; ref?: string;
      /** The folder has uncommitted changes (these files): pull again with commitFirst to save them as a commit first. */
      dirty?: string[]; saved?: string[] };

/** The owner's uncommitted files, Pixel Office's own untracked files left out (repo-relative). */
async function dirtyFiles(repo: string): Promise<string[]> {
  const st = (await run(repo, ['status', '--porcelain', '-z', '--untracked-files=all'])).stdout;
  const out: string[] = [];
  const parts = st.split('\0').filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (e.startsWith('R') || e.startsWith('C')) i++; // a rename/copy entry is followed by its source path
    if (!isOfficeUntracked(e)) out.push(e.slice(3));
  }
  return out;
}

const PULL_TIMEOUT_MS = 120_000;

/**
 * ⬇ Pull: fetch the remote and merge its copy of the checked-out branch (its upstream, else `<origin>/<branch>`).
 * Fast-forwards when it can, otherwise makes a merge commit. Refuses on a dirty tree; never rebases, resets or forces.
 * A conflict aborts the merge, so the branch is left exactly as it was, and the conflicted files are reported.
 */
export async function pullBranch(repo: string, timeoutMs = PULL_TIMEOUT_MS, opts: { commitFirst?: boolean } = {}): Promise<PullResult> {
  if (!await isRepo(repo)) return { ok: false, error: 'This folder is not a git repository.' };
  const branch = (await run(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim();
  if (!branch || branch === 'HEAD') return { ok: false, error: 'The repository is not on a branch (detached HEAD), so there is nothing to pull into.' };
  if ((await run(repo, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code === 0) {
    return { ok: false, branch, error: 'A merge is already in progress in this folder. Finish it (git commit) or cancel it (git merge --abort) first.' };
  }
  const up = await run(repo, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  const upstream = up.code === 0 ? up.stdout.trim() : '';
  const remotes = (await run(repo, ['remote'])).stdout.split(/\r?\n/).map(r => r.trim()).filter(Boolean);
  const remote = upstream ? upstream.slice(0, upstream.indexOf('/')) : remotes.includes('origin') ? 'origin' : remotes.length === 1 ? remotes[0] : '';
  if (!remote) {
    return { ok: false, branch, error: remotes.length
      ? `This repository has several remotes (${remotes.join(', ')}) and the branch "${branch}" tracks none of them.`
      : 'This repository has no remote, so there is nothing to pull from.' };
  }
  const dirty = (await baseInfo(repo)).clean ? [] : await dirtyFiles(repo);
  if (dirty.length && !opts.commitFirst) {
    return { ok: false, branch, remote, dirty, error: `Your project folder has uncommitted changes (${dirty.slice(0, 5).join(', ')}${dirty.length > 5 ? `, +${dirty.length - 5} more` : ''}).` };
  }
  const started = Date.now();
  const f = await run(repo, ['fetch', remote], timeoutMs);
  if (f.code !== 0) {
    const timedOut = Date.now() - started >= timeoutMs - 250;
    return { ok: false, branch, remote, error: timedOut
      ? `git fetch did not finish within ${Math.round(timeoutMs / 1000)}s (it may be waiting for a login). Run it once in a terminal to sign in: git fetch ${remote}`
      : `${f.stdout}${f.stderr}`.trim() || 'git fetch failed.' };
  }
  const ref = upstream || `${remote}/${branch}`;
  if ((await run(repo, ['rev-parse', '-q', '--verify', `refs/remotes/${ref}`])).code !== 0) {
    return { ok: false, branch, remote, error: `There is no branch "${branch}" on ${remote} yet. Push it first (⬆ Push).` };
  }
  const count = async (range: string) => Number((await run(repo, ['rev-list', '--count', range])).stdout.trim()) || 0;
  const behind = await count(`HEAD..${ref}`);
  if (!behind) return { ok: true, branch, remote, upToDate: true, commits: 0, fastForward: false, output: '' };
  // commitFirst: only now (there is something to pull) save the owner's changes as a commit, so the merge can run
  let saved: string[] | undefined;
  if (dirty.length) {
    const add = await run(repo, ['add', '-A', '--', '.', ...OFFICE_PATHS.map(p => `:(exclude)${p.replace(/\/$/, '')}`)]);
    const c = add.code === 0 ? await run(repo, ['commit', '--no-verify', '-m', 'Save local changes before pull (Pixel Office)']) : add;
    if (c.code !== 0) return { ok: false, branch, remote, error: `Could not commit your changes: ${(c.stderr || c.stdout).trim()}` };
    saved = dirty;
  }
  const fastForward = (await count(`${ref}..HEAD`)) === 0;
  const head = (await run(repo, ['rev-parse', 'HEAD'])).stdout.trim();
  const m = await run(repo, ['merge', '--no-edit', '--no-verify', ref]);
  const output = `${m.stdout}${m.stderr}`.trim();
  if (m.code === 0) return { ok: true, branch, remote, upToDate: false, commits: behind, fastForward, output, ...(saved ? { saved } : {}) };
  const conflicts = (await run(repo, ['diff', '--name-only', '--diff-filter=U'])).stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  if ((await run(repo, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code === 0) await run(repo, ['merge', '--abort']);
  const after = (await run(repo, ['rev-parse', 'HEAD'])).stdout.trim();
  const stillMerging = (await run(repo, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code === 0;
  if (stillMerging || after !== head) {
    return { ok: false, branch, remote, conflicts, error: `The pull failed and your repository needs attention: ${output}. ` +
      `To go back to where you were: git merge --abort, then git reset --hard ${head}` };
  }
  return { ok: false, branch, remote, conflicts, ref, ...(saved ? { saved } : {}), error: conflicts.length
    ? `${behind} new commit(s) on ${ref} conflict with yours in ${conflicts.join(', ')}. The pull was cancelled and nothing changed.`
    : output || 'git merge failed.' };
}
