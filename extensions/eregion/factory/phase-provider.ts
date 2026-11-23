import {
	createAssistantMessageEventStream,
	type AssistantMessage,
} from "@mariozechner/pi-ai";
import type { ProviderConfig } from "@mariozechner/pi-coding-agent";
import type { PhaseBridgeClient } from "./phase-model-bridge.js";
import { PiBrokerError, type PiTurnBinding } from "./pi-broker-protocol.js";
import { piRecord, validatePiBinding } from "./pi-broker-validation.js";

export const PHASE_BRIDGE_SOCKET = "/factory-bridge/model.sock";
const phaseRoles = [
	"builder",
	"planner-simple",
	"planner-interactive",
	"tester",
	"reviewer",
	"designer",
	"get-docs",
];
const phaseTools = ["read", "write", "edit", "bash", "grep", "find", "ls"];
export function validateHostedPhaseEnvelope(value: unknown, hosted = true) {
	const row = piRecord(value);
	const binding = hosted ? validatePiBinding(row.binding) : undefined;
	const role = row.role ?? binding?.agentId;
	const resources = piRecord(row.resources);
	const review = row.review === undefined ? undefined : piRecord(row.review);
	if (
		Object.keys(row).some(
			(key) =>
				![
					"hosted",
					"role",
					"review",
					"bridgeSocket",
					"docsDirectory",
					"binding",
					"agentPath",
					"sessionPath",
					"task",
					"resources",
					"tools",
					"model",
				].includes(key),
		) ||
		row.hosted !== hosted ||
		(hosted
			? row.bridgeSocket !== PHASE_BRIDGE_SOCKET
			: row.bridgeSocket !== undefined || row.binding !== undefined) ||
		(binding &&
			(!binding.budgetRevision ||
				!binding.profileRevision ||
				role !== binding.agentId)) ||
		typeof role !== "string" ||
		!phaseRoles.includes(role) ||
		(role === "reviewer"
			? !review ||
				Object.keys(review).length !== 2 ||
				typeof review.branch !== "string" ||
				!/^factory\/[a-zA-Z0-9_-]+$/.test(review.branch) ||
				typeof review.base !== "string" ||
				!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(review.base)
			: review !== undefined) ||
		(role === "get-docs"
			? typeof row.docsDirectory !== "string" ||
				!/^docs\/[a-z0-9-]{1,120}$/.test(row.docsDirectory)
			: row.docsDirectory !== undefined) ||
		row.agentPath !== `/opt/eregion/agents/${role}.md` ||
		(binding
			? row.model !== `${binding.provider}/${binding.model}`
			: row.model !== undefined &&
				(typeof row.model !== "string" ||
					!/^[^\s/]+\/[^\s]+$/.test(row.model))) ||
		typeof row.sessionPath !== "string" ||
		typeof row.task !== "string" ||
		!row.task.trim() ||
		row.task.includes("\0") ||
		Buffer.byteLength(row.task) > 128 * 1024 ||
		!Array.isArray(row.tools) ||
		row.tools.some((tool) => !phaseTools.includes(tool)) ||
		new Set(row.tools).size !== row.tools.length ||
		Object.keys(resources).some(
			(key) => !["protocol", "systemPrompt", "skills"].includes(key),
		) ||
		resources.protocol !== 1 ||
		typeof resources.systemPrompt !== "string" ||
		!resources.systemPrompt.trim() ||
		Buffer.byteLength(resources.systemPrompt) > 24 * 1024 ||
		!Array.isArray(resources.skills) ||
		resources.skills.length > 2 ||
		resources.skills.some((item) => {
			const skill = piRecord(item);
			return (
				Object.keys(skill).some((key) => !["id", "digest"].includes(key)) ||
				!["pbt", "using-eregion"].includes(String(skill.id)) ||
				typeof skill.digest !== "string" ||
				!/^[a-f0-9]{64}$/.test(skill.digest)
			);
		})
	)
		throw new PiBrokerError("invalid-request");
	return {
		...row,
		role,
		binding,
		review,
		bridgeSocket: hosted ? PHASE_BRIDGE_SOCKET : undefined,
	};
}

/** Installs one model in the isolated phase's in-memory registry. */
export function createFactoryPhaseProvider(
	connection: PhaseBridgeClient,
	binding: PiTurnBinding,
): ProviderConfig {
	const { provider, model: id } = binding;
	return {
		api: "eregion-factory-phase",
		baseUrl: "http://factory-phase.invalid",
		// Pi requires a nonempty registry marker. No provider key is configured
		// or sent by this adapter; the bridge endpoint is the phase's authority.
		apiKey: "local-phase-bridge",
		models: [
			{
				id,
				name: id,
				input: ["text"],
				reasoning: true,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128_000,
				maxTokens: 8192,
			},
		],
		streamSimple(model, context, options) {
			const stream = createAssistantMessageEventStream();
			void (async () => {
				try {
					if (model.provider !== provider || model.id !== id)
						throw new PiBrokerError("capability-denied");
					const native = {
						messages: context.messages,
						systemPrompt: context.systemPrompt,
						tools: context.tools?.map(({ name, description, parameters }) => ({
							name,
							description,
							parameters,
						})),
					};
					for await (const event of connection.open(native, {
						signal: options?.signal,
						reasoning: options?.reasoning,
					})) {
						if (event.type === "error")
							throw new PiBrokerError("provider-rejected");
						const message =
							event.type === "done" ? event.message : event.partial;
						if (message.model !== id || message.provider !== provider)
							throw new PiBrokerError("capability-denied");
						stream.push(event);
						if (event.type === "done") return;
					}
					throw new PiBrokerError("broker-unavailable");
				} catch (error) {
					const reason = options?.signal?.aborted ? "aborted" : "error";
					const message: AssistantMessage = {
						role: "assistant",
						api: model.api,
						provider,
						model: id,
						content: [],
						timestamp: Date.now(),
						stopReason: reason,
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: {
								input: 0,
								output: 0,
								cacheRead: 0,
								cacheWrite: 0,
								total: 0,
							},
						},
						errorMessage: (error instanceof PiBrokerError
							? error
							: new PiBrokerError("broker-unavailable")
						).message,
					};
					stream.push({ type: "error", reason, error: message });
				} finally {
					stream.end();
				}
			})();
			return stream;
		},
	};
}
