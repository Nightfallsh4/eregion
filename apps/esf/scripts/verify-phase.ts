import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';

if (process.argv.length !== 3 || process.argv[2] !== '1') {
  throw new Error('Usage: bun run verify:phase 1 (only Phase 1 is implemented)');
}
const files = readdirSync('tests/phase1').filter((file) => file.endsWith('.test.ts')).sort().map((file) => `tests/phase1/${file}`);
const browser = 'tests/browser/phase1.spec.ts';
if (!files.length || !existsSync(browser)) throw new Error('Missing Phase 1 acceptance tests');
for (const args of [['build'], ['test', ...files], ['test:browser', browser]]) {
  const child = spawnSync('bun', ['run', ...args], { stdio: 'inherit' });
  if (child.error) throw child.error;
  if (child.status !== 0) process.exit(child.status ?? 1);
}
