import { execFile } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { trustedEnv } from '../bootstrap/fixture.js';

const exec = promisify(execFile);

export function executable(name: string): string {
  for (const dir of process.env.PATH?.split(':') ?? []) {
    if (isAbsolute(dir) && existsSync(join(dir, name))) return realpathSync(join(dir, name));
  }
  throw new Error(`Missing required executable: ${name}`);
}

type Mount = { host: string; guest: string; readonly?: boolean };
const baseTools = ['sh', 'git', 'cmp', 'env', 'true', 'node', 'ls', 'cat'] as const;
const npmRoot = '/usr/lib/node_modules/npm';
const npmCli = `${npmRoot}/bin/npm-cli.js`;

function npmAvailable() {
  return existsSync(npmCli) && realpathSync(npmRoot) === npmRoot && realpathSync(npmCli) === npmCli;
}

export function bunExecutable(): string | undefined {
  try { return executable('bun'); } catch { /* service PATH can omit the user install */ }
  try {
    const path = realpathSync(join(homedir(), '.bun', 'bin', 'bun'));
    return statSync(path).isFile() ? path : undefined;
  } catch { return undefined; }
}

export function sandboxTools() {
  return [...baseTools, ...(npmAvailable() ? ['npm'] : []), ...(bunExecutable() ? ['bun'] : [])];
}

/** Phase 1's validated host layout is Arch Linux with a merged /usr. */
export function sandboxArgs(privateRepo: string | null, command: string[], mounts: Mount[] = [], options: { proc?: boolean } = {}): string[] {
  const args = [
    '--unshare-user', '--unshare-net', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-cgroup',
    '--disable-userns', '--cap-drop', 'ALL', '--new-session', '--die-with-parent', '--clearenv',
    '--ro-bind', '/usr/lib', '/usr/lib', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib', '/lib64',
    '--symlink', 'usr/bin', '/bin', '--tmpfs', '/usr/lib/node_modules', '--dev', '/dev', ...(options.proc === false ? [] : ['--proc', '/proc']),
    '--tmpfs', '/tmp', '--dir', '/tmp/home', '--dir', '/workspace',
  ];
  for (const name of baseTools) {
    args.push('--ro-bind', realpathSync(`/usr/bin/${name}`), `/usr/bin/${name}`);
  }
  if (npmAvailable()) args.push('--ro-bind', npmRoot, npmRoot, '--symlink', npmCli, '/usr/bin/npm');
  const bun = bunExecutable();
  if (bun) args.push('--ro-bind', bun, '/usr/bin/bun');
  args.push('--setenv', 'npm_config_offline', 'true', '--setenv', 'npm_config_audit', 'false', '--setenv', 'npm_config_update_notifier', 'false',
    '--setenv', 'npm_config_userconfig', '/tmp/esf-user.npmrc', '--setenv', 'npm_config_globalconfig', '/tmp/esf-global.npmrc');
  for (const [name, value] of Object.entries(trustedEnv())) if (value) args.push('--setenv', name, value);
  args.push('--setenv', 'HOME', '/tmp/home', '--setenv', 'SHELL', '/bin/sh', '--setenv', 'PI_OFFLINE', '1');
  if (privateRepo) args.push('--bind', privateRepo, '/workspace');
  for (const mount of mounts) args.push(mount.readonly ? '--ro-bind' : '--bind', mount.host, mount.guest);
  return [...args, '--chdir', '/workspace', '--', ...command];
}

export async function probeIsolation(options: { bwrap?: string; pi?: string } = {}) {
  if (process.platform !== 'linux' || process.getuid?.() === 0) throw new Error('ESF requires an unprivileged Linux user');
  let bubblewrap: string;
  try {
    bubblewrap = options.bwrap ?? executable('bwrap');
    await exec(bubblewrap, sandboxArgs(null, ['/usr/bin/true']), { timeout: 5_000, env: trustedEnv() });
  } catch (error) {
    throw new Error('Bubblewrap isolation unavailable; refusing to run', { cause: error });
  }
  // Match the CLI mounted in the worker, not the independently installed host Pi.
  const cli = fileURLToPath(new URL('../../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js', import.meta.url));
  const { stdout } = await exec(options.pi ?? process.execPath, options.pi ? ['--version'] : [cli, '--version'],
    { timeout: 5_000, env: trustedEnv() }).catch((error) => {
    throw new Error('Could not check the pinned Pi 1.5.0 worker. Install apps/esf dependencies with bun install --frozen-lockfile.', { cause: error });
  });
  if (stdout.trim() !== '1.5.0') throw new Error(`ESF requires the pinned worker Pi 1.5.0; found ${stdout.trim() || 'unknown version'}`);
  return { bubblewrap };
}
