import assert from 'node:assert/strict';
import test from 'node:test';
import { followEvents } from '../../ui/src/events.js';

const encode = (text: string) => new TextEncoder().encode(text);
const frame = (cursor: number, text: string) => `id: ${cursor}\nevent: reset\ndata: ${JSON.stringify({ cursor, task: null, messages: [{ id: 'test', text }] })}\n\n`;

test('large split snapshots survive a planned reconnect without an offline banner', async (t) => {
  const stop = new AbortController();
  const requests: string[] = [];
  const large = frame(1, 'x'.repeat(400_000));
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    requests.push(new Headers(init.headers).get('Last-Event-ID')!);
    if (requests.length > 2) { stop.abort(); throw new Error('Unexpected reconnect'); }
    const chunks = requests.length === 1 ? [large.slice(0, 300_000), large.slice(300_000), ': rotate\n\n'] : [frame(2, 'next')];
    return new Response(new ReadableStream({ start(controller) { for (const chunk of chunks) controller.enqueue(encode(chunk)); controller.close(); } }));
  });
  const connections: boolean[] = [];
  const received: number[] = [];
  await followEvents({ csrf: 'fixture', cursor: 0, signal: stop.signal,
    reportConnection(connected) { connections.push(connected); },
    receive(snapshot) { received.push(snapshot.cursor); if (snapshot.cursor === 2) stop.abort(); },
  });
  assert.deepEqual(requests, ['0', '1']);
  assert.deepEqual(received, [1, 2]);
  assert.deepEqual(connections, [true, true]);
});
