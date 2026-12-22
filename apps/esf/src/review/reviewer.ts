import { randomUUID } from 'node:crypto';
import { oid } from '../execution/project-git.js';
import type { VerifiedCandidate } from '../execution/merge-candidate.js';
import { launchReview } from './launcher.js';

export type CandidateRef = { repo: string; commit: string };
type ScenarioCheck = { repo: string; path: string; requirement: string } & ({ contains: string } | { kind: 'command' });
export type Scenario = { entry: string; instructions: string; checks: ScenarioCheck[] };
export type Finding = { repo: string; path: string; requirement: string; expected: string; observed: string; passed: boolean; output?: string };
export type ReviewReceipt = { id: string; taskId: string; refs: CandidateRef[]; scenario: Scenario;
  verdict: 'passed' | 'failed'; findings: Finding[]; error?: string; previewExpired?: boolean; detailsExpired?: boolean };
export type IntegrationSpec = { taskId: string; candidates: VerifiedCandidate[]; scenario: Scenario };

export const candidateRefs = (candidates: VerifiedCandidate[]): CandidateRef[] => candidates.map((candidate) => ({ repo: candidate.enrollment.path, commit: candidate.commit }));
const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= max;
export function validScenario(input: unknown, repos: string[]): input is Scenario {
  if (!input || typeof input !== 'object') return false;
  const scenario = input as Scenario;
  return repos.includes(scenario.entry) && text(scenario.instructions, 2500) && Array.isArray(scenario.checks) &&
    scenario.checks.length > 0 && scenario.checks.length <= 10 && scenario.checks.every((check) => check && repos.includes(check.repo) &&
      text(check.path, 500) && /^\/(?!\/)[^\s\\#]*$/.test(check.path) && ('kind' in check ? check.kind === 'command' && check.path === '/' && !('contains' in check) : text(check.contains, 1000)) && text(check.requirement, 1000));
}
export function matchesTuple(review: ReviewReceipt, refs: CandidateRef[]): boolean {
  const tuple = new Map(review.refs.map(({ repo, commit }) => [repo, commit]));
  return refs.length >= 2 && tuple.size === refs.length && tuple.size === review.refs.length &&
    new Set(refs.map(({ repo }) => repo)).size === refs.length && refs.every(({ repo, commit }) => oid.test(commit) && tuple.get(repo) === commit);
}
export function verifyReviewTuple(review: ReviewReceipt, refs: CandidateRef[]): boolean {
  return review.verdict === 'passed' && !review.error && matchesTuple(review, refs) && validScenario(review.scenario, refs.map(({ repo }) => repo)) &&
    review.findings.length === review.scenario.checks.length && review.findings.every((finding, i) => {
      const check = review.scenario.checks[i];
      const { repo, path, requirement } = check;
      return finding.passed === true && finding.repo === repo && finding.path === path && finding.requirement === requirement &&
        (!('kind' in check) || finding.observed === 'Review command exited with code 0');
    });
}

export async function startIntegrationReview(input: IntegrationSpec, hooks?: { id: string;
  onReady?: (launch: Awaited<ReturnType<typeof launchReview>>) => Promise<(() => Promise<void>) | undefined> }): Promise<ReviewReceipt> {
  const refs = candidateRefs(input.candidates);
  const receipt = { id: hooks?.id ?? randomUUID(), taskId: input.taskId, refs, scenario: input.scenario };
  if (!matchesTuple({ ...receipt, verdict: 'failed', findings: [] }, refs) || !validScenario(input.scenario, refs.map(({ repo }) => repo))) {
    return { ...receipt, verdict: 'failed', findings: [], error: 'The review requires a documented scenario and distinct pinned service candidates.' };
  }
  try {
    const launch = await launchReview(input.candidates, input.scenario, true);
    let detach: (() => Promise<void>) | undefined;
    try {
      detach = await hooks?.onReady?.(launch);
      const findings = await launch.findings;
      return { ...receipt, findings, verdict: findings.length && findings.every(({ passed }) => passed) ? 'passed' : 'failed' };
    } finally { await Promise.all([detach?.(), launch.stop()]); }
  } catch (error) {
    return { ...receipt, verdict: 'failed', findings: [], error: error instanceof Error && /^(?:No approved review service|Review service |A peer for |Service readiness failed:|Isolated services |The isolated service runner )/.test(error.message)
      ? error.message : 'The isolated integration environment could not be prepared.' };
  }
}
