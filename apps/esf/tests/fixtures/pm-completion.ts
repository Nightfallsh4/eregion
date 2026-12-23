export type PmUsageSample = {
  scenario: string;
  turnId: string;
  attempt: number;
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  elapsedMs: number;
};

/** Totals are reported usage only; unknown calls remain explicitly visible. */
export function summarizeUsage(samples: PmUsageSample[]) {
  return samples.reduce((total, sample) => {
    total.calls++;
    total.input += sample.input ?? 0;
    total.output += sample.output ?? 0;
    total.cacheRead += sample.cacheRead ?? 0;
    total.cacheWrite += sample.cacheWrite ?? 0;
    total.elapsedMs += sample.elapsedMs;
    if (sample.input === undefined || sample.output === undefined) total.unknownUsageCalls++;
    if (sample.cacheRead === undefined || sample.cacheWrite === undefined) total.incompleteCacheCalls++;
    return total;
  }, { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, elapsedMs: 0, unknownUsageCalls: 0, incompleteCacheCalls: 0 });
}
