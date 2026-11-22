import { expect, test } from "bun:test";
import {
	createAssistantMessageEventStream,
	type AssistantMessage,
} from "@mariozechner/pi-ai";
import { AuthStorage, ModelRegistry } from "@mariozechner/pi-coding-agent";
import { createPiManagementProvider } from "../extensions/eregion/factory/model-provider.js";
import { createPiProviderBackend } from "../extensions/eregion/factory/pi-provider-broker.js";
import { parsePiModel } from "../extensions/eregion/factory/pi-broker-protocol.js";
import type { PinnedAgentProfile } from "../extensions/eregion/factory/agent-catalog.js";

test("Pi model enrollment requires a provider delimiter and never echoes the rejected value", () => {
	expect(() => parsePiModel("credential-looking-unscoped-value")).toThrow(
		"Select a pinned Pi provider/model",
	);
});

const secret = "fixture-never-in-projections";
const profile: PinnedAgentProfile = {
	agentId: "first-mate",
	revision: 1,
	policyVersion: 1,
	digest: "fixture",
	model: "fixture-one/group/model",
	systemPrompt: "JSON only",
	skills: [],
	tools: [],
};
function fixture() {
	const authStorage = AuthStorage.inMemory();
	const registry = ModelRegistry.inMemory(authStorage);
	const calls: string[] = [];
	let answer = '{"answer":42}';
	let slow = false;
	const observed = { cancelled: false, refreshes: 0 };
	for (const provider of ["fixture-one", "fixture-two"]) {
		registry.registerProvider(provider, {
			baseUrl: "http://127.0.0.1:1",
			api: provider,
			models: [
				{
					id: "group/model",
					name: "Fixture",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 8192,
					maxTokens: 1024,
				},
			],
			streamSimple(model, _context, options) {
				calls.push(model.provider);
				const stream = createAssistantMessageEventStream();
				const message: AssistantMessage = {
					role: "assistant",
					provider: model.provider,
					model: model.id,
					api: model.api,
					content: [{ type: "text", text: answer }],
					usage: {
						input: 1,
						output: 1,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 2,
						cost: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							total: 0,
						},
					},
					timestamp: Date.now(),
					stopReason: "stop",
				};
				if (slow)
					options?.signal?.addEventListener(
						"abort",
						() => {
							observed.cancelled = true;
							stream.push({
								type: "error",
								reason: "aborted",
								error: { ...message, stopReason: "aborted" },
							});
						},
						{ once: true },
					);
				else stream.push({ type: "done", reason: "stop", message });
				return stream;
			},
			...(provider === "fixture-one" ? { apiKey: secret } : {}),
			...(provider === "fixture-two"
				? {
						oauth: {
							name: "Fixture OAuth",
							async login() {
								throw new Error("interactive only");
							},
							async refreshToken() {
								observed.refreshes++;
								await Bun.sleep(5);
								throw new Error(secret);
							},
							getApiKey: (credentials) => credentials.access,
						},
					}
				: {}),
		});
	}
	authStorage.set("fixture-one", { type: "api_key", key: secret });
	const backend = createPiProviderBackend(registry);
	return {
		authStorage,
		calls,
		observed,
		backend: { ...backend, open: backend.stream, async revoke() {} },
		setAnswer: (value: string) => {
			answer = value;
		},
		slow: () => {
			slow = true;
		},
		clean: () => {
			registry.unregisterProvider("fixture-two");
			registry.unregisterProvider("fixture-one");
		},
	};
}

test("inventory projects redacted built-in and custom Pi model metadata without a completion", async () => {
	const f = fixture();
	try {
		const rows = await f.backend.listFactoryPiModels();
		expect(rows.filter((row) => row.provider.startsWith("fixture-"))).toEqual([
			{ provider: "fixture-one", id: "group/model", available: true },
			{
				provider: "fixture-two",
				id: "group/model",
				available: false,
				reason: "not-authenticated",
			},
		]);
		expect(JSON.stringify(rows)).not.toContain(secret);
		expect(f.calls).toEqual([]);
	} finally {
		f.clean();
	}
});

test("failed concurrent Pi OAuth refresh is redacted and never falls back to another provider", async () => {
	const f = fixture();
	try {
		f.authStorage.set("fixture-two", {
			type: "oauth",
			access: secret,
			refresh: secret,
			expires: 1,
		});
		const provider = createPiManagementProvider(f.backend);
		const oauth = { ...profile, model: "fixture-two/group/model" };
		const results = await Promise.allSettled(
			[1, 2].map(() =>
				provider.complete("first-mate", {}, (v) => v, undefined, oauth),
			),
		);
		for (const result of results) {
			expect(result.status).toBe("rejected");
			if (result.status === "rejected") {
				expect(String(result.reason)).toContain("not-authenticated");
				expect(String(result.reason)).not.toContain(secret);
			}
		}
		expect(f.observed.refreshes).toBe(1);
		expect(f.calls).toEqual([]);
	} finally {
		f.clean();
	}
});

test("management uses exactly the pinned Pi model and validates its JSON response", async () => {
	const f = fixture();
	try {
		const provider = createPiManagementProvider(f.backend);
		await expect(
			provider.complete(
				"first-mate",
				{},
				(v) => (v as { answer: number }).answer,
				undefined,
				profile,
			),
		).resolves.toBe(42);
		await expect(
			provider.complete(
				"first-mate",
				{},
				() => {
					throw new Error("invalid schema");
				},
				undefined,
				profile,
			),
		).rejects.toThrow("invalid schema");
		f.setAnswer("not JSON");
		await expect(
			provider.complete("first-mate", {}, (v) => v, undefined, profile),
		).rejects.toThrow(/JSON/);
		await expect(
			provider.complete("first-mate", {}, (v) => v, undefined, {
				...profile,
				model: "fixture-one/absent",
			}),
		).rejects.toThrow("model-unavailable");
		expect(f.calls).toEqual(["fixture-one", "fixture-one", "fixture-one"]);
	} finally {
		f.clean();
	}
});

test("management timeout reaches the Pi stream as cancellation", async () => {
	const f = fixture();
	try {
		f.slow();
		await expect(
			createPiManagementProvider(f.backend, { timeoutMs: 20 }).complete(
				"first-mate",
				{},
				(v) => v,
				undefined,
				profile,
			),
		).rejects.toThrow("timeout");
		expect(f.observed.cancelled).toBe(true);
	} finally {
		f.clean();
	}
});
