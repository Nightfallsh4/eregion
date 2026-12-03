import { createConnection } from 'node:net';
import { authorize, httpUrl, type AccessContext, type AccessPolicy, type Operation } from './access-policy.js';

type Method = Extract<Operation, { kind: 'http' }>['method'];
const maxBody = 24 * 1024;

/** Trusted broker. No cookie jar, auth headers, redirects or raw sockets are delegated. */
export async function mediatedHttp(policy: AccessPolicy, context: AccessContext, input: { url: string; method: Method; body?: string }, signal?: AbortSignal) {
  const url = httpUrl(input.url);
  if (input.body !== undefined && (input.method !== 'POST' || Buffer.byteLength(input.body) > maxBody)) throw new TypeError('Invalid HTTP request body');
  const request = { ...context, operation: { kind: 'http' as const, origin: url.origin, method: input.method } };
  const decision = await authorize(policy, request);
  if (decision.status !== 'allowed') return decision;
  const timeout = AbortSignal.timeout(10_000);
  const response = await fetch(url, { method: input.method, body: input.body, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > maxBody) throw new Error('HTTP response exceeds permitted size');
      chunks.push(value);
    }
    return { status: 'ok' as const, code: response.status, body: Buffer.concat(chunks).toString('utf8') };
  } finally { await reader?.cancel().catch(() => {}); }
}

/** Destination-level TCP reachability only. Never gives the worker a socket or sends bytes. */
export async function mediatedConnect(policy: AccessPolicy, context: AccessContext, input: { host: string; port: number }, signal?: AbortSignal) {
  const decision = await authorize(policy, { ...context, operation: { kind: 'connect', ...input } });
  if (decision.status !== 'allowed') return decision;
  signal?.throwIfAborted();
  const connected = await new Promise<boolean>((resolve) => {
    const socket = createConnection({ ...input, signal });
    const finish = (ok: boolean) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(5000, () => finish(false)).once('error', () => finish(false)).once('connect', () => finish(true));
  });
  return { status: 'ok' as const, connected };
}
