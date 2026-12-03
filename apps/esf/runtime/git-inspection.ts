import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const git = promisify(execFile);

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

/** Fixed read-only argv; no agent-supplied shell, paths, flags, or repository. */
export async function inspectChanges(workspace: string, signal?: AbortSignal): Promise<string> {
  const diff = ['diff', '--no-ext-diff', '--no-textconv'];
  const run = (args: string[]) => git('/usr/bin/git', ['--no-pager', '--no-optional-locks', '-c', 'core.fsmonitor=false', ...args],
    { cwd: workspace, signal, timeout: 4000, maxBuffer: 64 * 1024 });
  const status = (await run(['status', '--short'])).stdout;
  const whitespace = await run([...diff, '--check', 'HEAD', '--']).then(({ stdout }) => stdout, (error) => {
    if ((error.code === 1 || error.code === 2) && error.stdout) return String(error.stdout);
    throw error;
  });
  const patch = await run([...diff, 'HEAD', '--']).then(({ stdout }) => stdout, async (error) => {
    if (error.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw error;
    const { stdout } = await run([...diff, '--stat', 'HEAD', '--']);
    return `Diff exceeds the inspection limit. Use the read tool to inspect the changed files individually.\n${stdout}`;
  });
  return `STATUS (including untracked files)\n${status || '(clean)\n'}\nWHITESPACE CHECK\n${whitespace || '(passed)\n'}\nDIFF FROM HEAD (staged and unstaged tracked changes)\n${patch || '(none)\n'}`;
}
