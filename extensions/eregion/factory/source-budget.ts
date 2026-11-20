import type { IntakeOutcome } from "./contracts.js";

export const SOURCE_RATE_CAP = 20;
export const PROJECT_BACKLOG_CAP = 50;
export const SOURCE_RATE_WINDOW_MS = 60_000;
export const SOURCE_RECEIPT_RETENTION_MS = 7 * 86_400_000;

export const sourceReasons = {
	ignored: "Delivery does not match the source rules",
	paused: "Source is paused by the operator",
	"rate-limited": "Source has reached its per-minute intake limit",
	"backlog-full": "Project has reached its open external task limit",
} as const;

export type SourceDiscard = keyof typeof sourceReasons;

export function checkSourceBudget(limits: {
	paused: boolean;
	recent: number;
	rate: number;
	open: number;
	backlog: number;
}): Extract<IntakeOutcome, { reason: string }> | undefined {
	const outcome = limits.paused
		? "paused"
		: limits.open >= limits.backlog
			? "backlog-full"
			: limits.recent >= limits.rate
				? "rate-limited"
				: undefined;
	return outcome ? { outcome, reason: sourceReasons[outcome] } : undefined;
}
