import { createHash, randomUUID } from 'node:crypto';
import { access, link, mkdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { homedir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { canonicalOwnedDirectory, readJson } from '../project/config.js';
import { executable, probeIsolation } from '../execution/sandbox.js';
import { enableUserService, readyPairingLink } from './user-service.js';
import { requireEsfNode } from './node-runtime.js';

export type InstanceRegistration = { id: string; root: string; state: string; port: number };
export type InstanceAddress = { id: string; origin: string; pairingLink: string; notice?: string };
export const controlSocket = (instance: InstanceRegistration) => join(instance.state, 'mint.sock');

export function stateHome() {
  const base = process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
  if (!isAbsolute(base)) throw new Error('XDG_STATE_HOME must be absolute');
  return join(base, 'eregion', 'esf');
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

export async function registerInstance(path: string, hostState = stateHome()): Promise<InstanceRegistration> {
  const root = await canonicalOwnedDirectory(await realpath(path));
  const rel = relative(root, hostState);
  if (!rel || (!rel.startsWith('../') && rel !== '..')) throw new Error('ESF live state must be outside the project');
  await mkdir(hostState, { recursive: true, mode: 0o700 });
  const registry = await canonicalOwnedDirectory(hostState);
  if ((await stat(registry)).mode & 0o077) throw new Error('ESF registry must be private');
  const file = join(registry, `${createHash('sha256').update(root).digest('hex')}.json`);
  if (!await readJson(file)) {
    const id = randomUUID();
    const state = join(registry, id);
    const entry = { id, root, state, port: await freePort() };
    await mkdir(state, { mode: 0o700 });
    const temporary = join(state, 'registration.json');
    await writeFile(temporary, JSON.stringify(entry), { flag: 'wx', mode: 0o600 });
    try { await link(temporary, file); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      await rm(state, { recursive: true, force: true });
    }
  }
  const entry = await readRegistration(file);
  if (entry.root !== root || entry.state !== join(registry, entry.id)) throw new Error('ESF registration does not match this project');
  return entry;
}

export async function readRegistration(file: string): Promise<InstanceRegistration> {
  const entry = await readJson(file) as InstanceRegistration | undefined;
  if (!entry || !/^[a-f0-9-]{36}$/.test(entry.id) || !Number.isInteger(entry.port) || entry.port < 1024 || entry.port > 65535 ||
    !isAbsolute(entry.root) || !isAbsolute(entry.state)) throw new Error('Invalid ESF host registration');
  await canonicalOwnedDirectory(entry.root);
  await canonicalOwnedDirectory(entry.state);
  if ((await stat(entry.state)).mode & 0o077) throw new Error('ESF state directory must be private');
  return entry;
}

export async function ensureInstance(root: string, model = '', options: { reconfigure?: boolean } = {}): Promise<InstanceAddress> {
  requireEsfNode(process.version, process.execPath);
  for (const command of ['git', 'wt', 'systemctl']) executable(command);
  await probeIsolation();
  for (const asset of ['index.html', 'worker/bin/esf/workflow.mjs']) {
    await access(new URL(`../../dist/${asset}`, import.meta.url)).catch(() => { throw new Error('Build the ESF app before running /esf-setup'); });
  }
  const entry = await registerInstance(root);
  const origin = `http://127.0.0.1:${entry.port}`;
  const runtime = await enableUserService(entry, model, options);
  const notice = runtime.usingPreviousRuntime
    ? `This project uses ESF from ${runtime.app}. To switch to this checkout, run /esf-setup --reconfigure once when work has settled.` : undefined;
  const pairingLink = await readyPairingLink(entry).catch((error: Error) => {
    if (notice) throw new Error(`${error.message}\n${notice}`);
    throw error;
  });
  return { id: entry.id, origin, pairingLink, notice };
}