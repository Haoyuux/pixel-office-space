import { describe, it, expect } from 'vitest';
import { pullIntent, pullSummary } from '../src/ui/Push';

describe('pullIntent', () => {
  it('catches short pull requests', () => {
    for (const t of ['pull', 'git pull', 'pull from github', 'pull the latest changes', 'fetch and pull', 'can you pull it',
      'pull cyberpunk-version from origin']) {
      expect(pullIntent(t, ['cyberpunk-version']), t).toBe(true);
    }
  });
  it('leaves real work for the team', () => {
    for (const t of ['pull the user list from the API', 'pull to refresh on the feed', 'push it', 'add a pull request template']) {
      expect(pullIntent(t), t).toBe(false);
    }
  });
});

describe('pullSummary', () => {
  it('says what happened per repo', () => {
    expect(pullSummary([{ repo: 'a', ok: true, branch: 'main', remote: 'origin', upToDate: false, commits: 3, fastForward: true }], false))
      .toBe('pulled 3 commits from origin/main');
    expect(pullSummary([{ repo: 'a', ok: true, branch: 'main', remote: 'origin', upToDate: false, commits: 1, fastForward: false }], false))
      .toBe('pulled 1 commit from origin/main (merged with your work)');
    const two = pullSummary([
      { repo: 'api', ok: true, branch: 'dev', remote: 'origin', upToDate: true },
      { repo: 'web', ok: false, error: 'conflict in a.ts', conflicts: ['a.ts'] },
    ], true).split('\n');
    expect(two[0]).toBe('api: already up to date with origin/dev');
    expect(two[1]).toMatch(/^web: pull failed — conflict in a\.ts — send the team a ticket/);
  });
  it('says the team is on it when a ticket was opened', () => {
    expect(pullSummary([{ repo: 'a', ok: false, error: 'conflict', conflicts: ['x.ts'] }], false, { title: 'Resolve' }))
      .toBe('pull failed — conflict — the team is resolving it in a ticket, then it merges in');
  });
});
