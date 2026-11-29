import { defineConfig, configDefaults } from 'vitest/config';

// server/data holds the owner's project worktrees (wt/...) — never collect their test files.
// Many tests drive real git (repos, worktrees, merges): on a busy Windows machine (e.g. the office running tickets)
// they take ~5 s, right at vitest's 5 s default, and a test killed mid-run leaks events into the next one.
export default defineConfig({
  test: { exclude: [...configDefaults.exclude, 'data/**'], testTimeout: 30_000 },
});
