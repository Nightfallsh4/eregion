import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	FactoryAgentCatalog,
	resolveFactoryPhase,
} from "../extensions/eregion/factory/agent-catalog.js";
import { packagePath } from "../extensions/eregion/package-paths.js";
import { ProjectRegistry } from "../extensions/eregion/factory/projects.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";
import type { ProjectCharter } from "../extensions/eregion/factory/contracts.js";

const owner = { role: "operator", id: "owner" } as const;
const mate = { role: "first-mate", id: "first-mate" } as const;
const pm = { role: "project-manager", id: "project-manager:atlas" } as const;
const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const dispose of cleanup.splice(0)) dispose();
});
export function agentFixture(compatible = true) {
	const root = mkdtempSync(join(tmpdir(), "factory-agents-"));
	const store = FactoryStore.open(join(root, "state"));
	cleanup.push(() => {
		store.close();
		rmSync(root, { recursive: true, force: true });
	});
	const charter = (id: string): ProjectCharter => ({
		id,
		version: 1,
		productContext: "app",
		goals: ["ship"],
		repos: [{ id: "web" }],
		workflows: ["b", "pbt-simple", "dpbr"],
		actions: ["create-branch"],
	});
	const registry = new ProjectRegistry([charter("atlas"), charter("other")], {
		version: 1,
		standingPreferences: ["offline"],
		priorities: {},
	});
	const create = () =>
		new FactoryAgentCatalog({
			store,
			registry,
			operatorId: "owner",
			profileProtocol: compatible ? 1 : 0,
			workerModel: () => "provider/worker",
			managementModels: {
				firstMate: "mate",
				projectManager: "manager",
				improvement: "improve",
			},
		});
	return { store, registry, catalog: create(), create };
}

test("catalog_matches_worker_and_manager_effective_resources", () => {
	const { catalog } = agentFixture();
	const manager = catalog.resolveAgentProfile({
		agentId: "project-manager",
		scope: "atlas",
	});
	expect(manager.model).toBe("manager");
	expect(manager.systemPrompt).toContain("Project Manager");
	const row = catalog
		.getAgentCatalog(owner, "atlas")
		.find((row) => row.agentId === "builder");
	const pinned = catalog.pinWorkflow("atlas", "b");
	const phase = resolveFactoryPhase(
		pinned,
		packagePath("agents", "builder.md"),
		["read", "bash", "grep", "edit", "write", "find", "ls", "network"],
	);
	expect(phase?.systemPrompt).toBe(row?.systemPrompt);
	expect(phase?.tools).toEqual(row?.tools);
	expect(phase?.model).toBe("provider/worker");
	expect(() =>
		resolveFactoryPhase(pinned, "/work/.pi/agents/builder.md", ["read"]),
	).toThrow("Invalid factory phase profile");
});

test("staged_prompt_only_affects_new_runs", () => {
	const { catalog, create, store } = agentFixture();
	const before = catalog.pinWorkflow("atlas", "b");
	const key = {
		projectId: "atlas",
		repoId: "web",
		taskId: "task",
		jobId: "job",
	};
	store.submitJob(
		key,
		"old",
		{
			request: "existing",
			qualityProfile: {
				required: ["unit"],
				commands: { unit: "true" },
				timeoutMs: 1000,
			},
			agentProfiles: before,
		},
		"binding",
		1,
	);
	catalog.editProfile(pm, {
		agentId: "builder",
		scope: "atlas",
		expectedRevision: 1,
		patch: { systemPrompt: "Custom bounded guidance", skills: ["pbt"] },
	});
	const saved = store.getJob(key)?.options?.agentProfiles;
	expect(saved).toEqual(before);
	expect(
		create().pinWorkflow("atlas", "b")?.profiles.builder?.systemPrompt,
	).toBe("Custom bounded guidance");
	expect(saved?.profiles.builder?.revision).not.toBe(
		create().pinWorkflow("atlas", "b")?.profiles.builder?.revision,
	);
	expect(before?.profiles.builder?.systemPrompt).toBe(
		catalog.resolveAgentProfile({
			agentId: "builder",
			scope: "atlas",
			revision: 1,
		}).systemPrompt,
	);
});

test("subordinate_edit_cannot_target_self_peer_or_other_project", () => {
	const { catalog } = agentFixture();
	for (const [actor, agentId, scope] of [
		[pm, "project-manager", "atlas"],
		[pm, "builder", "other"],
		[mate, "first-mate", "portfolio"],
		[mate, "builder", "atlas"],
	] as const) {
		expect(() =>
			catalog.editProfile(actor, {
				agentId,
				scope,
				expectedRevision: 1,
				patch: { systemPrompt: "no" },
			}),
		).toThrow(/scope|subordinate/i);
	}
	expect(
		catalog.editProfile(mate, {
			agentId: "project-manager",
			scope: "atlas",
			expectedRevision: 1,
			patch: { systemPrompt: "Do the scoped job" },
		}).systemPrompt,
	).toContain("Do the scoped job");
});

test("unsupported_tool_is_never_exposed", () => {
	const { catalog } = agentFixture();
	const legacy = agentFixture(false).catalog;
	expect(catalog.canGrant("builder", "atlas", "web_search")).toBe(false);
	expect(catalog.canGrant("builder", "atlas", "*")).toBe(false);
	expect(
		legacy.resolveAgentProfile({ agentId: "builder", scope: "atlas" }).editable,
	).toBe(false);
	expect(legacy.pinWorkflow("atlas", "b")).toBeUndefined();
	expect(legacy.canGrant("builder", "atlas", "grep")).toBe(false);
});

test("current_policy_fences_old_pins_after_an_in_flight_revocation", () => {
	const { catalog } = agentFixture();
	const before = catalog.pinWorkflow("atlas", "b");
	catalog.applyPermission("builder", "atlas", "grep", 1, true);
	const withGrant = catalog.pinWorkflow("atlas", "b");
	expect(withGrant?.profiles.builder?.tools).toContain("grep");
	catalog.applyPermission("builder", "atlas", "grep", 2, false);
	expect(catalog.isCurrentAuthority("atlas", before)).toBe(true);
	expect(catalog.isCurrentAuthority("atlas", withGrant)).toBe(false);
	expect(
		catalog.pinWorkflow("atlas", "b")?.profiles.builder?.tools,
	).not.toContain("grep");
});
