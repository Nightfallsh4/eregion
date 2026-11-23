import { expect, test } from "bun:test";
import {
	AuthStorage,
	createAgentSession,
	DefaultResourceLoader,
	ModelRegistry,
	SessionManager,
	SettingsManager,
} from "@mariozechner/pi-coding-agent";
import { createFactoryPhaseProvider } from "../extensions/eregion/factory/phase-provider.js";
import type { AssistantMessage, Context } from "@mariozechner/pi-ai";
import { validatePiContext } from "../extensions/eregion/factory/pi-broker-validation.js";
import { runSubagent } from "../extensions/eregion/one-for-all/subagent.js";
import { packagePath } from "../extensions/eregion/package-paths.js";
import type { PinnedWorkflowProfiles } from "../extensions/eregion/factory/agent-catalog.js";

const profile = {
	agentId: "builder" as const,
	revision: 2,
	policyVersion: 1,
	digest: "fixture",
	systemPrompt: "fixture",
	skills: [],
	tools: ["read"],
	model: "fixture/model",
	hosted: {
		transport: "pi-broker" as const,
		model: "fixture/model",
		budgetRevision: 1,
		budget: {
			maxTurns: 1,
			maxPhaseMs: 1000,
			maxInputTokens: 1000,
			maxOutputTokens: 100,
			maxConcurrentTurns: 1,
		},
	},
};
const profiles: PinnedWorkflowProfiles = {
	protocol: 1,
	workflow: "b",
	profiles: { builder: profile },
};
const result = {
	exitCode: 0,
	output: "complete",
	stderr: "",
	usage: {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 0,
		turns: 1,
	},
};

test("Pi uses the bridge for a native tool continuation without provider credentials", async () => {
	const auth = AuthStorage.inMemory();
	const registry = ModelRegistry.inMemory(auth);
	const contexts: Context[] = [];
	const sessionDir = process.cwd();
	const provider = createFactoryPhaseProvider(
		{
			async *open(context) {
				contexts.push(JSON.parse(JSON.stringify(context)));
				const first = contexts.length === 1;
				const message: AssistantMessage = {
					role: "assistant",
					api: "fixture-api",
					provider: "fixture",
					model: "model",
					timestamp: Date.now(),
					stopReason: first ? "toolUse" : "stop",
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
					content: first
						? [
								{
									type: "toolCall",
									id: "fixture-call",
									name: "read",
									arguments: { path: "package.json" },
									thoughtSignature: "fixture-signature",
								},
							]
						: [{ type: "text", text: "completed" }],
				};
				yield { type: "done", reason: first ? "toolUse" : "stop", message };
			},
		},
		{
			installationId: "fixture",
			taskId: "fixture",
			jobId: "fixture",
			attempt: 1,
			agentId: "builder",
			phaseId: "build",
			provider: "fixture",
			model: "model",
			policyRevision: 1,
			profileRevision: 1,
			budgetRevision: 1,
			expiresAt: Date.now() + 10_000,
			nonce: "fixture",
		},
	);
	registry.registerProvider("fixture", provider);
	const model = registry.find("fixture", "model");
	if (!model) throw new Error("Missing fixture model");
	const settingsManager = SettingsManager.inMemory({ packages: [] });
	const loader = new DefaultResourceLoader({
		cwd: sessionDir,
		agentDir: "/nonexistent-factory-fixture",
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noContextFiles: true,
		noThemes: true,
		settingsManager,
	});
	await loader.reload();
	const { session } = await createAgentSession({
		cwd: sessionDir,
		authStorage: auth,
		modelRegistry: registry,
		model,
		settingsManager,
		resourceLoader: loader,
		sessionManager: SessionManager.inMemory(sessionDir),
		tools: ["read"],
	});
	try {
		await session.prompt("Read the fixture", { expandPromptTemplates: false });
		expect(session.state.messages.at(-1)).toMatchObject({ stopReason: "stop" });
		expect(contexts).toHaveLength(2);
		for (const context of contexts) validatePiContext(context);
		expect(contexts[1].messages).toContainEqual(
			expect.objectContaining({
				role: "toolResult",
				toolCallId: "fixture-call",
			}),
		);
		expect(contexts[1].messages).toContainEqual(
			expect.objectContaining({
				role: "assistant",
				content: [
					expect.objectContaining({ thoughtSignature: "fixture-signature" }),
				],
			}),
		);
		expect(auth.get("fixture")).toBeUndefined();
	} finally {
		session.dispose();
		registry.unregisterProvider("fixture");
	}
});

test("pinned hosted factory phases require and delegate to the factory phase executor", async () => {
	const options = {
		cwd: "/tmp",
		agentPath: packagePath("agents", "builder.md"),
		model: "fixture/model",
		task: "fixture",
		tools: ["read"],
		signal: new AbortController().signal,
		agentName: "builder",
		phase: "build",
		activityLogPath: "/tmp/none",
		factoryEntrypoint: "/missing",
		factoryProfiles: profiles,
	};
	await expect(runSubagent(options)).rejects.toThrow(/hosted.*executor/i);
	let observed = "";
	const output = await runSubagent({
		...options,
		factoryPhaseExecutor: {
			async run(input) {
				observed = `${input.profile.agentId}:${input.profile.hosted?.budgetRevision}:${input.task}`;
				return result;
			},
		},
	});
	expect(output).toEqual(result);
	expect(observed).toBe("builder:1:fixture");
});
