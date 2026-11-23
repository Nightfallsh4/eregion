import { parsePiModel } from "./pi-broker-protocol.js";

export interface HostedWorkerBudget {
	maxTurns: number;
	maxPhaseMs: number;
	maxInputTokens: number;
	maxOutputTokens: number;
	maxConcurrentTurns: number;
	maxReportedCost?: number;
}

export interface HostedWorkerProfile {
	transport: "pi-broker";
	model: string;
	budget: HostedWorkerBudget;
	budgetRevision: number;
}

const boundedInteger = (value: unknown, name: string, max: number): number => {
	if (
		typeof value !== "number" ||
		!Number.isSafeInteger(value) ||
		value < 1 ||
		value > max
	)
		throw new Error(`Hosted worker ${name} must be a bounded positive integer`);
	return value;
};

export function parseHostedWorkerProfile(value: unknown): HostedWorkerProfile {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("Hosted worker profile must be an object");
	const profile = value as Record<string, unknown>;
	if (
		Object.keys(profile).some(
			(key) =>
				!["transport", "model", "budget", "budgetRevision"].includes(key),
		) ||
		profile.transport !== "pi-broker" ||
		typeof profile.model !== "string" ||
		!profile.budget ||
		typeof profile.budget !== "object" ||
		Array.isArray(profile.budget)
	)
		throw new Error("Invalid hosted worker profile");
	const { provider, model } = parsePiModel(profile.model);
	const budget = profile.budget as Record<string, unknown>;
	if (
		Object.keys(budget).some(
			(key) =>
				![
					"maxTurns",
					"maxPhaseMs",
					"maxInputTokens",
					"maxOutputTokens",
					"maxConcurrentTurns",
					"maxReportedCost",
				].includes(key),
		)
	)
		throw new Error("Invalid hosted worker budget");
	const result: HostedWorkerBudget = {
		maxTurns: boundedInteger(budget.maxTurns, "maxTurns", 100),
		maxPhaseMs: boundedInteger(
			budget.maxPhaseMs,
			"maxPhaseMs",
			24 * 60 * 60_000,
		),
		maxInputTokens: boundedInteger(
			budget.maxInputTokens,
			"maxInputTokens",
			10_000_000,
		),
		maxOutputTokens: boundedInteger(
			budget.maxOutputTokens,
			"maxOutputTokens",
			2_000_000,
		),
		maxConcurrentTurns: boundedInteger(
			budget.maxConcurrentTurns,
			"maxConcurrentTurns",
			32,
		),
	};
	if (budget.maxReportedCost !== undefined) {
		if (
			typeof budget.maxReportedCost !== "number" ||
			!Number.isFinite(budget.maxReportedCost) ||
			budget.maxReportedCost <= 0 ||
			budget.maxReportedCost > 1_000_000_000
		)
			throw new Error(
				"Hosted worker maxReportedCost must be positive and bounded",
			);
		result.maxReportedCost = budget.maxReportedCost;
	}
	return {
		transport: "pi-broker",
		model: `${provider}/${model}`,
		budget: result,
		budgetRevision: boundedInteger(
			profile.budgetRevision,
			"budgetRevision",
			1_000_000_000,
		),
	};
}
