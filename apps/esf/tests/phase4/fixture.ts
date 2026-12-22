import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixtureGit as git } from '../../src/bootstrap/fixture.js';
import type { Scenario } from '../../src/review/reviewer.js';

export const routes = ['api', 'web'];
export const requirement = 'Render the updated API label alongside the web label';
export const scenario: Scenario = { entry: 'web', instructions: 'Open / and compare the API and web labels.',
  checks: [{ repo: 'web', path: '/', contains: 'web=Available, API=Available', requirement }] };

export async function createServiceRepos(root: string, readinessFailure = false, reviewDelayMs = 0, offlineScratch = false) {
  for (const repo of routes) {
    const path = join(root, repo);
    const peerUrls = repo === 'web' ? { API_URL: 'api' } : undefined;
    await mkdir(join(path, '.pi'), { recursive: true });
    await git(path, 'init', '--initial-branch=dev', '--template=');
    await writeFile(join(path, '.pi/quality.json'), JSON.stringify({ commands: { unit: 'test -s status.txt', start: 'node server.cjs', ...(offlineScratch ? { combine: 'test -s data/ready' } : {}) },
      required: ['unit'], mergeTarget: 'dev', reviewService: { startCommand: 'start', portEnv: 'PORT',
        ready: { kind: 'http', path: readinessFailure && repo === 'api' ? '/missing' : '/ready', timeoutMs: 2000 }, peerUrls,
        ...(offlineScratch ? { offlineNpm: true, scratchDirs: ['data'], integrationCommand: 'combine' } : {}) } }));
    if (offlineScratch) {
      await writeFile(join(path, 'package.json'), JSON.stringify({ name: 'review-fixture', version: '1.0.0' }));
      await writeFile(join(path, 'package-lock.json'), JSON.stringify({ name: 'review-fixture', version: '1.0.0', lockfileVersion: 3, packages: { '': { name: 'review-fixture', version: '1.0.0' } } }));
    }
    await writeFile(join(path, 'status.txt'), 'Ready\n');
    await writeFile(join(path, 'server.cjs'), `
const {readFileSync,writeFileSync} = require('node:fs');
const http = require('node:http');
const status = readFileSync('status.txt','utf8').trim();
if (${offlineScratch}) writeFileSync('data/ready', 'scratch');
http.createServer(async (req,res) => {
  if (req.url === '/ready') return res.end('Ready');
  if (req.url === '/missing') return res.writeHead(404).end();
  if (req.url === '/inspect') {
    const writable = (() => {try {writeFileSync('untracked','mutation'); return true;} catch {return false;}})();
    return res.end(JSON.stringify({writable, cookie: req.headers.cookie ?? null, providerToken: process.env.PI_API_KEY ?? null}));
  }
  try {
    if (process.env.API_URL && req.headers.accept === '*/*' && ${reviewDelayMs}) await new Promise((resolve) => setTimeout(resolve, ${reviewDelayMs}));
    const body = process.env.API_URL ? 'web=' + status + ', API=' + (await (await fetch(process.env.API_URL)).text()) : status;
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Set-Cookie': 'fixture=never'}).end(body);
  } catch {res.writeHead(502).end();}
}).listen(Number(process.env.PORT), '127.0.0.1');
`);
    await git(path, 'add', '.'); await git(path, 'commit', '-m', 'Initial service');
  }
}
