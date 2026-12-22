import { parseArgs } from 'node:util';
import { ensureInstance, readRegistration } from './instance.js';
import { startEsf } from '../service.js';
import { probeIsolation } from '../execution/sandbox.js';

async function main() {
  const { values } = parseArgs({ options: { setup: { type: 'string' }, serve: { type: 'string' }, model: { type: 'string' }, reconfigure: { type: 'boolean' } } });
  if (values.setup && !values.serve) {
    const instance = await ensureInstance(values.setup, values.model, { reconfigure: values.reconfigure });
    console.log(`Dashboard: ${instance.origin}/\nPair this browser once: ${instance.pairingLink}\nInstance: ${instance.id}${instance.notice ? `\n${instance.notice}` : ''}`);
    return;
  }
  if (!values.serve || values.setup || values.reconfigure) throw new Error('Expected --setup <project> [--reconfigure] or --serve <host registration>');
  const project = await readRegistration(values.serve);
  await probeIsolation();
  const service = await startEsf({ project, model: values.model });
  const stop = () => void service.close().catch((error) => { console.error(String(error)); process.exitCode = 1; });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
main().catch((error: Error) => { console.error(`ESF could not start: ${error.message}`); process.exitCode = 1; });
