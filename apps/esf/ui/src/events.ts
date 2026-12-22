import type { Snapshot } from '../../src/contracts.js';

// A project reset includes task history, review evidence, and agent transcripts.
const maxFrameLength = 8 * 1024 * 1024;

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
    let rotating = false;
    try {
      const response = await fetch('/api/v1/events', {
        signal, headers: { 'X-ESF-CSRF': csrf, 'Last-Event-ID': String(cursor) },
      });
      if (response.status === 403) refused = true;
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        if (refused) throw new Error('Pair this browser with ESF again');
        throw new Error('Event stream unavailable');
      }
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      reportConnection(true);
      try {
        let buffer = '';
        let rotateNotice = false;
        while (!signal.aborted) {
          const { value, done } = await reader.read();
          if (done) { rotating = rotateNotice && buffer.length === 0; break; }
          buffer += value;
          for (let end = buffer.indexOf('\n\n'); end >= 0; end = buffer.indexOf('\n\n')) {
            if (end > maxFrameLength) throw new Error('Unexpected event frame');
            const frame = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            rotateNotice = frame === ': rotate';
            const match = /^id: (\d+)\nevent: (snapshot|reset)\ndata: (.+)$/.exec(frame);
            if (!match) continue;
            const snapshot = JSON.parse(match[3]) as Snapshot;
            cursor = Number(match[1]);
            receive(snapshot, match[2] === 'reset');
          }
          if (buffer.length > maxFrameLength) throw new Error('Unexpected event frame');
        }
      } finally { await reader.cancel().catch(() => {}); }
    } catch (error) {
      if (refused) throw error;
    } finally { if (!signal.aborted && !rotating) reportConnection(false); }
    if (!signal.aborted && !rotating) await new Promise((resolve) => setTimeout(resolve, 600));
  }
}
