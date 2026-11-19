import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFactoryDashboard } from "../extensions/eregion/factory/dashboard.js";
import { createReviewPacketService } from "../extensions/eregion/factory/review-packet.js";
import { createVerificationService } from "../extensions/eregion/factory/verification.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";

const dirs: string[] = [];
const stores: FactoryStore[] = [];
const revisions = [
	{ repoId: "frontend", headSha: "a".repeat(40), baseSha: "b".repeat(40) },
	{ repoId: "backend", headSha: "c".repeat(40), baseSha: "d".repeat(40) },
];

function fixture(result: "passed" | "failed" = "passed") {
	const dir = mkdtempSync(join(tmpdir(), "factory-review-packet-"));
	dirs.push(dir);
	const store = FactoryStore.open(join(dir, "state"));
	stores.push(store);
	const task = store.submitTask(
		{
			id: "task",
			projectId: "alpha",
			title: "Ship the contract",
			request: "Coordinate frontend and backend",
			source: { kind: "manual", externalId: "review" },
			state: "running",
			createdAt: 1,
			version: 1,
			charterVersion: 1,
			repoPlan: {
				jobs: revisions.map(({ repoId }) => ({
					repoId,
					request: `Update ${repoId}`,
					dependsOn: [],
				})),
				acceptance: {
					scenario: "The frontend renders the backend contract response",
					repoIds: ["frontend", "backend"],
				},
			},
		},
		1,
	);
	const verification = createVerificationService({
		store,
		now: () => 100,
		recipes: {
			"frontend-backend": async (candidateSet) => ({
				type: "integration-test",
				result,
				commands: ["bun test integration"],
				startedAt: 10,
				completedAt: 20,
				scenario: "The frontend renders the backend contract response",
				revisions: candidateSet,
				provenance: { sandboxId: "verify-1", realComponents: true },
				artifactIds: [],
			}),
			observed: async (candidateSet) => ({
				type: "observed-run",
				result: "passed",
				commands: ["operator-observed-browser-run"],
				startedAt: 10,
				completedAt: 20,
				scenario: "The frontend renders the backend contract response",
				revisions: candidateSet,
				provenance: {
					sandboxId: "verify-2",
					realComponents: true,
					visualArtifactId: 7,
				},
				artifactIds: [7],
			}),
			mocked: async (candidateSet) => ({
				type: "observed-run",
				result: "passed",
				commands: ["pretend-browser"],
				startedAt: 10,
				completedAt: 20,
				scenario: "The frontend renders the backend contract response",
				revisions: candidateSet,
				provenance: { sandboxId: "verify-3", realComponents: false },
				artifactIds: [],
			}),
		},
	});
	return {
		store,
		task,
		verification,
		packets: createReviewPacketService({ store, now: () => 101 }),
	};
}

afterEach(() => {
	for (const store of stores.splice(0)) store.close();
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

test("all_child_checks_green_but_integration_fails", async () => {
	const f = fixture("failed");
	const evidence = await f.verification.verifyCandidateSet(
		f.task.id,
		revisions,
		"frontend-backend",
	);
	expect(evidence.result).toBe("failed");
	expect(f.packets.buildReviewPacket(f.task.id)).toBeNull();
	expect(f.store.getTask(f.task.id)?.state).toBe("blocked");
});

test("passing_integration_binds_all_revisions", async () => {
	const f = fixture();
	const evidence = await f.verification.verifyCandidateSet(
		f.task.id,
		revisions,
		"frontend-backend",
	);
	const packet = f.packets.buildReviewPacket(f.task.id);
	expect(evidence.revisions).toEqual(revisions);
	expect(packet).toMatchObject({
		candidateSet: revisions,
		acceptance: f.task.repoPlan?.acceptance,
		evidence: expect.objectContaining({ result: "passed", revisions }),
	});
});

test("mocked_or_unbound_visual_proof_is_rejected", async () => {
	const f = fixture();
	await expect(
		f.verification.verifyCandidateSet(f.task.id, revisions, "mocked"),
	).rejects.toThrow(/real components|provenance/i);
	expect(f.packets.buildReviewPacket(f.task.id)).toBeNull();
});

test("observed_real_components_can_be_reviewed", async () => {
	const f = fixture();
	await f.verification.verifyCandidateSet(f.task.id, revisions, "observed");
	expect(f.packets.buildReviewPacket(f.task.id)).toMatchObject({
		evidence: expect.objectContaining({ type: "observed-run" }),
	});
});

test("pending_review_holds_evidence_from_retention", async () => {
	const f = fixture();
	await f.verification.verifyCandidateSet(
		f.task.id,
		revisions,
		"frontend-backend",
	);
	const packet = f.packets.buildReviewPacket(f.task.id);
	if (!packet) throw new Error("Expected review packet");
	expect(f.store.reviewEvidenceHold(packet.packetId)).toBe(true);
});

test("review_ready_packet_displays_bound_revisions", async () => {
	const f = fixture();
	await f.verification.verifyCandidateSet(
		f.task.id,
		revisions,
		"frontend-backend",
	);
	const packet = f.packets.buildReviewPacket(f.task.id);
	if (!packet) throw new Error("Expected review packet");
	const dashboard = createFactoryDashboard({
		secret: "secret",
		store: f.store,
		actor: { id: "owner", role: "operator" },
		allowsScope: () => true,
	});
	expect(dashboard.snapshot().tasks[0]).toMatchObject({
		packet: { packetId: packet.packetId, candidateSet: revisions },
	});
});

test("changing_one_candidate_revision_makes_prior_evidence_stale", async () => {
	const f = fixture();
	await f.verification.verifyCandidateSet(
		f.task.id,
		revisions,
		"frontend-backend",
	);
	expect(f.packets.buildReviewPacket(f.task.id)?.version).toBe(1);
	const changed = [{ ...revisions[0], headSha: "e".repeat(40) }, revisions[1]];
	await f.verification.verifyCandidateSet(
		f.task.id,
		changed,
		"frontend-backend",
	);
	const packet = f.packets.buildReviewPacket(f.task.id);
	expect(packet?.candidateSet).toEqual(changed);
	expect(packet?.version).toBe(2);
});
