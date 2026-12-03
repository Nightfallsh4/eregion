import { execFile } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { trustedEnv } from '../bootstrap/fixture.js';

const exec = promisify(execFile);

export function executable(name: string): string {
  for (const dir of process.env.PATH?.split(':') ?? []) {
    if (isAbsolute(dir) && existsSync(join(dir, name))) return realpathSync(join(dir, name));
  }
  throw new Error(`Missing required executable: ${name}`);
}

type Mount = { host: string; guest: string; readonly?: boolean };

/** Phase 1's validated host layout is Arch Linux with a merged /usr. */
export function sandboxArgs(privateRepo: string | null, command: string[], mounts: Mount[] = [], options: { proc?: boolean } = {}): string[] {
  const args = [
    '--unshare-user', '--unshare-net', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-cgroup',
    '--disable-userns', '--cap-drop', 'ALL', '--new-session', '--die-with-parent', '--clearenv',
    '--ro-bind', '/usr/lib', '/usr/lib', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib', '/lib64',
    '--symlink', 'usr/bin', '/bin', '--tmpfs', '/usr/lib/node_modules', '--dev', '/dev', ...(options.proc === false ? [] : ['--proc', '/proc']),
    '--tmpfs', '/tmp', '--dir', '/tmp/home', '--dir', '/workspace',
  ];
  for (const name of ['sh', 'git', 'cmp', 'env', 'true', 'node', 'ls', 'cat']) {
    args.push('--ro-bind', realpathSync(`/usr/bin/${name}`), `/usr/bin/${name}`);
  }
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
  const pi = options.pi ?? executable('pi');
  const { stdout } = await exec(pi, ['--version'], { timeout: 5_000, env: trustedEnv() });
  if (stdout.trim() !== '1.5.0') throw new Error(`Phase 1 requires Pi 1.5.0; found ${stdout.trim() || 'unknown version'}`);
  return { bubblewrap };
}
