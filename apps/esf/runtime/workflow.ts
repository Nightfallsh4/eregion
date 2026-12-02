import { execFileSync, spawn } from 'node:child_process';
import { runBuildWorkflow } from '../../../extensions/eregion/one-for-all/build-orchestrator.js';
import { withQualityApproval } from '../../../extensions/eregion/one-for-all/quality.js';
import { broker } from '../src/execution/worker-wire.js';

const model = 'esf/fixture';
const cwd = '/workspace';

// The existing headless runner re-enters the current JS executable. Keep its
// session path, prompt, mode and effort, but pin the endpoint and tool profile.
if (process.argv[2] === '--mode') {
  const args = process.argv.slice(2);
  args.splice(args.indexOf('--agent-profile'), 2);
  args[args.indexOf('--tools') + 1] = 'read,edit,write';
  const child = spawn(process.execPath, ['/runtime/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js',
    '--no-extensions', '--extension', '/runtime/bin/esf/provider.mjs', '--no-mcp', '--no-skills',
    '--no-prompt-templates', '--no-context-files', '--no-themes', '--no-approve', '--offline', ...args,
  ], { stdio: 'inherit', cwd });
  process.once('SIGTERM', () => child.kill('SIGTERM'));
  child.once('exit', (code) => { process.exitCode = code ?? 1; });
} else {
  const pinnedModel = { id: 'fixture', provider: 'esf' };
  const registry = { find: (provider: string, id: string) => provider === 'esf' && id === 'fixture' ? pinnedModel : undefined,
    hasConfiguredAuth: () => true, getAvailable: () => [pinnedModel] };
  let nativeRunId = '';
  const api = { appendEntry: (_kind: string, state: { runId: string }) => { nativeRunId = state.runId; }, sendMessage() {} };
  const ctx = { cwd, hasUI: false, modelRegistry: registry, model: pinnedModel };
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null',
    '-c', 'user.name=ESF Builder', '-c', 'user.email=builder@localhost', ...args], { cwd, encoding: 'utf8' }).trim();
  try {
    const state = await withQualityApproval(async (name, command, signal) => {
      if (name !== 'status' || command !== './check-status') return false;
      return broker<boolean>({ kind: 'before-check', nativeRunId }, signal);
    }, () => runBuildWorkflow(api as never, ctx as never,
      'Change the demo status label from Ready to Available in status.txt. Change only that file, keeping its final newline. Do not run commands; the orchestrator will ask the operator before running the required quality check.',
      1, undefined, undefined, false, 'b', { default: model }, false, { default: 'off' }));
    if (state.status !== 'completed' || !state.qualityRuns?.some((check) => check.name === 'status' && check.exitCode === 0)) {
      throw new Error(state.failureReason ?? 'Native /b did not record a passing quality check');
    }
    git('add', '--', 'status.txt');
    git('commit', '-m', 'Change demo status label to Available');
    await broker({ kind: 'result', nativeRunId, commit: git('rev-parse', 'HEAD') });
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Isolated /b failed');
    process.exitCode = 1;
  }
}
