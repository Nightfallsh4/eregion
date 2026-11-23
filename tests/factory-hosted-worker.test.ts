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

function hostedCatalog(hostedExecution = false, reportsCost?: true) {
	const { store, registry } = agentFixture();
	const inventory = {
		allowed: ["fixture/coding-model"],
		models: [
			{ provider: "fixture", id: "coding-model", available: true, reportsCost },
		],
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
			hostedExecution,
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

test("explicit revocation fences queued hosted pins but leaves offline pins eligible", async () => {
	const { catalog, store } = hostedCatalog(true);
	const commands = createCommandDispatcher({
		store,
		catalog,
		operatorId: "owner",
	});
	const offline = catalog.pinWorkflow("atlas", "b");
	const select = {
		scope: "atlas",
		agentId: "builder",
		expectedRevision: 1,
		submissionId: "select-first",
		profile: {
			transport: "pi-broker" as const,
			model: "fixture/coding-model",
			budget,
			budgetRevision: 1,
		},
	};
	await catalog.setHostedWorkerProfile(operator, select);
	const hosted = catalog.pinWorkflow("atlas", "b");
	const key = {
		projectId: "atlas",
		repoId: "web",
		jobId: "hosted",
		taskId: "task",
	};
	store.submitJob(
		key,
		"Hosted",
		{
			workflow: "b",
			agentProfiles: hosted,
			request: "Update docs",
			qualityProfile: {
				required: ["unit"],
				commands: { unit: "true" },
				timeoutMs: 1000,
			},
		},
		"fixture",
		Date.now(),
	);
	expect(catalog.isCurrentAuthority("atlas", hosted)).toBe(true);
	const revoke = {
		action: "hosted-worker.revoke",
		scope: "atlas",
		agentId: "builder",
		expectedRevision: 2,
		nonce: "revoke-first",
	};
	expect(await commands.dispatchCommand(manager, revoke)).toMatchObject({
		status: "blocked",
	});
	expect(await commands.dispatchCommand(operator, revoke)).toMatchObject({
		status: "applied",
		revision: 3,
	});
	expect(store.getJob(key)?.state).toBe("cancelled");
	expect(catalog.isCurrentAuthority("atlas", offline)).toBe(true);
	expect(catalog.isCurrentAuthority("atlas", hosted)).toBe(false);
	expect(
		catalog.pinWorkflow("atlas", "b")?.profiles.builder?.hosted,
	).toBeUndefined();
	await catalog.setHostedWorkerProfile(operator, {
		...select,
		expectedRevision: 3,
		submissionId: "select-second",
		profile: { ...select.profile, budgetRevision: 2 },
	});
	expect(
		catalog.isCurrentAuthority("atlas", catalog.pinWorkflow("atlas", "b")),
	).toBe(true);
	expect(catalog.isCurrentAuthority("atlas", hosted)).toBe(false);
	expect(await commands.dispatchCommand(operator, revoke)).toMatchObject({
		status: "applied",
		revision: 3,
	});
});

test("a hosted Tester is pinned only in test workflows, without changing the offline Builder", async () => {
	const { catalog } = hostedCatalog(true);
	const initial = catalog.pinWorkflow("atlas", "pbt-simple");
	const select = {
		scope: "atlas",
		agentId: "builder",
		expectedRevision: 1,
		submissionId: "hosted-b-only",
		profile: {
			transport: "pi-broker" as const,
			model: "fixture/coding-model",
			budget,
			budgetRevision: 1,
		},
	};
	await catalog.setHostedWorkerProfile(operator, {
		...select,
		agentId: "tester",
	});
	const planning = catalog.pinWorkflow("atlas", "pbt-simple");
	expect(planning?.profiles.builder?.hosted).toBeUndefined();
	expect(planning?.profiles.builder?.model).toBe(
		initial?.profiles.builder?.model,
	);
	expect(catalog.isCurrentAuthority("atlas", planning)).toBe(true);
	expect(planning?.profiles.tester?.hosted?.model).toBe("fixture/coding-model");
	expect(catalog.pinWorkflow("atlas", "b")?.profiles.tester).toBeUndefined();
	expect(catalog.pinWorkflow("atlas", "dpbr")?.profiles.tester).toBeUndefined();
});

test("priced Pi inventory requires a reported-cost ceiling at selection", async () => {
	const { catalog } = hostedCatalog(true, true);
	await expect(
		catalog.setHostedWorkerProfile(operator, {
			scope: "atlas",
			agentId: "builder",
			expectedRevision: 1,
			submissionId: "priced",
			profile: {
				transport: "pi-broker",
				model: "fixture/coding-model",
				budget,
				budgetRevision: 1,
			},
		}),
	).rejects.toThrow(/budget-required/);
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
