import { execFile } from 'node:child_process';
import { mkdir, readFile, chmod } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { atomicWrite, canonicalOwnedDirectory } from '../project/config.js';
import { executable } from '../execution/sandbox.js';
import { controlSocket, type InstanceRegistration } from './instance.js';

const exec = promisify(execFile);
const app = fileURLToPath(new URL('../..', import.meta.url));
const unitName = (id: string) => `eregion-esf@${id}.service`;
function quote(value: string) {
  if (/[\x00-\x1f\x7f]/.test(value)) throw new TypeError('Unsupported control character in service argument');
  return `"${value.replaceAll('%', '%%').replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

export async function enableUserService(entry: InstanceRegistration, model: string) {
  const units = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'systemd', 'user');
  await mkdir(units, { recursive: true, mode: 0o700 });
  await canonicalOwnedDirectory(units);
  const file = join(units, unitName(entry.id));
  const path = [...new Set([dirname(process.execPath), ...['git', 'wt', 'bwrap', 'pi'].map((name) => dirname(executable(name)))])].join(':');
  const command = [process.execPath, '--import', import.meta.resolve('tsx'), join(app, 'src/bootstrap/instance-cli.ts'),
    '--serve', join(entry.state, 'registration.json'), '--model', model].map(quote).join(' ');
  // WorkingDirectory= consumes a path, not a quoted command-line argument.
  const workingDirectory = `WorkingDirectory=${app.replaceAll('%', '%%')}\n`;
  const unit = `[Unit]\nDescription=Eregion Software Factory (${entry.id})\n\n[Service]\nType=exec\n${workingDirectory}Environment=${quote(`PATH=${path}`)}\nExecStart=:${command}\nRestart=on-failure\nRestartSec=2\nUMask=0077\n\n[Install]\nWantedBy=default.target\n`;
  const previous = await readFile(file, 'utf8').catch((error) => { if (error.code !== 'ENOENT') throw error; });
  const legacy = unit.replace(workingDirectory, `WorkingDirectory=${quote(app)}\n`);
  if (previous !== undefined && previous !== unit && previous !== legacy) throw new Error('ESF unit settings changed; stop and reconfigure the existing user unit explicitly');
  if (previous !== unit) {
    await atomicWrite(file, unit);
    await chmod(file, 0o600);
  }
  const systemctl = executable('systemctl');
  try {
    await exec(systemctl, ['--user', 'daemon-reload'], { timeout: 10_000 });
    await exec(systemctl, ['--user', 'enable', '--now', unitName(entry.id)], { timeout: 20_000 });
  } catch { throw new Error(`Could not enable ${unitName(entry.id)}; check your systemd user session`); }
}

export async function readyPairingLink(entry: InstanceRegistration) {
  const until = Date.now() + 10_000;
  do {
    const ticket = await new Promise<string>((resolve, reject) => {
      const socket = createConnection(controlSocket(entry));
      let value = '';
      socket.setTimeout(1000, () => socket.destroy(new Error('Pairing socket did not respond')));
      socket.setEncoding('utf8').on('data', (chunk: string) => {
        value += chunk;
        if (value.length > 512) socket.destroy(new Error('Invalid pairing response'));
      });
      socket.once('error', reject).once('end', () => resolve(value));
    }).catch(() => '');
    if (/^[\w-]{20,128}$/.test(ticket)) return `http://127.0.0.1:${entry.port}/#${ticket}`;
    await wait(150);
  } while (Date.now() < until);
  throw new Error(`ESF did not become ready. Inspect journalctl --user -u ${unitName(entry.id)}; the stable port was not reassigned.`);
}