import { createServer, type IncomingMessage } from 'node:http';
import { once } from 'node:events';
import { ActionConflict } from '../contracts.js';
import { launchReview } from './launcher.js';
import { candidateRefs, matchesTuple, validScenario, type IntegrationSpec, type ReviewReceipt } from './reviewer.js';

export type PreviewRef = { url: string };
const host = '127.0.0.2'; // Different hostname keeps port-insensitive dashboard cookies off the wire.
const forwarded = ['accept', 'accept-language', 'content-type', 'range'] as const;
const returned = ['content-type', 'content-length', 'content-encoding', 'content-range', 'accept-ranges'] as const;
const policy = "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; worker-src 'none'; frame-src 'none'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'";

async function readBody(req: IncomingMessage) {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > 256 * 1024) throw new Error('Preview request is too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

type Session = { ref: PreviewRef; closed: Promise<unknown>; stop(): Promise<void> };
export function previews() {
  const active = new Map<string, Promise<Session>>();
  const reviewing = new Map<string, Session>();
  async function expose(launch: Awaited<ReturnType<typeof launchReview>>, ownLaunch: boolean): Promise<Session> {
    let expected = '';
    const server = createServer({ requestTimeout: 10000, headersTimeout: 5000 }, (req, res) => {
      const foreign = req.headers['sec-fetch-site'] === 'cross-site';
      const opening = req.method === 'GET' && req.url === '/' && req.headers['sec-fetch-mode'] === 'navigate' && req.headers['sec-fetch-dest'] === 'document';
      if (req.headers.host !== expected || (foreign && !opening) || req.headers.origin && req.headers.origin !== `http://${expected}` ||
        !req.url || !/^\/(?!\/)[^\s\\]*$/.test(req.url) || !['GET', 'HEAD', 'POST'].includes(req.method ?? '')) {
        res.writeHead(403).end(); return;
      }
      void (async () => {
        const body = await readBody(req);
        const headers = Object.fromEntries(forwarded.flatMap((key) => req.headers[key] === undefined ? [] : [[key, req.headers[key]]]));
        const result = await launch.relay({ path: req.url!, method: req.method!, body: body.toString('base64'), headers: { ...headers, host: expected, 'content-length': body.length } });
        const safe = Object.fromEntries(returned.flatMap((key) => result.headers[key] === undefined ? [] : [[key, result.headers[key]]]));
        res.writeHead(result.status, { ...safe, 'cache-control': 'no-store', 'content-security-policy': policy,
          'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff', 'cross-origin-opener-policy': 'same-origin' });
        res.end(Buffer.from(result.body, 'base64'));
      })().catch(() => { if (!res.headersSent) res.writeHead(502).end(); else res.destroy(); });
    });
    let stopping: Promise<void> | undefined;
    const stop = () => stopping ??= Promise.all([
      new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }), ownLaunch ? launch.stop() : undefined,
    ]).then(() => {});
    try {
      server.listen(0, host);
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing preview address');
      expected = `${host}:${address.port}`;
      return { ref: { url: `http://${expected}/` }, stop, closed: launch.closed };
    } catch (error) { await stop(); throw error; }
  }
  async function open(review: ReviewReceipt, input: IntegrationSpec): Promise<Session> {
    if (review.taskId !== input.taskId || !matchesTuple(review, candidateRefs(input.candidates)) || !validScenario(review.scenario, review.refs.map(({ repo }) => repo))) {
      throw new ActionConflict('The reviewed revisions are no longer available');
    }
    try { return await expose(await launchReview(input.candidates, review.scenario, false), true); }
    catch (error) {
      const detail = error instanceof Error && /^(?:No approved review service|Review service |Service readiness failed:)/.test(error.message)
        ? ` ${error.message}` : ' Check that the pinned review services are available and ready.';
      throw new ActionConflict(`Preview could not start.${detail}`);
    }
  }
  async function stopPreview(id: string) {
    const current = active.get(id);
    if (!current) return;
    active.delete(id);
    await (await current).stop();
  }
  return {
    async attachReview(id: string, launch: Awaited<ReturnType<typeof launchReview>>) {
      const session = await expose(launch, false);
      reviewing.set(id, session);
      const detach = async () => {
        if (reviewing.get(id) === session) reviewing.delete(id);
        await session.stop();
      };
      void session.closed.then(detach).catch(() => {});
      return detach;
    },
    async startPreview(review: ReviewReceipt, input: IntegrationSpec) {
      let pending = active.get(review.id);
      if (!pending) {
        if (active.size >= 3) throw new ActionConflict('Stop another restarted preview before opening this one.');
        const opening = open(review, input);
        pending = opening;
        active.set(review.id, opening);
        void opening.then((session) => {
          const cleanup = async () => { if (active.get(review.id) === opening) await stopPreview(review.id); };
          const timer = setTimeout(() => { void cleanup().catch(() => {}); }, 30 * 60_000).unref();
          return session.closed.then(async () => { clearTimeout(timer); await cleanup(); });
        }).catch(() => {});
      }
      try { return (await pending).ref; }
      catch (error) { if (active.get(review.id) === pending) active.delete(review.id); throw error; }
    },
    async status(id: string) { return reviewing.get(id)?.ref ?? (await active.get(id)?.catch(() => undefined))?.ref ?? null; },
    stopPreview,
    async close() { await Promise.allSettled([...active.keys()].map(stopPreview).concat([...reviewing.values()].map((session) => session.stop()))); },
  };
}
