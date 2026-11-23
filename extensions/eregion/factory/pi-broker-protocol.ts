import type { HostedWorkerBudget } from "./hosted-worker.js";
import type {
	AssistantMessageEvent,
	Context,
	ThinkingLevel,
} from "@mariozechner/pi-ai";

export const PI_BROKER_PROTOCOL = 1;
export type PiStreamEvent = AssistantMessageEvent;
export interface PiTurnBinding {
	installationId: string;
	taskId: string;
	jobId: string;
	attempt: number;
	agentId: string;
	phaseId: string;
	provider: string;
	model: string;
	policyRevision: number;
	profileRevision?: number;
	budgetRevision?: number;
	expiresAt: number;
	nonce: string;
}
export type PhaseTurnLimits = HostedWorkerBudget;

export interface PiTurnOptions {
	signal?: AbortSignal;
	reasoning?: ThinkingLevel;
	maxOutputTokens?: number;
	/** Broker-to-provider backend only; never accepted from a worker. */
	remainingReportedCost?: number;
}
export interface PiTurnClient {
	open(
		binding: PiTurnBinding,
		context: Context,
		options?: PiTurnOptions,
	): AsyncIterable<PiStreamEvent>;
	revoke(binding: PiTurnBinding): Promise<void>;
}
export interface FactoryPiModel {
	provider: string;
	id: string;
	available: boolean;
	reportsCost?: true;
	hostedEligible?: false;
	reason?: "not-authenticated" | "unsupported";
}
export interface PiProviderBackend {
	listFactoryPiModels(): Promise<ReadonlyArray<FactoryPiModel>>;
	stream(
		binding: PiTurnBinding,
		context: Context,
		options?: PiTurnOptions,
	): AsyncIterable<PiStreamEvent>;
}

export function parsePiModel(value: string | undefined): {
	provider: string;
	model: string;
} {
	const slash = value?.indexOf("/") ?? -1;
	const provider = value?.slice(0, slash) ?? "";
	const model = value?.slice(slash + 1) ?? "";
	if (
		slash <= 0 ||
		!/^[-a-zA-Z0-9_.]{1,80}$/.test(provider) ||
		!/^[-a-zA-Z0-9_.:/+@]{1,400}$/.test(model)
	)
		throw new Error("Select a pinned Pi provider/model");
	return { provider, model };
}

export const piBlockers = {
	"budget-required": "Set a bounded hosted worker budget for this model",
	"budget-exhausted":
		"The pinned hosted phase budget does not cover another turn",
	"model-unavailable": "Select an available Pi model for a new attempt",
	"not-authenticated":
		"Sign in again using Pi under the factory broker identity",
	unsupported:
		"This model or request capability is not supported by the pinned Pi broker",
	"provider-rejected":
		"Check provider login, model entitlement and quota for the selected model",
	"broker-unavailable": "Check the owner-enrolled Pi broker service",
	"invalid-request": "The Pi turn is invalid or exceeds the broker limits",
	"capability-denied":
		"The Pi phase capability is missing, expired or already used",
	"broker-busy": "Retry with a new attempt after active Pi turns settle",
} as const;
export type PiBlocker = keyof typeof piBlockers;
export class PiBrokerError extends Error {
	constructor(readonly code: PiBlocker) {
		super(`${code}: ${piBlockers[code]}`);
	}
}
