import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { Project } from '@office/shared';
import { createOffice, type Office } from '../src/app';
import { SimulatedOrchestrator } from '../src/orchestrator/simulated';
import { TicketLog } from '../src/ticketLog';
import * as realGit from '../src/claude/git';
import { pullBranch, gitInit } from '../src/claude/git';
import { tmp as helperTmp, projectDir, ManualScheduler } from './helpers';

{
  const cfg = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'po-gitcfg-')), 'gitconfig');
  fs.writeFileSync(cfg, '');
  process.env.GIT_CONFIG_GLOBAL = cfg;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
}
const dirs: string[] = [];
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'po-pull-'));
  dirs.push(d);
  return d;
}
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); });
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();

async function mkRepo(): Promise<string> {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'a.txt'), 'a\n');
  await gitInit(d);
  return d;
}

/** A repo pushed to a bare origin, plus a second clone that adds commits to it. */
async function setup() {
  const repo = await mkRepo();
  const bare = tmp();
  git(bare, 'init', '--bare', '-q');
  git(repo, 'remote', 'add', 'origin', bare);
  const branch = git(repo, 'rev-parse', '--abbrev-ref', 'HEAD');
  git(repo, 'push', '-q', '-u', 'origin', branch);
  const other = tmp();
  git(other, 'clone', '-q', '-b', branch, bare, '.');
  const commitOther = (f: string, body: string) => {
    fs.writeFileSync(path.join(other, f), body);
    git(other, 'add', '.'); git(other, 'commit', '-q', '-m', f); git(other, 'push', '-q');
  };
  const commitMine = (f: string, body: string) => {
    fs.writeFileSync(path.join(repo, f), body);
    git(repo, 'add', '.'); git(repo, 'commit', '-q', '-m', f);
  };
  return { repo, branch, commitOther, commitMine };
}

describe('pullBranch', { timeout: 30_000 }, () => {
  it('reports up to date, then fast-forwards new remote commits', async () => {
    const { repo, branch, commitOther } = await setup();
    expect(await pullBranch(repo)).toMatchObject({ ok: true, branch, remote: 'origin', upToDate: true, commits: 0 });
    commitOther('r1.txt', 'r1\n'); commitOther('r2.txt', 'r2\n');
    expect(await pullBranch(repo)).toMatchObject({ ok: true, upToDate: false, commits: 2, fastForward: true });
    expect(fs.existsSync(path.join(repo, 'r2.txt'))).toBe(true);
  });

  it('makes a merge commit when both sides have new commits', async () => {
    const { repo, commitOther, commitMine } = await setup();
    commitOther('theirs.txt', 'x\n');
    commitMine('mine.txt', 'y\n');
    expect(await pullBranch(repo)).toMatchObject({ ok: true, commits: 1, fastForward: false });
    expect(git(repo, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ')).toHaveLength(3);
    expect(fs.existsSync(path.join(repo, 'theirs.txt')) && fs.existsSync(path.join(repo, 'mine.txt'))).toBe(true);
  });

  it('a conflict cancels the pull, leaves HEAD and the tree as they were, and lists the files', async () => {
    const { repo, commitOther, commitMine } = await setup();
    commitOther('same.txt', 'theirs\n');
    commitMine('same.txt', 'mine\n');
    const head = git(repo, 'rev-parse', 'HEAD');
    expect(await pullBranch(repo)).toMatchObject({ ok: false, conflicts: ['same.txt'], error: expect.stringContaining('nothing changed') });
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(repo, 'status', '--porcelain')).toBe('');
  });

  it('refuses a dirty tree, no remote, and a detached HEAD', async () => {
    const { repo, commitOther } = await setup();
    commitOther('r.txt', 'r\n');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'edited\n');
    expect(await pullBranch(repo)).toMatchObject({ ok: false, error: expect.stringContaining('uncommitted') });
    expect(fs.existsSync(path.join(repo, 'r.txt'))).toBe(false);
    const lone = await mkRepo();
    expect(await pullBranch(lone)).toMatchObject({ ok: false, error: expect.stringContaining('no remote') });
    git(lone, 'checkout', '-q', '--detach');
    expect(await pullBranch(lone)).toMatchObject({ ok: false, error: expect.stringContaining('detached') });
  });

  it('a dirty tree lists its files; commitFirst saves them as a commit (never the office files), then pulls', async () => {
    const { repo, commitOther } = await setup();
    commitOther('r.txt', 'r\n');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'edited\n');
    fs.writeFileSync(path.join(repo, 'new.txt'), 'n\n');
    fs.mkdirSync(path.join(repo, '.claude', 'agents'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.claude', 'agents', 'pm.md'), 'office\n');
    expect(await pullBranch(repo)).toMatchObject({ ok: false, dirty: ['a.txt', 'new.txt'] });
    const r = await pullBranch(repo, undefined, { commitFirst: true });
    expect(r).toMatchObject({ ok: true, commits: 1, saved: ['a.txt', 'new.txt'] });
    expect(git(repo, 'log', '--format=%s')).toContain('Save local changes before pull (Pixel Office)');
    expect(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8')).toBe('edited\n');
    expect(fs.existsSync(path.join(repo, 'r.txt'))).toBe(true);
    expect(git(repo, 'status', '--porcelain')).toBe('?? .claude/');
  });

  it('commitFirst commits nothing when there is nothing to pull', async () => {
    const { repo } = await setup();
    fs.writeFileSync(path.join(repo, 'a.txt'), 'edited\n');
    const head = git(repo, 'rev-parse', 'HEAD');
    expect(await pullBranch(repo, undefined, { commitFirst: true })).toMatchObject({ ok: true, upToDate: true });
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(repo, 'status', '--porcelain')).toBe('M a.txt');
  });
});

describe('pull API', () => {
  let office: Office | undefined;
  afterEach(() => { office?.close(); office = undefined; });

  it('pulls the project folder; refuses while a ticket merges or a push runs', async () => {
    const dataDir = helperTmp();
    const log = new TicketLog(path.join(dataDir, 'projects'));
    const calls: string[] = [];
    let merging = false;
    let release: () => void = () => {};
    const orch = new SimulatedOrchestrator({ log, scheduler: new ManualScheduler() }) as SimulatedOrchestrator & { merging?(id: string): boolean };
    orch.merging = () => merging;
    office = createOffice({
      dataDir, log, orchestrator: orch,
      git: {
        ...realGit,
        pullBranch: async (repo: string) => {
          calls.push(repo);
          return { ok: true as const, branch: 'main', remote: 'origin', upToDate: false, commits: 2, fastForward: true, output: '' };
        },
        pushBranch: () => new Promise(r => { release = () => r({ ok: true as const, branch: 'main', remote: 'origin', output: '', upToDate: true }); }),
      },
    });
    const p = (await request(office.server).post('/api/projects')
      .send({ name: 'Folio', folder: projectDir('Folio'), accent: 'cyan', team: ['pm', 'frontend'] })).body as Project;
    const pull = () => request(office!.server).post(`/api/projects/${p.id}/pull`).send({});

    const r = await pull();
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ ok: true, results: [{ repo: 'Folio', ok: true, commits: 2 }] });
    expect(calls).toEqual([p.folder]);

    merging = true;
    expect((await pull()).status).toBe(409);
    merging = false;

    const push = request(office.server).post(`/api/projects/${p.id}/push`).send({}).then(x => x);
    await new Promise(res => setTimeout(res, 50));
    expect((await pull()).status).toBe(409);
    release();
    expect((await push).status).toBe(200);
    expect(calls).toHaveLength(1);

    expect((await request(office.server).post('/api/projects/nope/pull').send({})).status).toBe(404);
  });

  it('a conflict opens one ticket for the team (Claude agents), never a second while it is open', async () => {
    const dataDir = helperTmp();
    const log = new TicketLog(path.join(dataDir, 'projects'));
    const orch = new SimulatedOrchestrator({ log, scheduler: new ManualScheduler() });
    office = createOffice({
      dataDir, log, orchestrator: orch,
      git: { ...realGit, pullBranch: async () => ({ ok: false as const, branch: 'main', remote: 'origin', ref: 'origin/main', conflicts: ['src/Hero.tsx'], error: 'conflict' }) },
    });
    const p = (await request(office.server).post('/api/projects')
      .send({ name: 'Folio', folder: projectDir('Folio'), accent: 'cyan', team: ['pm', 'frontend'] })).body as Project;
    const first = await request(office.server).post(`/api/projects/${p.id}/pull`).send({});
    expect(first.status).toBe(200);
    expect(first.body.ok).toBe(false);
    expect(first.body.ticket?.id).toBeTruthy();
    const t = orch.find(first.body.ticket.id)!;
    expect(t.pull).toEqual([{ repo: '', ref: 'origin/main', files: ['src/Hero.tsx'] }]);
    expect(t.mode).toBe('ticket');
    expect(t.text).toContain('src/Hero.tsx');
    const again = await request(office.server).post(`/api/projects/${p.id}/pull`).send({});
    expect(again.body.ticket.id).toBe(t.id);
    expect(orch.queue(p.id).filter(x => x.pull).length + (orch.current(p.id)?.pull ? 1 : 0)).toBe(1);
  });
});
