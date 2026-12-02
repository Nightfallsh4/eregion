import { createConnection } from 'node:net';

export const maxFrame = 256 * 1024;
export const workerSocket = '/broker.sock';

export function broker<T>(request: object, signal?: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const socket = createConnection(workerSocket);
    let response = '';
    const cancel = () => socket.destroy(new Error('Broker request cancelled'));
    signal?.addEventListener('abort', cancel, { once: true });
    socket.on('connect', () => socket.write(`${JSON.stringify(request)}\n`));
    socket.setEncoding('utf8').on('data', (chunk) => {
      response += chunk;
      if (response.length > maxFrame) socket.destroy(new Error('Invalid broker response'));
    });
    socket.setTimeout(11 * 60_000, cancel);
    socket.once('close', () => signal?.removeEventListener('abort', cancel));
    socket.once('error', reject).once('end', () => {
      try {
        const frame = JSON.parse(response) as { ok: boolean; result: T };
        if (!frame.ok) throw new Error('Broker refused the request');
        resolve(frame.result);
      } catch (error) { reject(error); }
    });
  });
}
