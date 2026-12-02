import { cp, mkdir } from 'node:fs/promises';
import { build } from 'esbuild';

const dir = 'dist/worker';
await Promise.all(['agents', 'workflows', 'node_modules'].map((name) => mkdir(`${dir}/${name}`, { recursive: true })));
await Promise.all([
  ...['builder', 'get-docs', 'planner-simple', 'tester', 'reviewer', 'designer'].map((name) => `agents/${name}.md`),
  ...['b', 'pbt-simple', 'pbr-simple', 'dpbt', 'dpbr', 'tiers'].map((name) => `workflows/${name}.json`),
].map((path) => cp(`../../${path}`, `${dir}/${path}`)));
await build({
  entryPoints: ['runtime/workflow.ts', 'runtime/provider.ts'], outdir: `${dir}/bin/esf`,
  outExtension: { '.js': '.mjs' }, platform: 'node', format: 'esm', target: 'node22', bundle: true,
  alias: { '@mariozechner/pi-coding-agent': '@earendil-works/pi-coding-agent', '@mariozechner/pi-tui': '@earendil-works/pi-tui' },
  packages: 'external',
});
