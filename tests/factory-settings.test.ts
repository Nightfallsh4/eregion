import { afterEach, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	parseFactoryConfig,
	runFactoryCli,
} from "../extensions/eregion/factory/cli.js";
import { FactorySettingsService } from "../extensions/eregion/factory/settings-service.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";
import { ProjectEnrollmentService } from "../extensions/eregion/factory/project-enrollment.js";

const paths: string[] = [];
const stores: FactoryStore[] = [];
const operator = { id: "owner", role: "operator" } as const;
const secret = "SECRET_SENTINEL_NOT_FOR_DISPLAY";
afterEach(() => {
	for (const store of stores.splice(0)) store.close();
	for (const path of paths.splice(0))
		rmSync(path, { recursive: true, force: true });
});

export { fixture as settingsFixture };
function fixture() {
	const root = mkdtempSync(join(tmpdir(), "factory-settings-"));
	paths.push(root);
	const clonePath = join(root, "clone"),
		workspaceRoot = join(root, "work");
	mkdirSync(clonePath, { mode: 0o700 });
	mkdirSync(workspaceRoot, { mode: 0o700 });
	const path = join(root, "legacy.json");
	const input = {
		stateDir: join(root, "state"),
		operatorId: "owner",
		sandbox: { runner: "/usr/bin/podman", image: `sha256:${"a".repeat(64)}` },
		dashboard: { secret },
		model: "provider/worker",
		management: {
			endpoint: "http://127.0.0.1:5252/chat",
			models: { firstMate: "mate", projectManager: "pm" },
		},
		repos: [
			{
				projectId: "main",
				repoId: "web",
				clonePath,
				workspaceRoot,
				baseRef: "refs/heads/main",
				worktrunkPolicy: "hooks-disabled",
				qualityProfile: {
					required: ["verify"],
					commands: { verify: "true" },
					timeoutMs: 1000,
				},
			},
		],
		projects: [
			{
				id: "main",
				version: 1,
				productContext: "Local application",
				goals: ["Stay local"],
				repos: [{ id: "web" }],
				workflows: ["b"],
				actions: ["create-branch"],
				integrationRecipes: [
					{
						id: "offline",
						version: 1,
						repoIds: ["web"],
						scenario: "check",
						executable: "/opt/eregion/factory-agent/bin/check",
						args: [],
						timeoutMs: 1000,
					},
				],
			},
		],
		intent: { version: 1, standingPreferences: ["Local only"], priorities: {} },
		localProjects: { previewProjects: ["main"] },
	};
	writeFileSync(path, JSON.stringify(input), { mode: 0o600 });
	const store = FactoryStore.open(input.stateDir);
	stores.push(store);
	const create = (legacy: Record<string, unknown> = input) =>
		new FactorySettingsService({
			store,
			legacy,
			validate: (raw) => parseFactoryConfig(raw, path),
		});
	return { input, path, root, store, create };
}

test("legacy_import_is_idempotent_and_preserves_effective_values", () => {
	const f = fixture();
	const s = f.create();
	expect(s.readSettings(operator).revision).toBe(1);
	expect(s.effective().dashboard?.port).toBe(4318);
	expect(s.effective().model).toBe("provider/worker");
	expect(f.create().readSettings(operator).revision).toBe(1);
	expect(f.create({ ...f.input, model: "other/model" }).legacyConflict).toBe(
		true,
	);
	expect(f.create({ ...f.input, model: "other/model" }).effective().model).toBe(
		"provider/worker",
	);
});

test("import_preserves_dynamic_project_ids_tasks_and_previews", () => {
	const f = fixture();
	const config = parseFactoryConfig(f.input, f.path);
	if (!config.projectRegistry || !config.repo)
		throw new Error("fixture charter or repository missing");
	const enrollment = new ProjectEnrollmentService({
		store: f.store,
		ownerRegistry: config.projectRegistry,
		ownerRepos: [config.repo],
		prepare: (r) => ({ workerContext: r.workerContext }),
	});
	const revision = enrollment.stage({
		project: { ...f.input.projects[0], id: "studio" },
		repo: {
			...config.repo,
			projectId: "studio",
			clonePath: join(f.root, "studio"),
			workspaceRoot: join(f.root, "studio-work"),
		},
		preparedBase: "b".repeat(40),
		workerContext: "managed:studio",
		recipeId: "offline",
	});
	enrollment.activateEnrollment(0, revision);
	const key = {
		projectId: "studio",
		repoId: "web",
		taskId: "task-1",
		jobId: "job-1",
	};
	f.store.submitJob(
		key,
		"Keep old job",
		{ request: "prior request", qualityProfile: config.repo.qualityProfile },
		"old-binding",
		1,
	);
	f.store.savePreview({
		previewId: "preview-1",
		packetId: "packet-1",
		packetVersion: 1,
		packetDigest: "digest",
		candidateSet: [],
		recipeId: "offline",
		recipeDigest: "recipe",
		state: "stopped",
	});
	const s = f.create();
	expect(s.readSettings(operator).enrollments).toEqual([
		{ projectId: "studio", repoId: "web", revision: 1 },
	]);
	s.proposeSettingsChange(operator, {
		expectedRevision: 1,
		patch: { "localProjects.previewCapacity": 1 },
		submissionId: "capacity",
	});
	expect(f.store.getJob(key)?.key.taskId).toBe("task-1");
	expect(f.store.jobs()).toHaveLength(1);
	expect(f.store.previews("packet-1")[0]?.previewId).toBe("preview-1");
	expect(f.create().readSettings(operator).enrollments).toEqual(
		s.readSettings(operator).enrollments,
	);
});

test("every_config_key_is_registered_or_explicit_host_bootstrap", () => {
	const s = fixture().create();
	const entries = s.readSettings(operator).entries;
	for (const key of [
		"repo",
		"repos",
		"projects",
		"intent",
		"model",
		"sandbox.image",
		"management.models",
		"dashboard.port",
		"ingress.sources",
		"release.targets",
		"improvement.resources",
		"localProjects.previewCapacity",
		"retention",
		"capacity.jobs",
		"workflow.templates",
		"bootstrap.configPath",
	]) {
		const entry = entries.find((e) => e.key === key);
		expect(entry).toBeDefined();
		expect(Boolean(entry?.editable || entry?.reason)).toBe(true);
	}
});

test("unregistered_members_of_structured_settings_cannot_silently_enter_the_registry", () => {
	const f = fixture();
	const legacy = {
		...f.input,
		management: {
			...f.input.management,
			models: { ...f.input.management.models, unregistered: "invisible" },
		},
	};
	expect(() => f.create(legacy)).toThrow(/unregistered/i);
});

test("secret_sentinel_never_appears_in_view_audit_or_model_context", () => {
	const s = fixture().create();
	const rotated = "ANOTHER_SENTINEL_NOT_FOR_DISPLAY";
	const result = s.proposeSettingsChange(operator, {
		expectedRevision: 1,
		patch: { "dashboard.secret": rotated },
		submissionId: "rotate",
	});
	expect(result.status).toBe("staged");
	for (const projected of [
		s.readSettings(operator),
		result,
		s.modelContext(),
	]) {
		expect(JSON.stringify(projected)).not.toContain(secret);
		expect(JSON.stringify(projected)).not.toContain(rotated);
	}
	expect(s.effective().dashboard?.secret).toBe(secret);
});

test("doctor_inspects_migrated_manifest_and_conflict_without_mutating_state", async () => {
	const f = fixture();
	const s = f.create();
	s.proposeSettingsChange(operator, {
		expectedRevision: 1,
		patch: { "dashboard.port": 4533 },
		submissionId: "stage",
	});
	f.store.close();
	stores.splice(stores.indexOf(f.store), 1);
	const names = readdirSync(f.input.stateDir);
	const file = join(f.input.stateDir, "factory.sqlite");
	const bytes = readFileSync(file);
	writeFileSync(
		f.path,
		JSON.stringify({ ...f.input, model: "legacy/different" }),
	);
	const output: string[] = [];
	await runFactoryCli(["doctor", "--config", f.path], (line) =>
		output.push(line),
	);
	expect(JSON.parse(output[0]).settings).toMatchObject({
		activeRevision: 1,
		legacyConflict: true,
		serviceChange: { stagedRevision: 2, applyMode: "restart" },
	});
	expect(output[0]).not.toContain(secret);
	expect(readFileSync(file)).toEqual(bytes);
	expect(readdirSync(f.input.stateDir)).toEqual(names);
});

test("pending_service_changes_are_not_silently_replaced_by_a_competing_editor", () => {
	const s = fixture().create();
	const first = s.proposeSettingsChange(operator, {
		expectedRevision: 1,
		patch: { "dashboard.port": 4422 },
		submissionId: "stage-one",
	});
	const second = s.proposeSettingsChange(operator, {
		expectedRevision: 1,
		patch: { operatorId: "next-owner" },
		submissionId: "stage-two",
	});
	expect(second.status).toBe("conflict");
	expect(s.readSettings(operator).serviceChange?.stagedRevision).toBe(
		first.revision,
	);
	expect(
		s.proposeSettingsChange(operator, {
			expectedRevision: 1,
			expectedStagedRevision: first.revision,
			patch: { operatorId: "next-owner" },
			submissionId: "stage-reviewed",
		}).status,
	).toBe("staged");
});

test("invalid_change_preserves_last_known_good", () => {
	const s = fixture().create();
	expect(
		s.proposeSettingsChange(operator, {
			expectedRevision: 1,
			patch: { "dashboard.port": 90000 },
			submissionId: "bad",
		}).status,
	).toBe("rejected");
	const proposed = s.proposeSettingsChange(operator, {
		expectedRevision: 1,
		patch: { "dashboard.port": 4345 },
		submissionId: "good",
	});
	expect(proposed.status).toBe("staged");
	expect(s.readSettings(operator)).toMatchObject({
		revision: 1,
		serviceChange: {
			expectedActiveRevision: 1,
			stagedRevision: proposed.revision,
			applyMode: "restart",
		},
	});
	expect(s.effective().dashboard?.port).toBe(4318);
	expect(
		s.proposeSettingsChange(operator, {
			expectedRevision: 1,
			patch: { "localProjects.previewCapacity": 1 },
			submissionId: "live",
		}).status,
	).toBe("applied");
	expect(s.effective().localProjects?.previewCapacity).toBe(1);
	expect(
		s.proposeSettingsChange(operator, {
			expectedRevision: 1,
			patch: { model: "fresh/model" },
			submissionId: "stale",
		}).status,
	).toBe("conflict");
});
