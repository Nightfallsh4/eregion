import { execFile } from 'node:child_process';
import { lstat, mkdir, readFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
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

type UnitSettings = { app: string; node: string; loader: string; path: string; model: string };
const instanceCli = (appPath: string) => join(appPath, 'src/bootstrap/instance-cli.ts');
const registration = (entry: InstanceRegistration) => join(entry.state, 'registration.json');

function renderUnit(entry: InstanceRegistration, settings: UnitSettings, legacy = false) {
  const { app: appPath, node, loader, path, model } = settings;
  const command = [node, '--import', loader, instanceCli(appPath), '--serve', registration(entry), '--model', model].map(quote).join(' ');
  // WorkingDirectory= consumes a path, not a quoted command-line argument.
  const workingDirectory = legacy ? quote(appPath) : appPath.replaceAll('%', '%%');
  return `[Unit]\nDescription=Eregion Software Factory (${entry.id})\n\n[Service]\nType=exec\nWorkingDirectory=${workingDirectory}\nEnvironment=${quote(`PATH=${path}`)}\nExecStart=:${command}\nRestart=on-failure\nRestartSec=2\nUMask=0077\n\n[Install]\nWantedBy=default.target\n`;
}

function generatedSettings(entry: InstanceRegistration, unit: string): UnitSettings | undefined {
  const unquote = (value: string) => value.slice(1, -1).replace(/\\(["\\])/g, '$1').replaceAll('%%', '%');
  const command = /^ExecStart=:(.*)$/m.exec(unit)?.[1];
  const environment = /^Environment=("PATH=.*")$/m.exec(unit)?.[1];
  const directory = /^WorkingDirectory=(.+)$/m.exec(unit)?.[1];
  const args = command?.match(/"(?:[^"\\\x00-\x1f\x7f]|\\["\\])*"/g);
  if (!environment || !directory || args?.length !== 8) return;
  const [node, importFlag, loader, script, serveFlag, file, modelFlag, model] = args.map(unquote);
  const app = directory.startsWith('"') ? unquote(directory) : directory.replaceAll('%%', '%');
  const localLoader = loader.startsWith('file:///') || isAbsolute(loader);
  if (!isAbsolute(node) || !isAbsolute(app) || !localLoader || script !== instanceCli(app) || file !== registration(entry) ||
    importFlag !== '--import' || serveFlag !== '--serve' || modelFlag !== '--model') return;
  const settings = { app, node, loader, path: unquote(environment).slice('PATH='.length), model };
  // Round-trip the entire file. A unit with edited directives or a different
  // project registration is not a managed unit, even if its name matches.
  if (renderUnit(entry, settings) === unit || renderUnit(entry, settings, true) === unit) return settings;
}

export async function enableUserService(entry: InstanceRegistration, model: string, options: { reconfigure?: boolean } = {}) {
  const units = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'systemd', 'user');
  await mkdir(units, { recursive: true, mode: 0o700 });
  await canonicalOwnedDirectory(units);
  const name = unitName(entry.id);
  const file = join(units, name);
  const info = await lstat(file).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  if (info && (!info.isFile() || info.uid !== process.getuid?.() || info.size > 32_768)) throw new Error(`Refusing to replace an unmanaged ${name}`);
  const previous = info ? await readFile(file, 'utf8') : undefined;
  const installed = previous === undefined ? undefined : generatedSettings(entry, previous);
  if (previous !== undefined && !installed) throw new Error(`ESF unit settings changed outside ESF; inspect ${name} before replacing it`);

  const selected = installed && !options.reconfigure ? installed : {
    app, node: process.execPath, loader: import.meta.resolve('tsx'), model,
    path: [...new Set([dirname(process.execPath), ...['git', 'wt', 'bwrap', 'pi'].map((tool) => dirname(executable(tool)))])].join(':'),
  };
  const unit = renderUnit(entry, selected);
  const switching = installed !== undefined && options.reconfigure === true && unit !== renderUnit(entry, installed);
  const systemctl = executable('systemctl');
  const ctl = (...args: string[]) => exec(systemctl, ['--user', ...args], { timeout: 20_000 });
  if (switching) {
    await atomicWrite(`${file}.previous`, previous!);
    try { await ctl('stop', name); }
    catch { throw new Error(`Could not stop ${name}; its installed configuration was not changed`); }
  }
  try {
    if (previous !== unit) await atomicWrite(file, unit);
    await ctl('daemon-reload');
    await ctl('enable', '--now', name);
  } catch {
    if (switching) {
      try {
        await atomicWrite(file, previous!);
        await ctl('daemon-reload');
        await ctl('enable', '--now', name);
      } catch { throw new Error(`Could not start or restore ${name}; the previous unit is saved at ${file}.previous`); }
      throw new Error(`Could not enable the new ${name}; the previous configuration was restored`);
    }
    throw new Error(`Could not enable ${name}; check your systemd user session${installed ? ' or use /esf-setup --reconfigure to replace an obsolete runtime' : ''}`);
  }
  return { app: selected.app, usingPreviousRuntime: resolve(selected.app) !== resolve(app) };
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