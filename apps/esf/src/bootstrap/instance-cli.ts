import { parseArgs } from 'node:util';
import { ensureInstance, readRegistration } from './instance.js';
import { startEsf } from '../service.js';
import { probeIsolation } from '../execution/sandbox.js';

async function main() {
  const { values } = parseArgs({ options: { setup: { type: 'string' }, serve: { type: 'string' }, model: { type: 'string' } } });
  if (values.setup && !values.serve) {
    const instance = await ensureInstance(values.setup, values.model);
    console.log(`Dashboard: ${instance.origin}/\nPair this browser once: ${instance.pairingLink}\nInstance: ${instance.id}`);
    return;
  }
  if (!values.serve || values.setup) throw new Error('Expected --setup <project> or --serve <host registration>');
  const project = await readRegistration(values.serve);
  await probeIsolation();
  const service = await startEsf({ project, model: values.model });
  const stop = () => void service.close().catch((error) => { console.error(String(error)); process.exitCode = 1; });
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
main().catch((error: Error) => { console.error(`ESF could not start: ${error.message}`); process.exitCode = 1; });
