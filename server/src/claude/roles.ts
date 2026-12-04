import type { RoleId } from '@office/shared';

const both = (patterns: string[]): string[] => patterns.flatMap(p => [`Bash(${p})`, `PowerShell(${p})`]);
const READ = ['Read', 'Glob', 'Grep'];
const REVIEW = [...READ, ...both(['git diff *', 'git log *', 'git status *', 'git -C * diff *', 'git -C * log *', 'git -C * status *'])];
const DEV = [...READ, 'Edit', 'Write', 'MultiEdit',
  ...both(['npm *', 'npx *', 'node *', 'pnpm *', 'yarn *', 'dotnet *', 'git status *', 'git diff *', 'git -C * status *', 'git -C * diff *', 'cd *'])];
const DOCS = [...READ, 'Edit', 'Write'];
/** PM: read the code and inspect git state for answers and plans; never change anything. */
const PM = [...READ, ...both(['git status *', 'git log *', 'git diff *', 'git branch *',
  'git -C * status *', 'git -C * log *', 'git -C * diff *', 'git -C * branch *'])];

/**
 * A job (plan.ops) runs in the owner's real folder: build/publish tools plus making folders, copying and zipping the
 * output. Still no git that changes anything (status/diff/log only); the office puts back tracked files a build touched.
 */
export const OPS_TOOLS = [...READ, 'Edit', 'Write',
  ...both(['npm *', 'npx *', 'node *', 'pnpm *', 'yarn *', 'dotnet *', 'cd *', 'git status *', 'git diff *', 'git log *',
    'git -C * status *', 'git -C * diff *', 'git -C * log *']),
  ...['Bash(ls *)', 'Bash(mkdir *)', 'Bash(cp *)', 'Bash(mv *)', 'Bash(rm *)', 'Bash(zip *)', 'Bash(unzip *)', 'Bash(tar *)',
    'Bash(du *)', 'Bash(find *)', 'Bash(date *)'],
  ...['Get-ChildItem', 'Get-Item', 'Test-Path', 'New-Item', 'Copy-Item', 'Move-Item', 'Remove-Item', 'Rename-Item',
    'Compress-Archive', 'Expand-Archive', 'Get-Date', 'Get-FileHash', 'Measure-Object', 'Select-Object', 'Get-Content',
    'Set-Location', 'Resolve-Path', 'Join-Path', 'Split-Path', 'Write-Output'].map(c => `PowerShell(${c} *)`)];

/** Passed to the CLI as --allowedTools (Bash and PowerShell forms both). */
export const ROLE_TOOLS: Record<RoleId, string[]> = {
  pm: PM, techlead: REVIEW, security: REVIEW,
  frontend: DEV, backend: DEV, devops: DEV, qa: DEV,
  uiux: DOCS, writer: DOCS,
};

/** Plain tool names for agent-file frontmatter. */
export const toolNames = (role: RoleId): string[] => [...new Set(ROLE_TOOLS[role].map(t => t.replace(/\(.*$/, '')))];

export const MAX_TURNS = { plan: 30, review: 30, build: 80, test: 80, docs: 30, design: 30 } as const;
