export type ReadyQueue = readonly { id: string; eligible?: boolean }[];

/** The queue is in durable priority order. Ineligible rows never occupy a slot. */
export function selectReadyRuns(queue: ReadyQueue, activeSlots: number, limit = 3): string[] {
  return queue.filter(({ eligible }) => eligible !== false)
    .slice(0, Math.max(0, limit - activeSlots)).map(({ id }) => id);
}
