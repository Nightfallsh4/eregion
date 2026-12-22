import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { OutgoingHttpHeaders } from 'node:http';
import { fileURLToPath } from 'node:url';
import { parseQuality } from '../bootstrap/onboard-repo.js';
import { trustedEnv } from '../bootstrap/fixture.js';
import { candidateDir, candidateRef, type VerifiedCandidate } from '../execution/merge-candidate.js';
import { git, qualityPath, seedRepo } from '../execution/project-git.js';
import { prepareNpmDependencies } from '../execution/npm-dependencies.js';
import { probeIsolation, sandboxArgs } from '../execution/sandbox.js';
import type { Finding, Scenario } from './reviewer.js';

type Metadata = { startCommand: string; portEnv: string; ready: { kind: 'tcp' | 'http'; path?: string; timeoutMs?: number }; peerUrls?: Record<string, string>; envKeys?: string[]; offlineNpm?: boolean; scratchDirs?: string[]; integrationCommand?: string };
const runtime = fileURLToPath(new URL('./runtime.cjs', import.meta.url));

export async function launchReview(candidates: VerifiedCandidate[], scenario: Scenario, inspect: boolean) {
  const { bubblewrap } = await probeIsolation();
  const dir = await mkdtemp(join(tmpdir(), 'esf-review-'));
  try {
    const services = [];
    const mounts = [{ host: runtime, guest: '/review-runtime.cjs', readonly: true }];
    for (const [index, candidate] of candidates.entries()) {
      const privateRepo = join(candidateDir(candidate), 'candidate');
      const profile = parseQuality(await git(privateRepo, 'show', `${candidate.commit}:${qualityPath}`));
      const metadata = profile.reviewService as Metadata | undefined;
      const repo = candidate.enrollment.path;
      if (!metadata) throw new Error(`No approved review service for ${repo}`);
      if (metadata.envKeys?.length) throw new Error(`Review service for ${repo} needs credentials; credential injection is unavailable for previews`);
      const peerUrls = metadata.peerUrls ?? {};
      if (Object.values(peerUrls).some((peer) => !candidates.some((row) => row.enrollment.path === peer))) throw new Error(`A peer for ${repo} is outside the reviewed tuple`);
      const checkout = join(dir, `repo-${index}`);
      await seedRepo(privateRepo, candidateRef, candidate.commit, checkout);
      if (metadata.offlineNpm) {
        for (const file of ['package.json', 'package-lock.json']) {
          if (await git(privateRepo, 'ls-tree', candidate.base, '--', file) !== await git(privateRepo, 'ls-tree', candidate.commit, '--', file)) {
            throw new Error(`Review service for ${repo} changes pinned npm dependency inputs`);
          }
        }
        try {
          if (!await prepareNpmDependencies(checkout, dir)) throw new Error('No lockfile');
        } catch { throw new Error(`Review service offline dependency setup failed for ${repo}; populate the host npm cache from the pinned package-lock.json.`); }
      }
      await rm(join(checkout, '.git'), { recursive: true });
      mounts.push({ host: checkout, guest: `/review/${index}`, readonly: true });
      for (const name of metadata.scratchDirs ?? []) {
        const path = join(checkout, name);
        try { await mkdir(path, { mode: 0o700 }); }
        catch { throw new Error(`Review service scratch directory ${name} conflicts with pinned files in ${repo}`); }
        mounts.push({ host: path, guest: `/review/${index}/${name}`, readonly: false });
      }
      const integration = metadata.integrationCommand && profile.commands[metadata.integrationCommand];
      if (inspect && !integration && scenario.checks.some((check) => check.repo === repo && 'kind' in check)) {
        throw new Error(`Review service for ${repo} has no approved integration command`);
      }
      services.push({ index, repo, command: profile.commands[metadata.startCommand], integration, portEnv: metadata.portEnv, ready: metadata.ready, peerUrls });
    }
    const config = join(dir, 'config.json');
    await writeFile(config, JSON.stringify({ services, entry: scenario.entry, checks: inspect ? scenario.checks : [] }), { mode: 0o600 });
    mounts.push({ host: config, guest: '/review-config.json', readonly: true });
    const child = spawn(bubblewrap, sandboxArgs(null, ['/usr/bin/node', '/review-runtime.cjs'], mounts, { proc: false }), {
      env: trustedEnv(), stdio: ['pipe', 'pipe', 'ignore'],
    });
    child.stdin.on('error', () => {});
    const closed = once(child, 'close').catch(() => {});
    type Reply = { status: number; headers: Record<string, string>; body: string };
    const pending = new Map<number, (result: Reply) => void>();
    const unavailable = { status: 502, headers: {}, body: '' };
    let sequence = 0;
    async function relay(input: { path: string; method: string; headers: OutgoingHttpHeaders; body: string }): Promise<Reply> {
      if (finished || pending.size >= 8) return unavailable;
      return new Promise((resolve) => {
        const id = ++sequence;
        const complete = (result: Reply) => { clearTimeout(timeout); pending.delete(id); resolve(result); };
        const timeout = setTimeout(() => complete(unavailable), 10_000).unref();
        pending.set(id, complete);
        child.stdin.write(`${JSON.stringify({ ...input, id })}\n`, (error) => { if (error) complete(unavailable); });
      });
    }
    let finished = false;
    let stopped: Promise<void> | undefined;
    const stop = () => stopped ??= (async () => {
      child.stdin.end();
      if (!finished) child.kill('SIGKILL');
      await closed;
      await rm(dir, { recursive: true, force: true });
    })();
    const ready = Promise.withResolvers<void>();
    const results = Promise.withResolvers<Finding[]>();
    // Attach handlers before readiness can fail, including preview-only runs.
    void ready.promise.catch(() => {});
    void results.promise.catch(() => {});
    const fail = (reason: string) => { ready.reject(new Error(reason)); results.reject(new Error(reason)); };
    void closed.then(() => {
      finished = true;
      for (const complete of pending.values()) complete(unavailable);
      fail('Isolated services stopped before completing the review');
    });
    const timer = setTimeout(() => { fail('Review service readiness or checks timed out'); void stop().catch(() => {}); },
      Math.max(...services.map((row) => row.ready.timeoutMs ?? 10000)) + (scenario.checks.some((check) => 'kind' in check) ? 65_000 : 8000)).unref();
    createInterface({ input: child.stdout }).on('line', (line) => {
      try {
        const data = JSON.parse(line);
        if (typeof data.failed === 'string') fail(data.failed);
        if (data.ready) { ready.resolve(); if (!inspect) clearTimeout(timer); }
        if (typeof data.relay === 'number') pending.get(data.relay)?.(data);
        if (Array.isArray(data.findings)) { results.resolve(data.findings); clearTimeout(timer); }
      } catch { fail('Invalid isolated service report'); }
    });
    void closed.then(() => clearTimeout(timer));
    try { await ready.promise; }
    catch (error) { await stop(); throw error; }
    return { relay, findings: results.promise, stop, closed };
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}
