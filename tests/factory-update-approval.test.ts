import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createUpdateApprovalService,
	type UpdateReceiver,
} from "../extensions/eregion/factory/update-approval.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";
import { createUpdateBuildService } from "../extensions/eregion/factory/update-build.js";
import {
	FIRST_MATE,
	SELF_FIX_RESOURCE,
} from "../extensions/eregion/factory/quick-fix-policy.js";
import { createChatCommands } from "../extensions/eregion/factory/commands.js";
import { ProjectRegistry } from "../extensions/eregion/factory/projects.js";
import { createRepoPlanService } from "../extensions/eregion/factory/repo-plan.js";
import { createTaskService } from "../extensions/eregion/factory/tasks.js";
import { requestImprovement } from "../extensions/eregion/factory/improvement.js";
import { UpdateAuthorizationRejected } from "../extensions/eregion/factory/update-switch.js";
import { parseFactoryConfig } from "../extensions/eregion/factory/cli.js";
import { FactorySettingsService } from "../extensions/eregion/factory/settings-service.js";
import type { ReleaseManifest } from "../extensions/eregion/factory/contracts.js";

const owner = { role: "operator", id: "owner" } as const;
async function fixture(
	body: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>,
	sponsored = false,
) {
	const f = await setup(sponsored);
	try {
		await body(f);
	} finally {
		f.store.close();
		rmSync(f.root, { recursive: true, force: true });
	}
}
async function setup(sponsored: boolean) {
	const root = mkdtempSync(join(tmpdir(), "update-approval-"));
	const store = FactoryStore.open(join(root, "state"));
	for (const dir of ["clone", "work"])
		mkdirSync(join(root, dir), { mode: 0o700 });
	const now = Date.now();
	const legacy = {
		stateDir: store.stateDir,
		operatorId: owner.id,
		repo: {
			projectId: "eregion",
			repoId: "core",
			clonePath: join(root, "clone"),
			workspaceRoot: join(root, "work"),
			baseRef: "refs/heads/main",
			worktrunkPolicy: "hooks-disabled",
			qualityProfile: {
				required: ["unit"],
				commands: { unit: "true" },
				timeoutMs: 1000,
			},
		},
		sandbox: { runner: "/usr/bin/podman", image: `sha256:${"1".repeat(64)}` },
		projects: [
			{
				id: "eregion",
				version: 1,
				productContext: "fixture",
				goals: ["verify"],
				repos: [{ id: "core" }],
				actions: ["create-branch"],
				workflows: ["b"],
			},
		],
		intent: { version: 1, standingPreferences: ["local only"], priorities: {} },
		management: {
			endpoint: "http://127.0.0.1:1/completions",
			models: { firstMate: "fixture", projectManager: "fixture" },
		},
		...(sponsored
			? {
					delegation: {
						quickFix: {
							enabled: true,
							projectId: "eregion",
							installationId: "local",
							category: "display-copy",
							maxStarts: 2,
							maxInstalls: 1,
						},
					},
				}
			: {}),
	};
	const settings = new FactorySettingsService({
		store,
		legacy,
		validate: (document) =>
			parseFactoryConfig(document, join(root, "config.json")),
	});
	const previous: ReleaseManifest = {
		releaseId: "old",
		baseReleaseId: "older",
		coordinatorPackageDigest: "d".repeat(64),
		localSourceCommit: "a".repeat(40),
		localSourceTree: "b".repeat(40),
		schema: { minimum: 1, maximum: 99 },
		checkpointCompatibility: "v1",
		invocationCompatibility: "v1",
		workerImageIds: ["worker"],
	};
	let selection = {
		manifest: previous,
		stateId: "old-state",
		configId: "old-config",
	};
	const task = store.submitTask(
		{
			id: "task",
			projectId: "eregion",
			title: "Update",
			request: "Update",
			source: { kind: "manual", externalId: "task" },
			state: "queued",
			version: 0,
			createdAt: now,
			charterVersion: 1,
			selfUpdate: {
				threadId: "thread",
				briefVersion: 1,
				targetInstallationId: "local",
				...(sponsored
					? {
							proposalId: "proposal",
							sponsorship: { policyRevision: 1, submissionId: "sponsor" },
						}
					: {}),
			},
		},
		now,
	);
	store.attachRepoPlan(
		task.id,
		{
			jobs: [{ repoId: "core", request: "update", dependsOn: [] }],
			acceptance: { scenario: "verify", repoIds: ["core"] },
		},
		[
			{
				repoId: "core",
				configFingerprint: "worker",
				options: {
					request: "update",
					qualityProfile: {
						required: ["unit"],
						commands: { unit: "true" },
						timeoutMs: 1000,
					},
				},
			},
		],
		now,
	);
	store.reserveTask(task.id, 1, now, 1);
	const job = store.jobsForTask(task.id)[0];
	const lease = store.reserveJob(job.key, now)!;
	store.pinBase(lease, previous.localSourceCommit);
	store.reconcileJob(
		job.key,
		lease.version,
		"dead",
		{ status: "completed" },
		now,
	);
	const revisions = [
		{
			repoId: "core",
			baseSha: previous.localSourceCommit,
			headSha: "c".repeat(40),
		},
	];
	const evidence = {
		type: "integration-test" as const,
		result: "passed" as const,
		commands: ["trusted"],
		startedAt: now,
		completedAt: now,
		scenario: "verify",
		revisions,
		provenance: { sandboxId: "sandbox", realComponents: true },
		artifactIds: [],
	};
	store.recordVerification(task.id, evidence, now);
	const packet = store.saveReviewPacket({
		packetId: "packet",
		version: 1,
		taskId: task.id,
		candidateSet: revisions,
		childQualityResults: [{ repoId: "core", state: "completed" }],
		acceptance: { scenario: "verify", repoIds: ["core"] },
		evidence,
		linkedPrs: [],
		rolloutNotes: [],
		recoveryNotes: [],
		createdAt: now,
	});
	const bytes = Buffer.from("trusted package");
	const candidateManifest = {
		...previous,
		releaseId: "new",
		baseReleaseId: previous.releaseId,
		localSourceCommit: revisions[0].headSha,
		coordinatorPackageDigest: createHash("sha256").update(bytes).digest("hex"),
	};
	const build = createUpdateBuildService({
		store,
		installations: [
			{
				installationId: "local",
				projectId: "eregion",
				repoId: "core",
				buildRecipe: { id: "pinned", version: 1, digest: "e".repeat(64) },
				activeRelease: previous,
				approvedWorkerImageIds: ["worker"],
			},
		],
		trustedBuild: async () => ({
			artifact: bytes,
			manifest: candidateManifest,
		}),
	});
	const candidate = await build.stageUpdate({
		packetId: packet.packetId,
		packetVersion: packet.version,
		targetInstallationId: "local",
	});
	const receipts: Parameters<UpdateReceiver["accept"]>[0][] = [];
	let crash = false;
	const receiver: UpdateReceiver = {
		selection: async () => selection,
		accept: async (receipt) => {
			receipts.push(receipt);
			if (crash) throw new Error("connection lost after receipt");
			return receipt.intent.intentId;
		},
		history: async () =>
			receipts.map((receipt) => ({
				...receipt,
				operationId: receipt.intent.intentId,
				status: "queued" as const,
				step: 1,
				at: now,
			})),
		withdraw: async () => true,
		quickFixEligible: async () => sponsored,
	};
	const approvals = createUpdateApprovalService({
		store,
		operatorId: owner.id,
		validateCandidate: (row) => build.validateCandidate(row),
		receiver,
	});
	return {
		root,
		store,
		approvals,
		build,
		receiver,
		candidate,
		packet,
		receipts,
		settings,
		setCrash: (v: boolean) => {
			crash = v;
		},
		changeRelease: () => {
			selection = {
				...selection,
				manifest: { ...previous, releaseId: "other" },
			};
		},
	};
}

test("operator_approval_queues_exact_install_without_second_click", () =>
	fixture(async ({ approvals, candidate, store, receipts }) => {
		const request = approvals.requestUpdateApproval(candidate.candidateId);
		const intent = approvals.approveInstall(owner, {
			requestId: request.requestId,
			expectedVersion: request.version,
		});
		expect(store.getDecision(request.requestId)?.resolution?.actor).toEqual(
			owner,
		);
		expect(intent).toMatchObject({
			candidateId: candidate.candidateId,
			artifactDigest: candidate.artifactDigest,
			status: "queued",
		});
		await approvals.deliver();
		expect(receipts).toHaveLength(1);
		expect(store.updateInstallIntent(intent.intentId)?.status).toBe(
			"delivered",
		);
	}));
test("self_update_does_not_require_separate_local_review_approval", () =>
	fixture(async ({ approvals, candidate, store, packet }) => {
		const request = approvals.requestUpdateApproval(candidate.candidateId);
		expect(
			approvals.requestUpdateApproval(candidate.candidateId).requestId,
		).toBe(request.requestId);
		expect(store.decisions().map((d) => d.kind)).toEqual(["update_install"]);
		expect(() =>
			store.openLocalReview(packet.packetId, owner.id, Date.now()),
		).toThrow();
	}));
test("duplicate_or_replayed_approval_never_creates_second_intent", () =>
	fixture(async ({ approvals, candidate, store, receipts, setCrash }) => {
		const request = approvals.requestUpdateApproval(candidate.candidateId);
		expect(() =>
			approvals.approveInstall(owner, {
				requestId: request.requestId,
				expectedVersion: 99,
			}),
		).toThrow();
		const intent = approvals.approveInstall(owner, {
			requestId: request.requestId,
			expectedVersion: request.version,
		});
		expect(() =>
			approvals.approveInstall(owner, {
				requestId: request.requestId,
				expectedVersion: request.version,
			}),
		).toThrow();
		setCrash(true);
		await expect(approvals.deliver()).rejects.toThrow();
		setCrash(false);
		await approvals.deliver();
		expect(receipts).toHaveLength(1);
		expect(store.updateInstallIntents()).toHaveLength(1);
		expect(store.updateInstallIntent(intent.intentId)?.status).toBe(
			"delivered",
		);
	}));
test("definitive owner rejection settles a queued approval instead of retrying forever", () =>
	fixture(async ({ approvals, candidate, store, receiver }) => {
		const request = approvals.requestUpdateApproval(candidate.candidateId);
		const intent = approvals.approveInstall(owner, {
			requestId: request.requestId,
			expectedVersion: request.version,
		});
		receiver.accept = async () => {
			throw new UpdateAuthorizationRejected();
		};
		await approvals.deliver();
		expect(store.updateInstallIntent(intent.intentId)?.status).toBe("stale");
	}));

test("changed_artifact_invalidates_intent", () =>
	fixture(async ({ approvals, candidate, store }) => {
		const request = approvals.requestUpdateApproval(candidate.candidateId);
		const intent = approvals.approveInstall(owner, {
			requestId: request.requestId,
			expectedVersion: request.version,
		});
		writeFileSync(candidate.artifactPath, "tampered");
		await approvals.deliver();
		expect(store.updateInstallIntent(intent.intentId)?.status).toBe("stale");
	}));
test("changed_installed_release_invalidates_intent_without_handoff", () =>
	fixture(async ({ approvals, candidate, store, changeRelease, receipts }) => {
		const request = approvals.requestUpdateApproval(candidate.candidateId);
		const intent = approvals.approveInstall(owner, {
			requestId: request.requestId,
			expectedVersion: request.version,
		});
		changeRelease();
		await approvals.deliver();
		expect(store.updateInstallIntent(intent.intentId)?.status).toBe("stale");
		expect(receipts).toHaveLength(0);
	}));
test("update_approval_does_not_grant_forge_or_deploy", () =>
	fixture(async ({ approvals, candidate, store }) => {
		const request = approvals.requestUpdateApproval(candidate.candidateId);
		approvals.approveInstall(owner, {
			requestId: request.requestId,
			expectedVersion: request.version,
		});
		expect(store.releaseRuns(candidate.taskId)).toEqual([]);
		expect(store.decisions().filter((d) => d.kind === "release")).toEqual([]);
	}));

test("a sponsored eligible fix queues with a distinct First Mate audit identity", () =>
	fixture(async ({ approvals, candidate, store, receipts }) => {
		const input = {
			candidateId: candidate.candidateId,
			policyRevision: 1,
			submissionId: "approve",
		};
		const queued = await approvals.approveQuickFixInstall(FIRST_MATE, input);
		expect(queued.policyRevision).toBe(1);
		expect(store.getDecision(queued.requestId)?.resolution?.actor).toEqual(
			FIRST_MATE,
		);
		expect(
			(await approvals.approveQuickFixInstall(FIRST_MATE, input)).intentId,
		).toBe(queued.intentId);
		await approvals.deliver();
		expect(receipts.map((receipt) => receipt.evidence.approver)).toEqual([
			FIRST_MATE,
		]);
	}, true));

test("delegation_revocation_prevents_queued_install_and_reopens_operator_review", () =>
	fixture(async ({ approvals, candidate, store, settings, receipts }) => {
		const queued = await approvals.approveQuickFixInstall(FIRST_MATE, {
			candidateId: candidate.candidateId,
			policyRevision: 1,
			submissionId: "approve",
		});
		const change = settings.proposeSettingsChange(owner, {
			expectedRevision: 1,
			submissionId: "revoke",
			patch: { "delegation.quickFix": { enabled: false } },
		});
		expect(change.status).toBe("applied");
		await approvals.deliver();
		expect(receipts).toHaveLength(0);
		expect(store.updateInstallIntent(queued.intentId)?.status).toBe("stale");
		const fallback = store
			.decisions()
			.find((d) => d.kind === "update_install" && d.status === "pending")!;
		expect(fallback.requestId).not.toBe(queued.requestId);
		const next = approvals.approveInstall(owner, {
			requestId: fallback.requestId,
			expectedVersion: fallback.version,
		});
		expect(next.artifactDigest).toBe(queued.artifactDigest);
	}, true));

test("first_mate_sponsors_an_enrolled_self_fix_once_through_the_normal_task_service", () =>
	fixture(async ({ store, build }) => {
		const proposal = {
			proposalId: "observed-copy-fix",
			version: 1,
			projectId: "eregion",
			subject: { kind: "self-fix", category: "display-copy" } as const,
			targetResource: SELF_FIX_RESOURCE,
			fingerprint: "a".repeat(64),
			createdAt: Date.now(),
			observedPattern: "The label stalls review",
			predictedBenefit: "Clearer label",
			risk: "Copy only",
			measure: "Readable label",
			rollbackStrategy: "Retain old release",
			baseline: {
				cohort: "fixture",
				count: 12,
				conclusion: "observed" as const,
			},
			supportingSummaryIds: ["fixture-summary"],
		};
		store.saveImprovementProposal(proposal);
		expect(() =>
			requestImprovement(store, proposal.proposalId, owner),
		).toThrow();
		const registry = new ProjectRegistry(
			[
				{
					id: "eregion",
					version: 1,
					productContext: "fixture",
					goals: ["maintain"],
					repos: [{ id: "core" }],
					workflows: ["b"],
					actions: ["create-branch"],
					integrationRecipes: [
						{
							id: "verify",
							version: 1,
							repoIds: ["core"],
							scenario: "verified",
							executable: "/opt/eregion/check",
							args: [],
							timeoutMs: 1000,
						},
					],
				},
			],
			{ version: 1, standingPreferences: ["local"], priorities: {} },
		);
		const commands = createChatCommands({
			store,
			registry,
			operatorId: owner.id,
			updateInstallation: (id) => build.installationFor(id),
			tasks: createTaskService({ store, registry }),
			repoPlans: createRepoPlanService({
				store,
				registry,
				prepareJob: (_, repoId, request) => ({
					repoId,
					configFingerprint: "fixture",
					options: {
						request,
						qualityProfile: {
							required: ["unit"],
							commands: { unit: "true" },
							timeoutMs: 1000,
						},
					},
				}),
			}),
		});
		const input = {
			proposalId: proposal.proposalId,
			proposalVersion: 1,
			submissionId: "start-fix",
		};
		expect(() => commands.sponsorSelfFix(owner, input)).toThrow(/first mate/i);
		const task = commands.sponsorSelfFix(FIRST_MATE, input);
		expect(task.selfUpdate).toMatchObject({
			targetInstallationId: "local",
			baseSourceCommit: "a".repeat(40),
			proposalId: proposal.proposalId,
			sponsorship: { policyRevision: 1 },
		});
		expect(commands.sponsorSelfFix(FIRST_MATE, input).id).toBe(task.id);
		expect(store.jobsForTask(task.id).map((job) => job.key.repoId)).toEqual([
			"core",
		]);
	}, true));

test("first_mate_cannot_edit_quick_fix_policy", () =>
	fixture(async ({ settings, store }) => {
		expect(() =>
			settings.proposeSettingsChange(FIRST_MATE, {
				expectedRevision: 1,
				submissionId: "revoke",
				patch: { "delegation.quickFix": { enabled: false } },
			}),
		).toThrow(/operator/i);
		expect(store.settingsManifest()?.activeRevision).toBe(1);
	}, true));
