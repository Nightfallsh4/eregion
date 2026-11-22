import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createChatCommands } from "../extensions/eregion/factory/commands.js";
import { ProjectRegistry } from "../extensions/eregion/factory/projects.js";
import { createRepoPlanService } from "../extensions/eregion/factory/repo-plan.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";
import { createTaskService } from "../extensions/eregion/factory/tasks.js";

const updateBuild = await import(
	"../extensions/eregion/factory/update-build.js"
).catch(() => undefined);

const owner = { id: "owner", role: "operator" } as const;
const qualityProfile = {
	required: ["unit"],
	commands: { unit: "true" },
	timeoutMs: 1_000,
};

/**
 * This fails if ordinary chat start is accidentally treated as installation
 * authority, or if the explicit self-update path loses its target binding.
 */
test("only_explicit_self_update_task_has_install_intent", () => {
	const root = mkdtempSync(join(tmpdir(), "factory-update-build-"));
	const store = FactoryStore.open(join(root, "state"));
	try {
		const registry = new ProjectRegistry(
			[
				{
					id: "eregion",
					version: 1,
					goals: ["Safely maintain the factory"],
					productContext: "Eregion factory",
					repos: [{ id: "core" }],
					workflows: ["b"],
					actions: ["create-branch"],
					integrationRecipes: [
						{
							id: "eregion-verify",
							version: 1,
							repoIds: ["core"],
							scenario: "trusted Eregion verification",
							executable: "/opt/eregion/factory-agent/bin/verify-eregion",
							args: [],
							timeoutMs: 1_000,
						},
					],
				},
			],
			{ version: 1, standingPreferences: ["local-only"], priorities: {} },
		);
		const commands = createChatCommands({
			store,
			registry,
			operatorId: owner.id,
			updateInstallation: (id) =>
				id === "local-factory"
					? {
							installationId: id,
							projectId: "eregion",
							repoId: "core",
							buildRecipe: { id: "owner", version: 1, digest: "d".repeat(64) },
							activeRelease: {
								releaseId: "installed",
								baseReleaseId: "previous",
								coordinatorPackageDigest: "e".repeat(64),
								localSourceCommit: "a".repeat(40),
								localSourceTree: "b".repeat(40),
								schema: { minimum: 1, maximum: 99 },
								checkpointCompatibility: "v1",
								invocationCompatibility: "v1",
								workerImageIds: ["worker"],
							},
							approvedWorkerImageIds: ["worker"],
						}
					: undefined,
			tasks: createTaskService({ store, registry }),
			repoPlans: createRepoPlanService({
				store,
				registry,
				prepareJob: (_project, repoId, request) => ({
					repoId,
					configFingerprint: "trusted-eregion-worker",
					options: { request, workflow: "b", qualityProfile },
				}),
			}),
		});
		const threadId = store.conversations.createTopic(owner, {
			submissionId: "topic",
			title: "Maintain Eregion",
		});
		const brief = store.conversations.proposeBrief(threadId, 0, {
			projectId: "eregion",
			repoIds: ["core"],
			title: "Fix the coordinator",
			request: "Apply the reviewed fix",
			acceptanceCriteria: ["The focused verification passes"],
		});
		const ordinary = commands.startTask(owner, {
			threadId,
			briefVersion: brief.version,
			submissionId: "ordinary",
		});
		const updateThreadId = store.conversations.createTopic(owner, {
			submissionId: "update-topic",
			title: "Maintain Eregion",
		});
		const updateBrief = store.conversations.proposeBrief(updateThreadId, 0, {
			projectId: "eregion",
			repoIds: ["core"],
			title: "Fix the coordinator",
			request: "Apply the reviewed fix",
			acceptanceCriteria: ["The focused verification passes"],
		});
		const update = (
			commands as unknown as {
				startSelfUpdate?: (
					actor: typeof owner,
					input: {
						threadId: string;
						briefVersion: number;
						targetInstallationId: string;
						submissionId: string;
					},
				) => unknown;
			}
		).startSelfUpdate?.(owner, {
			threadId: updateThreadId,
			briefVersion: updateBrief.version,
			targetInstallationId: "local-factory",
			submissionId: "self-update",
		});
		expect(ordinary).not.toHaveProperty("selfUpdate");
		expect(update).toMatchObject({
			projectId: "eregion",
			selfUpdate: {
				targetInstallationId: "local-factory",
				threadId: updateThreadId,
				briefVersion: updateBrief.version,
			},
		});
	} finally {
		store.close();
		rmSync(root, { recursive: true, force: true });
	}
});

async function updateFixture(
	options: {
		baseSha?: string;
		currentSourceCommit?: string;
		mutate?: (manifest: Record<string, unknown>) => void;
	} = {},
) {
	expect(updateBuild).toBeDefined();
	const root = mkdtempSync(join(tmpdir(), "factory-update-stage-"));
	const store = FactoryStore.open(join(root, "state"));
	const baseSha = options.baseSha ?? "a".repeat(40);
	const currentSourceCommit = options.currentSourceCommit ?? baseSha;
	const task = store.submitTask(
		{
			id: "self-update-task",
			projectId: "eregion",
			title: "Verified self update",
			request: "Package this snapshot",
			source: { kind: "manual", externalId: "self-update-task" },
			state: "queued",
			version: 0,
			createdAt: 1,
			charterVersion: 1,
			selfUpdate: {
				targetInstallationId: "local-factory",
				threadId: "update-thread",
				briefVersion: 1,
			},
		},
		1,
	);
	store.attachRepoPlan(
		task.id,
		{
			jobs: [{ repoId: "core", request: task.request, dependsOn: [] }],
			acceptance: { scenario: "trusted verification", repoIds: ["core"] },
		},
		[
			{
				repoId: "core",
				configFingerprint: "trusted-worker",
				options: { request: task.request, qualityProfile },
			},
		],
		1,
	);
	store.reserveTask(task.id, 1, 1, 1);
	const job = store.jobsForTask(task.id)[0];
	const lease = store.reserveJob(job.key, 1);
	if (!lease) throw new Error("Test fixture could not lease update job");
	store.pinBase(lease, baseSha);
	store.reconcileJob(
		job.key,
		lease.version,
		"dead",
		{ status: "completed" },
		1,
	);
	const evidence = {
		type: "integration-test" as const,
		result: "passed" as const,
		commands: ["trusted-eregion-verification"],
		startedAt: 1,
		completedAt: 2,
		scenario: "trusted verification",
		revisions: [{ repoId: "core", baseSha, headSha: "b".repeat(40) }],
		provenance: { sandboxId: "trusted-sandbox", realComponents: true },
		artifactIds: [],
	};
	store.recordVerification(task.id, evidence, 2);
	const packet = store.saveReviewPacket({
		packetId: "packet-1",
		version: 1,
		taskId: task.id,
		candidateSet: evidence.revisions,
		childQualityResults: [{ repoId: "core", state: "completed" }],
		acceptance: { scenario: "trusted verification", repoIds: ["core"] },
		evidence,
		linkedPrs: [],
		rolloutNotes: [],
		recoveryNotes: [],
		createdAt: 2,
	});
	const manifest = {
		releaseId: "candidate-release",
		baseReleaseId: "installed-release",
		coordinatorPackageDigest:
			"3068c3216e1e80728573701a7d6e1597827030255df01b46a1293551e9045e97",
		localSourceCommit: evidence.revisions[0].headSha,
		localSourceTree: "c".repeat(40),
		schema: { minimum: 1, maximum: 99 },
		checkpointCompatibility: "checkpoint-v1",
		invocationCompatibility: "invocation-v1",
		workerImageIds: ["worker-v1"],
	};
	options.mutate?.(manifest);
	const service = (updateBuild as Record<string, any>).createUpdateBuildService(
		{
			store,
			installations: [
				{
					installationId: "local-factory",
					projectId: "eregion",
					repoId: "core",
					buildRecipe: {
						id: "owner-package",
						version: 1,
						digest: "d".repeat(64),
					},
					activeRelease: {
						releaseId: "installed-release",
						baseReleaseId: "previous-release",
						coordinatorPackageDigest: "e".repeat(64),
						localSourceCommit: currentSourceCommit,
						localSourceTree: "f".repeat(40),
						schema: { minimum: 1, maximum: 99 },
						checkpointCompatibility: "checkpoint-v1",
						invocationCompatibility: "invocation-v1",
						workerImageIds: ["worker-v1"],
					},
					approvedWorkerImageIds: ["worker-v1"],
				},
			],
			trustedBuild: async () => ({
				artifact: Buffer.from("verified Eregion package"),
				manifest,
			}),
		},
	);
	return { root, store, service, packet, baseSha };
}

async function withUpdateFixture(
	body: (fixture: Awaited<ReturnType<typeof updateFixture>>) => Promise<void>,
	options?: Parameters<typeof updateFixture>[0],
) {
	const fixture = await updateFixture(options);
	try {
		await body(fixture);
	} finally {
		fixture.store.close();
		rmSync(fixture.root, { recursive: true, force: true });
	}
}

test("staging_requires_a_current_verified_eregion_packet", async () =>
	withUpdateFixture(async ({ store, service, packet }) => {
		store.invalidateReviewPacket(packet, 3);
		await expect(
			service.stageUpdate({
				packetId: packet.packetId,
				packetVersion: packet.version,
				targetInstallationId: "local-factory",
			}),
		).rejects.toThrow(/current verified/i);
	}));

test("package_binds_snapshot_not_worktree_or_branch_tip", async () =>
	withUpdateFixture(async ({ service, packet, baseSha }) => {
		const candidate = await service.stageUpdate({
			packetId: packet.packetId,
			packetVersion: packet.version,
			targetInstallationId: "local-factory",
		});
		expect(candidate.candidateSetDigest).toHaveLength(64);
		expect(candidate.manifest.localSourceCommit).toBe("b".repeat(40));
		expect(candidate.manifest.baseReleaseId).toBe("installed-release");
		expect(candidate.manifest.localSourceCommit).not.toBe(baseSha);
	}));

test("package_output_is_quarantined_and_cannot_write_active_installation", async () =>
	withUpdateFixture(async ({ root, service, packet }) => {
		const candidate = await service.stageUpdate({
			packetId: packet.packetId,
			packetVersion: packet.version,
			targetInstallationId: "local-factory",
		});
		expect(candidate.artifactPath).toStartWith(
			join(root, "state", "update-quarantine"),
		);
		expect(existsSync(candidate.artifactPath)).toBe(true);
		expect(readFileSync(candidate.artifactPath, "utf8")).toBe(
			"verified Eregion package",
		);
	}));

test("failed_or_stale_candidate_cannot_be_staged", async () =>
	withUpdateFixture(
		async ({ service, packet }) => {
			await expect(
				service.stageUpdate({
					packetId: packet.packetId,
					packetVersion: packet.version,
					targetInstallationId: "local-factory",
				}),
			).rejects.toThrow(/package digest/i);
		},
		{
			mutate: (manifest) => {
				manifest.coordinatorPackageDigest = "0".repeat(64);
			},
		},
	));

test("incompatible_worker_binding_or_checkpoint_blocks_installability", async () =>
	withUpdateFixture(
		async ({ service, packet }) => {
			await expect(
				service.stageUpdate({
					packetId: packet.packetId,
					packetVersion: packet.version,
					targetInstallationId: "local-factory",
				}),
			).rejects.toThrow(/worker|checkpoint/i);
		},
		{
			mutate: (manifest) => {
				manifest.workerImageIds = ["unapproved-worker"];
				manifest.checkpointCompatibility = "checkpoint-v2";
			},
		},
	));

test("second_update_cannot_drop_first_update_by_using_old_base", async () =>
	withUpdateFixture(
		async ({ service, packet }) => {
			await expect(
				service.stageUpdate({
					packetId: packet.packetId,
					packetVersion: packet.version,
					targetInstallationId: "local-factory",
				}),
			).rejects.toThrow(/installed source base/i);
		},
		{ currentSourceCommit: "c".repeat(40) },
	));
