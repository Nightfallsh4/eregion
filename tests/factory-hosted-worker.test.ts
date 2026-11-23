import { expect, test } from "bun:test";
import { FactoryAgentCatalog } from "../extensions/eregion/factory/agent-catalog.js";
import { createCommandDispatcher } from "../extensions/eregion/factory/commands.js";
import { parseHostedWorkerProfile } from "../extensions/eregion/factory/hosted-worker.js";
import { agentFixture } from "./factory-agent-settings.test.js";

const operator = { role: "operator", id: "owner" } as const;
const manager = {
	role: "project-manager",
	id: "project-manager:atlas",
} as const;
const budget = {
	maxTurns: 4,
	maxPhaseMs: 60_000,
	maxInputTokens: 8_192,
	maxOutputTokens: 2_048,
	maxConcurrentTurns: 1,
};

function hostedCatalog() {
	const { store, registry } = agentFixture();
	const inventory = {
		allowed: ["fixture/coding-model"],
		models: [{ provider: "fixture", id: "coding-model", available: true }],
	};
	return {
		store,
		catalog: new FactoryAgentCatalog({
			store,
			registry,
			operatorId: "owner",
			profileProtocol: 1,
			workerModel: () => "image/default",
			piInventory: async () => inventory,
		}),
	};
}

test("hosted worker profile requires bounded positive limits and rejects credential-shaped input", () => {
	expect(
		parseHostedWorkerProfile({
			transport: "pi-broker",
			model: "fixture/coding-model",
			budget,
			budgetRevision: 1,
		}),
	).toEqual({
		transport: "pi-broker",
		model: "fixture/coding-model",
		budget,
		budgetRevision: 1,
	});
	expect(
		parseHostedWorkerProfile({
			transport: "pi-broker",
			model: "fixture/coding-model",
			budget: { ...budget, maxReportedCost: 0.5 },
			budgetRevision: 1,
		}).budget.maxReportedCost,
	).toBe(0.5);
	for (const name of Object.keys(budget)) {
		const missing: Record<string, unknown> = { ...budget };
		delete missing[name];
		expect(() =>
			parseHostedWorkerProfile({
				transport: "pi-broker",
				model: "fixture/coding-model",
				budget: missing,
				budgetRevision: 1,
			}),
		).toThrow();
	}
	for (const invalid of [
		{
			transport: "pi-broker",
			model: "fixture/coding-model",
			budget,
			budgetRevision: 0,
		},
		{
			transport: "pi-broker",
			model: "fixture/coding-model",
			budget: { ...budget, maxTurns: 0 },
			budgetRevision: 1,
		},
		{
			transport: "pi-broker",
			model: "fixture/coding-model",
			budget: { ...budget, maxPhaseMs: Number.MAX_SAFE_INTEGER },
			budgetRevision: 1,
		},
		{
			transport: "pi-broker",
			model: "fixture/coding-model",
			budget: { ...budget, maxReportedCost: -1 },
			budgetRevision: 1,
		},
		{
			transport: "pi-broker",
			model: "fixture/coding-model",
			budget: { ...budget, credential: "secret" },
			budgetRevision: 1,
		},
		{
			transport: "pi-broker",
			model: "fixture/coding model",
			budget,
			budgetRevision: 1,
		},
		{
			transport: "pi-broker",
			model: "fixture/coding-model",
			budget,
			budgetRevision: 1,
			apiKey: "secret",
		},
	] satisfies unknown[]) {
		expect(() => parseHostedWorkerProfile(invalid)).toThrow();
	}
});

test("only the operator may pin an allowlisted hosted worker profile and later revisions do not mutate workflow pins", async () => {
	const { catalog } = hostedCatalog();
	const before = catalog.pinWorkflow("atlas", "b");
	expect((await catalog.piReadiness(operator, "atlas")).agents.builder).toBe(
		"offline-image-model",
	);
	await expect(
		catalog.setHostedWorkerProfile(manager, {
			agentId: "builder",
			scope: "atlas",
			expectedRevision: 1,
			submissionId: "hosted-worker-profile",
			profile: {
				transport: "pi-broker",
				model: "fixture/coding-model",
				budget,
				budgetRevision: 1,
			},
		}),
	).rejects.toThrow(/operator/i);
	await expect(
		catalog.setHostedWorkerProfile(operator, {
			agentId: "builder",
			scope: "atlas",
			expectedRevision: 1,
			submissionId: "unknown-hosted-worker",
			profile: {
				transport: "pi-broker",
				model: "fixture/not-allowed",
				budget,
				budgetRevision: 1,
			},
		}),
	).rejects.toThrow(/model-unavailable/);
	const updated = await catalog.setHostedWorkerProfile(operator, {
		agentId: "builder",
		scope: "atlas",
		expectedRevision: 1,
		submissionId: "hosted-worker-profile",
		profile: {
			transport: "pi-broker",
			model: "fixture/coding-model",
			budget,
			budgetRevision: 1,
		},
	});
	expect(updated.hosted).toEqual({
		transport: "pi-broker",
		model: "fixture/coding-model",
		budget,
		budgetRevision: 1,
	});
	expect(before?.profiles.builder?.hosted).toBeUndefined();
	const pinned = catalog.pinWorkflow("atlas", "b");
	expect(pinned?.profiles.builder?.hosted?.budget.maxTurns).toBe(4);
	// Until the isolated phase launcher exists, the legacy worker must not run this pin.
	expect(catalog.isCurrentAuthority("atlas", pinned)).toBe(false);
	expect(
		(await catalog.piReadiness(operator, "atlas")).agents.builder,
	).not.toBe("ready");
	await expect(
		catalog.setHostedWorkerProfile(operator, {
			agentId: "builder",
			scope: "atlas",
			expectedRevision: 2,
			submissionId: "invalid-budget-revision",
			profile: {
				transport: "pi-broker",
				model: "fixture/coding-model",
				budget: { ...budget, maxTurns: 5 },
				budgetRevision: 1,
			},
		}),
	).rejects.toThrow(/budget revision/i);
	await catalog.setHostedWorkerProfile(operator, {
		agentId: "builder",
		scope: "atlas",
		expectedRevision: 2,
		submissionId: "revised-hosted-worker-profile",
		profile: {
			transport: "pi-broker",
			model: "fixture/coding-model",
			budget: { ...budget, maxTurns: 5, maxReportedCost: 2 },
			budgetRevision: 2,
		},
	});
	expect(pinned?.profiles.builder?.hosted?.budget.maxTurns).toBe(4);
	expect(
		catalog.pinWorkflow("atlas", "b")?.profiles.builder?.hosted?.budget
			.maxTurns,
	).toBe(5);
});

test("operator command path accepts only a complete hosted worker profile", async () => {
	const { catalog, store } = hostedCatalog();
	const commands = createCommandDispatcher({
		store,
		catalog,
		operatorId: "owner",
	});
	const request = {
		action: "hosted-worker.select",
		scope: "atlas",
		agentId: "builder",
		expectedRevision: 1,
		nonce: "hosted-command",
		profile: {
			transport: "pi-broker",
			model: "fixture/coding-model",
			budget,
			budgetRevision: 1,
		},
	};
	expect(await commands.dispatchCommand(manager, request)).toMatchObject({
		status: "blocked",
	});
	expect(await commands.dispatchCommand(operator, request)).toEqual({
		status: "applied",
		revision: 2,
	});
});
