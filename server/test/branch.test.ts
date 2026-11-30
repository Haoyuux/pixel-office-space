import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { switchBranch, gitInit } from '../src/claude/git';
import { pmValidator } from '../src/claude/parse';
import { planPrompt } from '../src/claude/prompts';

{
  const cfg = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'po-gitcfg-')), 'gitconfig');
  fs.writeFileSync(cfg, '');
  process.env.GIT_CONFIG_GLOBAL = cfg;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
}
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); });
const head = (cwd: string) => execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, encoding: 'utf8' }).trim();

async function mkRepo(): Promise<string> {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'po-branch-'));
  dirs.push(d);
  fs.writeFileSync(path.join(d, 'a.txt'), 'a\n');
  await gitInit(d);
  return d;
}

describe('switchBranch', () => {
  it('creates a new branch from the checked-out one and keeps uncommitted changes', async () => {
    const d = await mkRepo();
    const before = head(d);
    fs.writeFileSync(path.join(d, 'a.txt'), 'edited\n');
    const r = await switchBranch(d, 'table-tales-motion');
    expect(r).toEqual({ ok: true, branch: 'table-tales-motion', previous: before, created: true });
    expect(head(d)).toBe('table-tales-motion');
    expect(fs.readFileSync(path.join(d, 'a.txt'), 'utf8')).toBe('edited\n');
  });

  it('switches to an existing branch, and is a no-op when already on it', async () => {
    const d = await mkRepo();
    const main = head(d);
    await switchBranch(d, 'feature/x');
    expect(await switchBranch(d, main)).toMatchObject({ ok: true, created: false, branch: main, previous: 'feature/x' });
    expect(await switchBranch(d, main)).toMatchObject({ ok: true, created: false, previous: main });
  });

  it('refuses invalid names and non-repos', async () => {
    const d = await mkRepo();
    expect((await switchBranch(d, 'bad..name')).ok).toBe(false);
    expect((await switchBranch(d, '-x')).ok).toBe(false);
    expect(head(d)).not.toBe('bad..name');
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'po-plain-'));
    dirs.push(plain);
    expect(await switchBranch(plain, 'x')).toMatchObject({ ok: false });
  });
});

describe('PM branch request', () => {
  it('parses an optional "branch" on answers and plans, dropping malformed ones', () => {
    const v = pmValidator(['frontend'], 'auto');
    expect(v({ kind: 'answer', answer: 'Done', branch: ' feat/a ' })).toEqual({ kind: 'answer', answer: 'Done', branch: 'feat/a' });
    expect(v({ kind: 'answer', answer: 'Done', branch: 'has space' })).toEqual({ kind: 'answer', answer: 'Done' });
    const plan = { summary: 's', acceptance: [], areas: [], tasks: [{ role: 'frontend', text: 't', files: [] }], branch: 'x' };
    expect(v(plan)).toMatchObject({ kind: 'plan', branch: 'x' });
  });

  it('tells the PM the office creates branches', () => {
    for (const mode of ['ask', 'auto', 'ticket'] as const) {
      expect(planPrompt({ title: 't', text: 'x' }, { name: 'p', team: ['frontend'] }, 'map', mode)).toContain('"branch": "<name>"');
    }
  });
});
