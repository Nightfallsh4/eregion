import { expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReviewPacket } from "../extensions/eregion/factory/contracts.js";
import {
	PREVIEW_IDLE_MS,
	PreviewBroker,
} from "../extensions/eregion/factory/preview-broker.js";
import { packStaticPreview } from "../extensions/eregion/factory/preview-recipes.js";
import { STATIC_WEB_RECIPE } from "../extensions/eregion/factory/project-recipes.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";

export const owner = { id: "owner", role: "operator" } as const;
export const origin = "http://localhost:4321";
export const grantOf = (url: string) =>
	new URL(url).searchParams.get("grant") ?? "";
export function previewFixture() {
	const root = mkdtempSync(join(tmpdir(), "preview-broker-"));
	const checkout = join(root, "snapshot");
	mkdirSync(join(checkout, "public"), { recursive: true });
	writeFileSync(
		join(checkout, "public", "index.html"),
		"<!doctype html><script src='./app.js'></script><button>Exact candidate</button>",
	);
	writeFileSync(
		join(checkout, "public", "app.js"),
		"document.querySelector('button').onclick = () => document.body.dataset.clicked = 'yes';",
	);
	writeFileSync(join(checkout, "private.txt"), "COORDINATOR_SECRET");
	const state = join(root, "state");
	let store = FactoryStore.open(state),
		time = 10,
		valid = true;
	const candidates = [
		{ repoId: "web", headSha: "a".repeat(40), baseSha: "b".repeat(40) },
	];
	const packet: ReviewPacket = {
		packetId: "packet",
		taskId: "task",
		version: 1,
		candidateSet: candidates,
		childQualityResults: [{ repoId: "web", state: "completed" }],
		acceptance: { scenario: "static", repoIds: ["web"] },
		evidence: {
			type: "integration-test",
			result: "passed",
			commands: ["check-static-web"],
			startedAt: 1,
			completedAt: 2,
			scenario: "static",
			revisions: candidates,
			provenance: { sandboxId: "fixture", realComponents: true },
			artifactIds: [1],
		},
		linkedPrs: [],
		rolloutNotes: [],
		recoveryNotes: [],
		createdAt: 3,
	};
	const packets = [
		packet,
		...[2, 3].map((n) => ({ ...packet, packetId: `packet-${n}` })),
	];
	const make = (toolchainDigest = "fixture-image-v1") =>
		new PreviewBroker({
			store,
			operatorId: owner.id,
			origin: () => origin,
			currentPacket: (id) =>
				valid ? packets.find((p) => p.packetId === id) : undefined,
			toolchainDigest,
			async withSnapshot(p, use) {
				if (p.candidateSet[0].headSha !== "a".repeat(40))
					throw new Error("Snapshot changed");
				return use(checkout);
			},
			async build(path) {
				return packStaticPreview(path);
			},
			now: () => time,
		});
	let broker = make();
	return {
		root,
		checkout,
		packet,
		get broker() {
			return broker;
		},
		get store() {
			return store;
		},
		prepare: () => broker.preparePreview(packet.packetId, STATIC_WEB_RECIPE),
		invalidate() {
			valid = false;
		},
		advance(ms: number) {
			time += ms;
		},
		restart(toolchainDigest?: string) {
			store.close();
			store = FactoryStore.open(state);
			broker = make(toolchainDigest);
		},
		close() {
			store.close();
			rmSync(root, { recursive: true, force: true });
		},
	};
}
async function fixture(
	body: (f: ReturnType<typeof previewFixture>) => Promise<void>,
) {
	const f = previewFixture();
	try {
		await body(f);
	} finally {
		f.close();
	}
}

test("preview_serves_exact_verified_candidate", () =>
	fixture(async (f) => {
		const preview = await f.prepare();
		expect(preview.state).toBe("ready");
		expect(preview.candidateSet).toEqual(f.packet.candidateSet);
		const launch = await f.broker.openPreview(owner, {
			previewId: preview.previewId,
			packetVersion: 1,
		});
		const access = f.broker.consumeGrant(
			preview.previewId,
			grantOf(launch.url),
		);
		expect(access).toBeTruthy();
		expect(
			f.broker.asset(preview.previewId, access ?? "", "index.html")?.toString(),
		).toContain("Exact candidate");
		expect(
			f.broker.asset(preview.previewId, access ?? "", "private.txt"),
		).toBeUndefined();
	}));
test("stale_packet_cannot_open_new_preview", () =>
	fixture(async (f) => {
		const preview = await f.prepare();
		const open = () =>
			f.broker.openPreview(owner, {
				previewId: preview.previewId,
				packetVersion: 1,
			});
		f.packet.version = 2;
		await expect(open()).rejects.toThrow(/stale/);
		f.broker.sweep();
		expect(f.store.previewBundle(preview.previewId)).toBeUndefined();
	}));
test("restart_reopens_same_artifact", () =>
	fixture(async (f) => {
		const preview = await f.prepare();
		const open = () =>
			f.broker.openPreview(owner, {
				previewId: preview.previewId,
				packetVersion: 1,
			});
		const first = await open();
		f.restart();
		expect(f.broker.view(f.packet.packetId)?.state).toBe("stopped");
		expect(
			f.broker.consumeGrant(preview.previewId, grantOf(first.url)),
		).toBeUndefined();
		await open();
		expect((await f.prepare()).artifactDigest).toBe(preview.artifactDigest);
	}));
test("unverified_process_never_adopted; failed checks and expired evidence block", () =>
	fixture(async (f) => {
		f.packet.evidence.result = "failed";
		expect((await f.prepare()).state).toBe("blocked");
		f.packet.evidence.result = "passed";
		const row = await f.prepare();
		expect(row.state).toBe("ready");
		f.store.savePreview({ ...row, state: "running" });
		f.restart();
		expect(
			f.broker.asset(row.previewId, "unknown", "index.html"),
		).toBeUndefined();
		f.invalidate();
		await expect(
			f.broker.openPreview(owner, {
				previewId: row.previewId,
				packetVersion: 1,
			}),
		).rejects.toThrow();
	}));
test("preview_runtime_has_no_factory_credentials_or_cross_project_mount", () =>
	fixture(async (f) => {
		symlinkSync(
			join(f.checkout, "private.txt"),
			join(f.checkout, "public", "invalid.js"),
		);
		expect((await f.prepare()).state).toBe("blocked");
		expect(
			f.store.previews().every((row) => !f.store.previewBundle(row.previewId)),
		).toBe(true);
	}));
test("unused grants expire and release the bounded preview slots", () =>
	fixture(async (f) => {
		const rows = await Promise.all(
			["packet", "packet-2", "packet-3"].map((id) =>
				f.broker.preparePreview(id, STATIC_WEB_RECIPE),
			),
		);
		const open = (at: number) =>
			f.broker.openPreview(owner, {
				previewId: rows[at].previewId,
				packetVersion: 1,
			});
		const first = await open(0);
		const second = await open(1);
		expect(
			f.broker.consumeGrant(rows[1].previewId, grantOf(second.url)),
		).toBeTruthy();
		await expect(open(2)).rejects.toThrow(/Two previews/);
		f.advance(60_001);
		f.broker.sweep();
		expect(
			f.broker.consumeGrant(rows[0].previewId, grantOf(first.url)),
		).toBeUndefined();
		expect(f.broker.view("packet")?.state).toBe("expired");
		expect(f.broker.view("packet-2")?.state).toBe("running");
		expect((await open(2)).previewId).toBe(rows[2].previewId);
	}));
test("a changed pinned toolchain does not reuse a prior recipe artifact", () =>
	fixture(async (f) => {
		const old = await f.prepare();
		f.restart("fixture-image-v2");
		await expect(
			f.broker.openPreview(owner, {
				previewId: old.previewId,
				packetVersion: 1,
			}),
		).rejects.toThrow(/stale/);
		f.broker.sweep();
		expect(f.store.previewBundle(old.previewId)).toBeUndefined();
		const prepared = await f.prepare();
		expect(prepared.recipeDigest).not.toBe(old.recipeDigest);
		expect(prepared.artifactDigest).toBe(old.artifactDigest);
	}));
test("idle previews stop but retain a pending packet's artifact", () =>
	fixture(async (f) => {
		const row = await f.prepare();
		const { url } = await f.broker.openPreview(owner, {
			previewId: row.previewId,
			packetVersion: 1,
		});
		const access = f.broker.consumeGrant(row.previewId, grantOf(url));
		expect(access).toBeTruthy();
		f.advance(PREVIEW_IDLE_MS + 1);
		f.broker.sweep();
		expect(
			f.broker.asset(row.previewId, access ?? "", "index.html"),
		).toBeUndefined();
		expect(f.broker.view(f.packet.packetId)?.state).toBe("expired");
		expect(f.store.previewBundle(row.previewId)).toBeDefined();
	}));
