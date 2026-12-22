import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';

if (process.argv.length !== 3 || !['1', '2', '3', '4', '5', '6'].includes(process.argv[2])) {
  throw new Error('Usage: bun run verify:phase <1|2|3|4|5|6>');
}
const phases = Array.from({ length: Number(process.argv[2]) }, (_, index) => `phase${index + 1}`);
const files = phases.flatMap((phase) => {
  const entries = readdirSync(`tests/${phase}`).filter((file) => file.endsWith('.test.ts')).sort();
  if (!entries.length) throw new Error(`Missing ${phase} Node acceptance tests`);
  return entries.map((file) => `tests/${phase}/${file}`);
});
const browser = phases.map((phase) => `tests/browser/${phase}.spec.ts`);
if (browser.some((path) => !existsSync(path))) throw new Error('Missing browser acceptance tests');
for (const args of [['build'], ['test', ...files], ['test:browser', ...browser]]) {
  const child = spawnSync('bun', ['run', ...args], { stdio: 'inherit' });
  if (child.error) throw child.error;
  if (child.status !== 0) process.exit(child.status ?? 1);
}
