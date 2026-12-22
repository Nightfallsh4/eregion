import { setTimeout as delay } from 'node:timers/promises';

type Cause = 'auth' | 'limit' | 'temporary' | 'unknown';
const reasons: Record<Cause, string> = {
  auth: 'Check the selected model in Pi and renew the provider sign-in before retrying.',
  limit: 'The provider reported a usage limit or insufficient quota. Check the provider before retrying.',
  temporary: 'The model provider or connection was temporarily unavailable. Try again shortly.',
  unknown: 'The model request did not complete. Check the selected model and provider in Pi before retrying.',
};

export class ModelRequestFailure extends Error {
  constructor(readonly category: Cause) { super(reasons[category]); }
}

function classify(message: string): Cause {
  if (/\b(?:401|403)\b|unauthori[sz]ed|invalid.api.key|authentication|token.{0,20}expired/i.test(message)) return 'auth';
  if (/\b429\b|quota|rate.limit|usage.limit/i.test(message)) return 'limit';
  if (/\b50[0234]\b|timed? ?out|overloaded|temporarily unavailable|fetch failed|ECONNRESET|EAI_AGAIN/i.test(message)) return 'temporary';
  return 'unknown';
}

/** Retry a transient completion once. No tools or other side effects are replayed. */
export async function providerCompletion<T extends { stopReason: string; errorMessage?: string }>(send: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    let category: Cause;
    try {
      const response = await send();
      if (response.stopReason !== 'error' && response.stopReason !== 'aborted') return response;
      category = classify(response.errorMessage ?? '');
    } catch (error) {
      category = classify(error instanceof Error ? error.message : '');
    }
    signal.throwIfAborted();
    if (attempt || category !== 'temporary') throw new ModelRequestFailure(category);
    await delay(500, undefined, { signal });
  }
}
