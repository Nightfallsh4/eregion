import type { IncomingMessage, ServerResponse } from 'node:http';
import type { EsfStore } from '../durable-store.js';

export function streamEvents(req: IncomingMessage, res: ServerResponse, store: Pick<EsfStore, 'eventsSince'>) {
  const previous = req.headers['last-event-id'];
  let cursor = typeof previous === 'string' && /^\d+$/.test(previous) ? Number(previous) : NaN;
  let pending = false;
  let lastWrite = Date.now();
  const rotateAt = lastWrite + 60_000;
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  async function pump() {
    if (pending || res.destroyed || res.writableEnded || res.writableNeedDrain) return;
    if (Date.now() >= rotateAt) { res.end(': rotate\n\n'); return; }
    pending = true;
    try {
      const replay = await store.eventsSince(cursor);
      for (const snapshot of replay.snapshots) {
        if (res.destroyed || res.writableEnded) return;
        const writable = res.write(`id: ${snapshot.cursor}\nevent: ${replay.reset ? 'reset' : 'snapshot'}\ndata: ${JSON.stringify(snapshot)}\n\n`);
        cursor = snapshot.cursor;
        lastWrite = Date.now();
        // False means this frame was queued. Resume from its cursor once
        // Node has flushed the buffer; ending here drops subsequent updates.
        if (!writable) return;
      }
      if (Date.now() - lastWrite >= 10_000) {
        res.write(': heartbeat\n\n');
        lastWrite = Date.now();
      }
    } catch { res.destroy(); }
    finally { pending = false; }
  }
  const timer = setInterval(() => void pump(), 200);
  res.once('close', () => clearInterval(timer));
  void pump();
}
