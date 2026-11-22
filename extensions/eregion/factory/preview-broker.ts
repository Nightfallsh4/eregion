import { randomBytes, randomUUID } from "node:crypto";
import type { AuthenticatedActor, ReviewPacket } from "./contracts.js";
import { STATIC_WEB_RECIPE } from "./project-recipes.js";
import {
	loadStaticBundle,
	packStaticPreview,
	PREVIEW_RECIPE_DIGEST,
	previewDigest,
} from "./preview-recipes.js";
import type { FactoryStore } from "./store.js";

export type PreviewState =
	| "preparing"
	| "ready"
	| "running"
	| "stopped"
	| "expired"
	| "blocked";
export interface PreviewRecord {
	previewId: string;
	packetId: string;
	packetVersion: number;
	packetDigest: string;
	candidateSet: ReviewPacket["candidateSet"];
	recipeId: string;
	recipeDigest: string;
	artifactDigest?: string;
	state: PreviewState;
	expiresAt?: number;
	blocker?: string;
}
export type PreviewView = Pick<
	PreviewRecord,
	"previewId" | "state" | "expiresAt" | "blocker"
>;
export interface PreviewLaunch {
	previewId: string;
	url: string;
	expiresAt: number;
}
export const PREVIEW_IDLE_MS = 30 * 60_000;
export const PREVIEW_CAPACITY = 2;
const MAX_SESSION_MS = 2 * 60 * 60_000;
const token = () => randomBytes(32).toString("base64url");
const packetDigest = (packet: ReviewPacket) =>
	previewDigest(
		JSON.stringify([
			packet.packetId,
			packet.taskId,
			packet.version,
			packet.recipe,
			packet.candidateSet,
			packet.evidence,
		]),
	);

/** Static artifacts are data only; there is no candidate process or proxy to adopt. */
export class PreviewBroker {
	readonly #building = new Map<string, Promise<PreviewRecord>>();
	readonly #sessions = new Map<
		string,
		{
			access?: string;
			idle: number;
			lastAccess: number;
			deadline: number;
			launchBy: number;
			files: Map<string, Buffer>;
		}
	>();
	readonly #grants = new Map<string, { id: string; until: number }>();
	constructor(
		private readonly options: {
			store: FactoryStore;
			operatorId: string;
			origin: (previewId: string) => string;
			currentPacket(id: string): ReviewPacket | undefined;
			withSnapshot<T>(
				packet: ReviewPacket,
				use: (checkout: string) => T | Promise<T>,
			): Promise<T>;
			build(checkout: string, packet: ReviewPacket): Promise<Buffer>;
			toolchainDigest: string;
			limits?: () => { capacity: number; idleMs: number };
			signal?: AbortSignal;
			now?: () => number;
			readOnly?: () => boolean;
		},
	) {
		if (!options.readOnly?.()) this.recoverSessions();
	}
	recoverSessions(): void {
		const { store } = this.options;
		for (const row of store.previews())
			if (row.state === "running")
				store.savePreview({
					...row,
					state: "stopped",
					expiresAt: undefined,
				});
	}
	private limits() {
		return (
			this.options.limits?.() ?? {
				capacity: PREVIEW_CAPACITY,
				idleMs: PREVIEW_IDLE_MS,
			}
		);
	}
	private now() {
		return (this.options.now ?? Date.now)();
	}
	private recipeDigest(recipeId: string) {
		return previewDigest(
			JSON.stringify([
				recipeId === STATIC_WEB_RECIPE ? PREVIEW_RECIPE_DIGEST : recipeId,
				this.options.toolchainDigest,
			]),
		);
	}
	private current(row: PreviewRecord): ReviewPacket | undefined {
		const packet = this.packetFor(row.packetId);
		return packet &&
			packetDigest(packet) === row.packetDigest &&
			row.recipeDigest === this.recipeDigest(row.recipeId)
			? packet
			: undefined;
	}
	private packetFor(id: string) {
		const packet = this.options.currentPacket(id);
		return packet?.evidence.result === "passed" &&
			packet.evidence.provenance.realComponents &&
			packet.childQualityResults.length === packet.candidateSet.length &&
			packet.childQualityResults.every((check) => check.state === "completed")
			? packet
			: undefined;
	}
	view(packetId: string): PreviewView | undefined {
		const row = this.options.store
			.previews(packetId)
			.filter((r) => r.recipeDigest === this.recipeDigest(STATIC_WEB_RECIPE))
			.at(-1);
		if (row)
			return {
				previewId: row.previewId,
				state: row.state,
				expiresAt: row.expiresAt,
				blocker: row.blocker,
			};
	}
	preparePreview(packetId: string, recipeId: string): Promise<PreviewRecord> {
		const key = JSON.stringify([packetId, recipeId]);
		const prior = this.#building.get(key);
		if (prior) return prior;
		const operation = this.prepare(packetId, recipeId).finally(() =>
			this.#building.delete(key),
		);
		this.#building.set(key, operation);
		return operation;
	}
	private async prepare(
		packetId: string,
		recipeId: string,
	): Promise<PreviewRecord> {
		const { store } = this.options;
		const packet = this.packetFor(packetId);
		const digest = packet ? packetDigest(packet) : "";
		const recipeDigest = this.recipeDigest(recipeId);
		const prior = store
			.previews(packetId)
			.find(
				(r) => r.packetDigest === digest && r.recipeDigest === recipeDigest,
			);
		if (prior && prior.state !== "preparing") return prior;
		const row: PreviewRecord = prior ?? {
			previewId: randomUUID(),
			packetId,
			packetVersion: packet?.version ?? 0,
			packetDigest: digest,
			candidateSet: packet?.candidateSet ?? [],
			recipeId,
			recipeDigest,
			state: "preparing",
		};
		if (
			!packet ||
			recipeId !== STATIC_WEB_RECIPE ||
			packet.candidateSet.length !== 1
		) {
			const blocked: PreviewRecord = {
				...row,
				state: "blocked",
				blocker: !packet
					? "Current passing review evidence is required"
					: "No compatible static preview recipe",
			};
			store.savePreview(blocked);
			return blocked;
		}
		store.savePreview(row);
		try {
			const bytes = await this.options.withSnapshot(
				packet,
				async (checkout) => {
					const expected = packStaticPreview(checkout);
					const actual = await this.options.build(checkout, packet);
					if (!actual.equals(expected))
						throw new Error(
							"Pinned preview toolchain returned different bytes",
						);
					return actual;
				},
			);
			if (!this.current(row)) throw new Error("Stale preview packet");
			const ready: PreviewRecord = {
				...row,
				state: "ready",
				artifactDigest: previewDigest(bytes),
			};
			store.finishPreview(ready, bytes);
			return ready;
		} catch (error) {
			if (this.options.signal?.aborted) throw error;
			const blocked: PreviewRecord = {
				...row,
				state: "blocked",
				blocker:
					error instanceof Error &&
					[
						"Preview artifact quota exceeded",
						"Pinned preview toolchain failed; check the offline recipe image",
					].includes(error.message)
						? error.message
						: "Exact candidate is no longer current, or it does not contain a supported bounded static bundle",
			};
			store.savePreview(blocked);
			return blocked;
		}
	}
	async openPreview(
		actor: AuthenticatedActor,
		input: { previewId: string; packetVersion: number; packetId?: string },
	): Promise<PreviewLaunch> {
		if (actor.role !== "operator" || actor.id !== this.options.operatorId)
			throw new Error("Operator authentication required");
		const { store } = this.options;
		const row = store.getPreview(input.previewId),
			packet = row && this.current(row);
		if (
			!row?.artifactDigest ||
			!packet ||
			(input.packetId !== undefined && input.packetId !== row.packetId) ||
			input.packetVersion !== row.packetVersion ||
			row.recipeId !== STATIC_WEB_RECIPE ||
			!["ready", "stopped", "running", "expired"].includes(row.state)
		)
			throw new Error("Preview is stale or unavailable");
		// Check the actual current candidate, not just the last stored packet.
		await this.options.withSnapshot(packet, () => undefined);
		if (!this.current(row)) throw new Error("Preview is stale or unavailable");
		const bytes = store.previewBundle(row.previewId);
		if (!bytes) throw new Error("Preview artifact expired");
		const files = loadStaticBundle(bytes, row.artifactDigest);
		this.sweep();
		const { capacity, idleMs } = this.limits();
		if (!this.#sessions.has(row.previewId) && this.#sessions.size >= capacity)
			throw new Error(
				capacity === 2
					? "Two previews are already open; stop one and retry"
					: "Preview capacity reached; stop one and retry",
			);
		this.revoke(row.previewId);
		const now = this.now(),
			grant = token(),
			expiresAt = now + idleMs,
			launchBy = now + 60_000;
		this.#sessions.set(row.previewId, {
			idle: expiresAt,
			lastAccess: now,
			deadline: now + MAX_SESSION_MS,
			launchBy,
			files,
		});
		this.#grants.set(previewDigest(grant), {
			id: row.previewId,
			until: launchBy,
		});
		store.savePreview({ ...row, state: "running", expiresAt });
		return {
			previewId: row.previewId,
			url: `${this.options.origin(row.previewId)}/launch/${row.previewId}?grant=${grant}`,
			expiresAt,
		};
	}
	consumeGrant(id: string, grant: string): string | undefined {
		const key = previewDigest(grant),
			binding = this.#grants.get(key);
		if (binding?.id !== id) return;
		this.#grants.delete(key);
		const session = this.session(id);
		if (!session || binding.until <= this.now()) return;
		const access = token();
		session.access = previewDigest(access);
		return access;
	}
	private session(id: string) {
		const session = this.#sessions.get(id),
			row = this.options.store.getPreview(id);
		if (
			!row ||
			row.state !== "running" ||
			!session ||
			session.lastAccess + this.limits().idleMs <= this.now() ||
			session.deadline <= this.now() ||
			(!session.access && session.launchBy <= this.now()) ||
			!this.current(row)
		)
			return;
		return session;
	}
	asset(id: string, credential: string, path: string): Buffer | undefined {
		const session = this.session(id);
		if (!session || session.access !== previewDigest(credential)) return;
		const bytes = session.files.get(path);
		if (bytes) {
			session.lastAccess = this.now();
			const next = Math.min(
				session.lastAccess + this.limits().idleMs,
				session.deadline,
			);
			// Persist in coarse increments so a page of assets is not a write storm.
			if (
				Math.abs(next - session.idle) >= Math.min(60_000, this.limits().idleMs)
			) {
				session.idle = next;
				const row = this.options.store.getPreview(id);
				if (row) this.options.store.savePreview({ ...row, expiresAt: next });
			}
		}
		return bytes;
	}
	async stopPreview(previewId: string): Promise<void> {
		this.revoke(previewId);
		const row = this.options.store.getPreview(previewId);
		if (row?.state === "running" || row?.state === "ready")
			this.options.store.savePreview({
				...row,
				state: "stopped",
				expiresAt: undefined,
			});
	}
	private revoke(id: string) {
		this.#sessions.delete(id);
		for (const [key, grant] of this.#grants)
			if (grant.id === id) this.#grants.delete(key);
	}
	sweep(): void {
		const { store } = this.options;
		for (const [id, grant] of this.#grants)
			if (grant.until <= this.now()) this.#grants.delete(id);
		for (const row of store.previews()) {
			if (row.state === "blocked" || row.state === "preparing") continue;
			if (!this.current(row)) {
				this.revoke(row.previewId);
				if (row.artifactDigest || row.state !== "expired")
					store.expirePreview({
						...row,
						artifactDigest: undefined,
						state: "expired",
						expiresAt: undefined,
						blocker: "Review evidence is no longer current",
					});
			} else if (row.state === "running" && !this.session(row.previewId)) {
				this.revoke(row.previewId);
				store.savePreview({ ...row, state: "expired", expiresAt: undefined });
			}
		}
	}
	close(): void {
		for (const id of this.#sessions.keys()) {
			if (this.options.readOnly?.()) this.revoke(id);
			else void this.stopPreview(id);
		}
	}
}
