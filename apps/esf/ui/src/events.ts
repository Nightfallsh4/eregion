import type { Snapshot } from '../../src/contracts.js';

// EventSource cannot set the pairing-verifier header. Fetch carries the
// header and resumes the same SSE protocol with the last committed ID.
export async function followEvents(options: {
  csrf: string;
  cursor: number;
  signal: AbortSignal;
  reportConnection(connected: boolean): void;
  receive(snapshot: Snapshot, reset: boolean): void;
}) {
  const { csrf, signal, reportConnection, receive } = options;
  let cursor = options.cursor;
  while (!signal.aborted) {
    let refused = false;
    try {
      const response = await fetch('/api/v1/events', {
        signal, headers: { 'X-ESF-CSRF': csrf, 'Last-Event-ID': String(cursor) },
      });
      if (response.status === 403) refused = true;
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        if (refused) throw new Error('Pair this browser with the fixture service again');
        throw new Error('Event stream unavailable');
      }
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      reportConnection(true);
      try {
        let buffer = '';
        while (!signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += value;
          for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
            const frame = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            const match = /^id: (\d+)\nevent: (snapshot|reset)\ndata: (.+)$/.exec(frame);
            if (!match) continue;
            const snapshot = JSON.parse(match[3]) as Snapshot;
            cursor = Number(match[1]);
            receive(snapshot, match[2] === 'reset');
          }
          if (buffer.length > 256_000) throw new Error('Unexpected event frame');
        }
      } finally { await reader.cancel().catch(() => {}); }
    } catch (error) {
      if (refused) throw error;
    } finally { if (!signal.aborted) reportConnection(false); }
    if (!signal.aborted) await new Promise((resolve) => setTimeout(resolve, 600));
  }
}
