import { execFileSync } from 'node:child_process';
import { access, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startEsf } from '../service.js';
import { createDemoFixture } from './fixture.js';

export function preflight() {
  if (process.platform !== 'linux' || process.getuid?.() === 0) throw new Error('The ESF demo requires an unprivileged Linux user');
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 19)) throw new Error('ESF requires Node 22.19 or newer');
  const version = execFileSync('pi', ['--version'], { encoding: 'utf8', timeout: 5_000 }).trim();
  if (version !== '1.5.0') throw new Error(`Phase 1 requires Pi 1.5.0 with Pi Durable 1.5.0; found Pi ${version}`);
}

async function main() {
  preflight();
  await access(new URL('../../dist/index.html', import.meta.url)).catch(() => { throw new Error('Build the ESF dashboard before launching the demo'); });
  const root = await mkdtemp(join(tmpdir(), 'eregion-esf-'));
  const fixture = await createDemoFixture(join(root, 'fixture'));
  const service = await startEsf({ fixture });
  const stop = () => void service.close().catch((error) => { console.error(error.message); process.exitCode = 1; });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const link = await service.pairingLink();
    console.log(`Dashboard: ${service.origin}/\nPair this browser once: ${link}\nDisposable fixture: ${fixture.root}`);
  } catch (error) {
    await service.close();
    throw error;
  }
}

main().catch((error: Error) => { console.error(`ESF demo refused to start: ${error.message}`); process.exitCode = 1; });
