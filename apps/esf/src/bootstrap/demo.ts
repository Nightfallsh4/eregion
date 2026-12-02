import { access, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';
import { startEsf } from '../service.js';
import { createDemoFixture, reopenDemoFixture } from './fixture.js';
import { executable, probeIsolation } from '../execution/sandbox.js';

async function preflight() {
  if (process.platform !== 'linux' || process.getuid?.() === 0) throw new Error('The ESF demo requires an unprivileged Linux user');
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 19)) throw new Error('ESF requires Node 22.19 or newer');
  executable('git');
  executable('wt');
  await probeIsolation();
}

async function main() {
  const { values } = parseArgs({ options: { resume: { type: 'string' }, model: { type: 'string' } } });
  await preflight();
  for (const asset of ['index.html', 'worker/bin/esf/workflow.mjs']) {
    await access(new URL(`../../dist/${asset}`, import.meta.url)).catch(() => { throw new Error('Build the ESF app before launching the demo'); });
  }
  const parent = await realpath(tmpdir());
  if (values.resume && !/^eregion-esf-[a-zA-Z0-9]{6}$/.test(values.resume)) throw new Error('Resume expects a demo ID printed by this launcher');
  const root = values.resume ? join(parent, values.resume) : await mkdtemp(join(parent, 'eregion-esf-'));
  const fixturePath = join(root, 'fixture');
  const fixture = values.resume ? await reopenDemoFixture(fixturePath) : await createDemoFixture(fixturePath);
  const configPath = join(fixture.root, 'launcher.json');
  const saved = values.resume ? JSON.parse(await readFile(configPath, 'utf8')) as { port: number; model?: string } : undefined;
  if (saved && (!Number.isInteger(saved.port) || saved.port < 1 || saved.port > 65535 ||
    (saved.model !== undefined && typeof saved.model !== 'string'))) throw new Error('Invalid demo launcher state');
  if (values.resume && values.model) throw new Error('Resume keeps the original model selection');
  const model = saved?.model ?? values.model;
  const service = await startEsf({ fixture, port: saved?.port, model });
  const stop = () => void service.close().catch((error) => { console.error(error.message); process.exitCode = 1; });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    if (!saved) await writeFile(configPath, JSON.stringify({ port: Number(new URL(service.origin).port), model }), { flag: 'wx', mode: 0o600 });
    const link = await service.pairingLink();
    console.log(`Dashboard: ${service.origin}/\nPair this browser once: ${link}\nDisposable fixture: ${fixture.root}\nDemo ID: ${basename(root)}`);
  } catch (error) {
    await service.close();
    throw error;
  }
}

main().catch((error: Error) => { console.error(`ESF demo refused to start: ${error.message}`); process.exitCode = 1; });
