// Keep the prompt and the exact tool allowlist in sync. These commands act only
// on the isolated checkout and do not invoke a pager, external diff or filters.
export const gitInspection = [
  'git status --short',
  'git diff --no-ext-diff --no-textconv',
  'git diff --no-ext-diff --no-textconv --stat',
  'git diff --no-ext-diff --no-textconv --name-only',
  'git diff --check',
  'git rev-parse HEAD',
];
