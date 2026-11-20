import { expect } from "bun:test";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	CandidateRevision,
	ReleaseAction,
	ReviewPacket,
} from "../extensions/eregion/factory/contracts.js";
import {
	createDashboardHandler,
	createFactoryDashboard,
} from "../extensions/eregion/factory/dashboard.js";
import { ReviewPacketService } from "../extensions/eregion/factory/review-packet.js";
import { resolveOperatorDecision } from "../extensions/eregion/factory/decision-service.js";
import type {
	Forge,
	ForgeInspection,
} from "../extensions/eregion/factory/forge.js";
import { ReleaseService } from "../extensions/eregion/factory/release.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";

const owner = { id: "owner", role: "operator" } as const;
const sha = (letter: string) => letter.repeat(40);
const revisions: CandidateRevision[] = [
	{ repoId: "api", headSha: sha("a"), baseSha: sha("b") },
	{ repoId: "web", headSha: sha("c"), baseSha: sha("d") },
];

function fixture(t: { after(fn: () => void): void }) {
	const dir = mkdtempSync(join(tmpdir(), "factory-release-"));
	let store = FactoryStore.open(dir);
	t.after(() => {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	});
	let now = 100;
	const plan = {
		jobs: revisions.map(({ repoId }) => ({
			repoId,
			request: "Implement contract",
			dependsOn: [],
		})),
		acceptance: {
			scenario: "Web renders the API response",
			repoIds: ["api", "web"],
		},
	};
	store.submitTask(
		{
			id: "task",
			projectId: "alpha",
			title: "New endpoint",
			request: "Ship endpoint",
			state: "queued",
			version: 0,
			charterVersion: 1,
			createdAt: 1,
			source: { kind: "manual", externalId: "fixture" },
		},
		1,
	);
	store.attachRepoPlan(
		"task",
		plan,
		revisions.map(({ repoId }) => ({
			repoId,
			configFingerprint: repoId,
			options: {
				request: "Implement contract",
				qualityProfile: {
					required: ["unit"],
					commands: { unit: "true" },
					timeoutMs: 1000,
				},
			},
		})),
		2,
	);
	store.reserveTask("task", 1, 3, 2);
	for (const job of store.jobsForTask("task")) {
		const lease = store.reserveJob(job.key, 4);
		if (!lease) throw new Error("Missing lease");
		const revision = revisions.find(({ repoId }) => repoId === job.key.repoId);
		if (!revision) throw new Error("Missing revision");
		store.pinBase(lease, revision.baseSha);
		store.recordJobOutcome(job.key, lease.version, { status: "completed" }, 5);
	}
	function packet(candidateSet = revisions, version = 1) {
		const evidence: ReviewPacket["evidence"] = {
			type: "integration-test",
			result: "passed",
			revisions: candidateSet,
			scenario: plan.acceptance.scenario,
			commands: ["verify"],
			startedAt: 6,
			completedAt: 7,
			provenance: { sandboxId: "sandbox", realComponents: true },
			artifactIds: [],
		};
		store.recordVerification("task", evidence, 7);
		return store.saveReviewPacket({
			packetId: `packet-${version}`,
			version,
			taskId: "task",
			candidateSet,
			evidence,
			acceptance: plan.acceptance,
			childQualityResults: revisions.map(({ repoId }) => ({
				repoId,
				state: "completed",
			})),
			linkedPrs: [],
			rolloutNotes: [],
			recoveryNotes: [],
			createdAt: 8,
		});
	}
	const initial = packet();
	const calls: string[] = [];
	let change: Partial<ForgeInspection> = {};
	let failRepo: string | undefined;
	let loseReply = false;
	const outcomes = new Map<
		string,
		{ status: "applied"; mergedSha: string; treeSha: string }
	>();
	const inspections = new Map(
		revisions.map((candidate) => [
			candidate.repoId,
			{ ...candidate, treeSha: sha("e") },
		]),
	);
	const forge: Forge = {
		async publishDraft({ candidate }) {
			calls.push(`draft:${candidate.repoId}`);
			return {
				repoId: candidate.repoId,
				number: candidate.repoId === "api" ? 1 : 2,
				url: `https://github.com/org/${candidate.repoId}/pull/${candidate.repoId === "api" ? 1 : 2}`,
			};
		},
		async inspect({ candidate, target, action }) {
			return {
				...inspections.get(candidate.repoId),
				targetRef: target.baseRef,
				checksPassed: true,
				strictProtection: true,
				forcePushesDisabled: true,
				environment: action?.operation === "deploy" ? action.target : undefined,
				deploymentReady: true,
				...change,
			} as ForgeInspection;
		},
		async mergeExpectedHead({ candidate, key }) {
			calls.push(`merge:${candidate.repoId}`);
			if (failRepo === candidate.repoId) return { status: "failed" };
			const outcome = {
				status: "applied",
				mergedSha: sha("f"),
				treeSha: sha("e"),
			} as const;
			outcomes.set(key, outcome);
			if (loseReply) throw new Error("Lost reply");
			const current = inspections.get(candidate.repoId);
			if (current)
				inspections.set(candidate.repoId, {
					...current,
					baseSha: outcome.mergedSha,
				});
			return outcome;
		},
		async dispatchDeployment({ action, mergedSha }) {
			calls.push(`deploy:${action?.target}:${mergedSha}`);
			return {
				status: "applied",
				deployedSha: mergedSha,
				environment: action?.target,
			};
		},
		async reconcile({ key }) {
			calls.push("reconcile");
			return outcomes.get(key) ?? { status: "unknown" };
		},
	};
	const service = (approvalMs = 20) =>
		new ReleaseService({
			store,
			forge,
			operatorId: owner.id,
			now: () => now,
			approvalMs,
			targets: revisions.map(({ repoId }) => ({
				projectId: "alpha",
				repoId,
				owner: "org",
				repository: repoId,
				baseRef: "refs/heads/main",
				publishDrafts: true,
				merge: true,
				deployments: [
					{
						environment: "staging",
						workflow: "deploy.yml",
						ref: "owner-release",
						workflowRefSha: sha("9"),
					},
				],
			})),
		});
	const merge = (index = 0, order = index + 1): ReleaseAction => ({
		operation: "merge",
		candidate: revisions[index],
		target: "refs/heads/main",
		order,
	});
	const deploy: ReleaseAction = {
		operation: "deploy",
		candidate: revisions[0],
		target: "staging",
		order: 2,
	};
	const resolve = (
		request: { requestId: string; version: number },
		action: "approve" | "deny" = "approve",
	) =>
		resolveOperatorDecision(
			store,
			request.requestId,
			request.version,
			{ action },
			owner,
			() => true,
			now,
		);
	return {
		initial,
		packet,
		merge,
		deploy,
		calls,
		resolve,
		service,
		store: () => store,
		restart() {
			store.close();
			store = FactoryStore.open(dir);
			return service();
		},
		setNow(value: number) {
			now = value;
		},
		change(value: Partial<ForgeInspection>) {
			change = value;
		},
		fail(repo: string) {
			failRepo = repo;
		},
		loseReply() {
			loseReply = true;
		},
	};
}

test("draft_publication_does_not_merge", async (t) => {
	const f = fixture(t);
	const drafts = await f.service().publishDrafts(f.initial.packetId);
	expect(await f.restart().publishDrafts(f.initial.packetId)).toEqual(drafts);
	expect(drafts).toHaveLength(2);
	expect(f.calls).toEqual(["draft:api", "draft:web"]);
	const dashboard = createFactoryDashboard({
		store: f.store(),
		secret: "fixture",
		actor: owner,
		allowsScope: () => true,
	});
	expect(dashboard.snapshot().tasks[0]).toMatchObject({
		packet: { linkedPrs: drafts },
	});
});

test("release_requires_operator_grant", async (t) => {
	const f = fixture(t);
	const service = f.service();
	const pending = service.requestRelease(f.initial.packetId, [f.merge()]);
	await expect(
		service.applyApprovedRelease(pending.requestId),
	).rejects.toThrow();
	expect(() =>
		resolveOperatorDecision(
			f.store(),
			pending.requestId,
			1,
			{ action: "approve" },
			{ id: "owner", role: "project-manager" },
			() => true,
			100,
		),
	).toThrow();
	f.resolve(pending, "deny");
	await expect(
		service.applyApprovedRelease(pending.requestId),
	).rejects.toThrow();
	const expired = service.requestRelease(f.initial.packetId, [f.merge()]);
	f.resolve(expired);
	f.setNow(120);
	await expect(
		service.applyApprovedRelease(expired.requestId),
	).rejects.toThrow();
	expect(f.calls).toEqual([]);
});

test("different_head_base_or_environment_refuses_release", async (t) => {
	const f = fixture(t);
	const service = f.service();
	let packet = f.initial;
	for (const [index, change] of [
		{ headSha: sha("9") },
		{ baseSha: sha("9") },
		{ strictProtection: false },
	].entries()) {
		f.change(change);
		const request = service.requestRelease(packet.packetId, [f.merge()]);
		const stale = service.requestRelease(packet.packetId, [f.merge()]);
		f.resolve(request);
		f.resolve(stale);
		expect((await service.applyApprovedRelease(request.requestId)).status).toBe(
			"stopped",
		);
		if (index < 2) {
			await expect(
				service.applyApprovedRelease(stale.requestId),
			).rejects.toThrow(/stale/i);
			expect(() =>
				service.requestRelease(packet.packetId, [f.merge()]),
			).toThrow(/stale/i);
			expect(
				new ReviewPacketService({ store: f.store() }).buildReviewPacket("task"),
			).toBeNull();
			packet = f.packet(revisions, index + 2);
		}
	}
	expect(f.calls).toEqual([]);
	f.change({});
	const stale = service.requestRelease(packet.packetId, [f.merge()]);
	f.resolve(stale);
	f.packet([{ ...revisions[0], headSha: sha("9") }, revisions[1]], 4);
	await expect(service.applyApprovedRelease(stale.requestId)).rejects.toThrow(
		/stale/i,
	);
	expect(f.calls).toEqual([]);
});

test("deploy_needs_its_own_named_scope", async (t) => {
	const f = fixture(t);
	const service = f.service();
	expect(() =>
		service.requestRelease(f.initial.packetId, [
			f.merge(),
			{ ...f.deploy, target: "production" },
		]),
	).toThrow(/environment/i);
	const request = service.requestRelease(f.initial.packetId, [
		f.merge(),
		f.deploy,
	]);
	expect(request).toMatchObject({
		kind: "release",
		payload: { actions: [f.merge(), f.deploy] },
	});
	f.resolve(request);
	f.change({ environment: "production" });
	const outcome = await service.applyApprovedRelease(request.requestId);
	expect(outcome.status).toBe("partial");
	expect(f.calls).toEqual(["merge:api"]);
});

test("cancelling the parent invalidates an otherwise approved release", async (t) => {
	const f = fixture(t);
	const service = f.service();
	const request = service.requestRelease(f.initial.packetId, [f.merge()]);
	f.resolve(request);
	f.store().setTaskState("task", "cancelled", 110);
	await expect(service.applyApprovedRelease(request.requestId)).rejects.toThrow(
		/stale/i,
	);
	expect(f.calls).toEqual([]);
});

test("partial_release_stops_remaining_actions", async (t) => {
	const f = fixture(t);
	f.fail("web");
	const service = f.service();
	const request = service.requestRelease(f.initial.packetId, [
		f.merge(),
		f.merge(1),
		{ ...f.deploy, order: 3 },
	]);
	f.resolve(request);
	expect(await service.applyApprovedRelease(request.requestId)).toMatchObject({
		status: "partial",
		applied: [{ action: f.merge(), mergedSha: sha("f") }],
	});
	expect((await service.applyApprovedRelease(request.requestId)).status).toBe(
		"partial",
	);
	expect(f.calls).toEqual(["merge:api", "merge:web"]);
	expect(f.store().getTask("task")?.state).toBe("release-partial");
});

test("restart_reconciles_instead_of_replaying_mutation", async (t) => {
	const f = fixture(t);
	f.loseReply();
	const service = f.service();
	const request = service.requestRelease(f.initial.packetId, [
		f.merge(),
		f.merge(1),
	]);
	f.resolve(request);
	expect((await service.applyApprovedRelease(request.requestId)).status).toBe(
		"partial",
	);
	expect(
		(await f.restart().applyApprovedRelease(request.requestId)).applied,
	).toHaveLength(1);
	expect(f.calls).toEqual(["merge:api", "reconcile"]);
});

test("reconciling the final confirmed action completes the approved release", async (t) => {
	const f = fixture(t);
	f.loseReply();
	const service = f.service();
	const request = service.requestRelease(f.initial.packetId, [f.merge()]);
	f.resolve(request);
	expect((await service.applyApprovedRelease(request.requestId)).status).toBe(
		"partial",
	);
	expect(
		(await f.restart().applyApprovedRelease(request.requestId)).status,
	).toBe("released");
	expect(f.calls).toEqual(["merge:api", "reconcile"]);
});

test("a pre-approved alternate request cannot resume a stopped release", async (t) => {
	const f = fixture(t);
	const service = f.service();
	const first = service.requestRelease(f.initial.packetId, [
		f.merge(),
		f.merge(1),
	]);
	const alternate = service.requestRelease(f.initial.packetId, [f.merge(1, 1)]);
	f.resolve(first);
	f.resolve(alternate);
	f.fail("web");
	expect((await service.applyApprovedRelease(first.requestId)).status).toBe(
		"partial",
	);
	await expect(
		service.applyApprovedRelease(alternate.requestId),
	).rejects.toThrow(/fresh.*approval/i);
	expect(f.calls).toEqual(["merge:api", "merge:web"]);
});

test("dashboard lists the exact release scope and requires separate authenticated apply", async (t) => {
	const f = fixture(t);
	f.setNow(Date.now());
	const release = f.service(60_000);
	const handler = createDashboardHandler(
		createFactoryDashboard({
			secret: "fixture",
			store: f.store(),
			release,
			actor: owner,
			allowsScope: () => true,
		}),
	);
	const origin = "http://127.0.0.1:4318";
	const session = await handler(
		new Request(`${origin}/session`, {
			method: "POST",
			headers: { origin },
			body: JSON.stringify({ secret: "fixture" }),
		}),
	);
	const headers = { origin, cookie: session.headers.get("set-cookie") ?? "" };
	const submit = await handler(
		new Request(`${origin}/api/packets/${f.initial.packetId}/release`, {
			method: "POST",
			headers,
			body: JSON.stringify({ actions: [f.merge(), f.deploy] }),
		}),
	);
	expect(submit.status).toBe(201);
	const request = (await submit.json()) as {
		requestId: string;
		version: number;
	};
	const page = await handler(new Request(`${origin}/decisions`, { headers }));
	const html = await page.text();
	expect(html).toContain("staging");
	expect(html).toContain(revisions[0].headSha);
	const apply = `${origin}/api/requests/${request.requestId}/apply-release`;
	expect(
		(await handler(new Request(apply, { method: "POST", headers: { origin } })))
			.status,
	).toBe(401);
	expect(
		(await handler(new Request(apply, { method: "POST", headers }))).status,
	).toBe(409);
	f.resolve(request);
	expect(f.calls).toEqual([]);
	expect(
		(await handler(new Request(apply, { method: "POST", headers }))).status,
	).toBe(200);
});

test("an explicitly approved deployment receives only the verified merged SHA", async (t) => {
	const f = fixture(t);
	const service = f.service();
	const request = service.requestRelease(f.initial.packetId, [
		f.merge(),
		f.deploy,
	]);
	f.resolve(request);
	expect((await service.applyApprovedRelease(request.requestId)).status).toBe(
		"released",
	);
	expect(f.calls).toEqual(["merge:api", `deploy:staging:${sha("f")}`]);
});
