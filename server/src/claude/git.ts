import { execFile } from 'node:child_process';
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

export type MergeResult = { merged: true } | { merged: false; reason: string; instructions: string };

export async function mergeIntoBase(repo: string, branch: string, base: string): Promise<MergeResult> {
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
  const blocked = info.clean ? null : await mergeBlockers(repo, branch);
  if (blocked) {
    return {
      merged: false,
      reason: blocked,
      instructions: `cd "${repo}"\n# commit or stash your changes, then:\ngit checkout ${base}\ngit merge --no-ff ${branch}`,
    };
  }
  const r = await run(repo, ['merge', '--no-ff', '--no-verify', '-m', `Merge ${branch} (Pixel Office)`, branch]);
  if (r.code === 0) return { merged: true };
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
