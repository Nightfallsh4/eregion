import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readBoundedBytes } from "./files.js";
import { isProtectedUpdatePath } from "./update-package.js";
import type { CandidateSnapshot } from "./worktrees.js";
import type {
	RecipeBinding,
	ReleaseManifest,
	ReviewPacket,
	UpdateCandidate,
} from "./contracts.js";
import {
	FACTORY_SCHEMA,
	assertPrivate,
	candidateSetDigest,
	type FactoryStore,
} from "./store.js";

const sha256 = /^[a-f0-9]{64}$/;
const gitObject = /^[a-f0-9]{40,64}$/;
const opaqueId = /^[a-zA-Z0-9._:-]{1,256}$/;

export interface TrustedInstallation {
	installationId: string;
	projectId: string;
	repoId: string;
	buildRecipe: RecipeBinding;
	activeRelease: ReleaseManifest;
	/** Images built or pre-staged by the owner recipe, never worker supplied names. */
	approvedWorkerImageIds: readonly string[];
}

export interface TrustedBuildOutput {
	artifact: Uint8Array;
	manifest: ReleaseManifest;
}

export interface TrustedUpdateBuilder {
	(
		input: Readonly<{
			packet: ReviewPacket;
			candidateSetDigest: string;
			installation: TrustedInstallation;
			/** Owner-only scratch directory; this is never an active release root. */
			outputDirectory: string;
			snapshot?: CandidateSnapshot;
		}>,
	): Promise<TrustedBuildOutput>;
}

export interface UpdateBuildServiceOptions {
	store: FactoryStore;
	installations: readonly TrustedInstallation[];
	trustedBuild: TrustedUpdateBuilder;
	/** Production enrollment must provide a sandboxed, owner-pinned packager. */
	withSnapshot?: <T>(
		packet: ReviewPacket,
		use: (snapshot: CandidateSnapshot) => Promise<T>,
	) => Promise<T>;
	now?: () => number;
}

function digest(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

function validManifest(manifest: ReleaseManifest): boolean {
	return (
		opaqueId.test(manifest.releaseId) &&
		opaqueId.test(manifest.baseReleaseId) &&
		sha256.test(manifest.coordinatorPackageDigest) &&
		gitObject.test(manifest.localSourceCommit) &&
		gitObject.test(manifest.localSourceTree) &&
		Number.isSafeInteger(manifest.schema.minimum) &&
		Number.isSafeInteger(manifest.schema.maximum) &&
		manifest.schema.minimum >= 0 &&
		manifest.schema.minimum <= manifest.schema.maximum &&
		opaqueId.test(manifest.checkpointCompatibility) &&
		opaqueId.test(manifest.invocationCompatibility) &&
		Array.isArray(manifest.workerImageIds) &&
		manifest.workerImageIds.length <= 100 &&
		new Set(manifest.workerImageIds).size === manifest.workerImageIds.length &&
		manifest.workerImageIds.every((image) => opaqueId.test(image))
	);
}

/**
 * Owner-controlled staging of a review-bound self-update package. The worker
 * never selects a packaging command, output destination, release baseline or
 * image identity; it can only contribute the already verified packet.
 */
export class UpdateBuildService {
	private readonly installations = new Map<string, TrustedInstallation>();
	private readonly root: string;

	constructor(private readonly options: UpdateBuildServiceOptions) {
		for (const installation of options.installations) {
			if (
				this.installations.has(installation.installationId) ||
				!opaqueId.test(installation.installationId) ||
				!opaqueId.test(installation.projectId) ||
				!opaqueId.test(installation.repoId) ||
				!sha256.test(installation.buildRecipe.digest) ||
				!validManifest(installation.activeRelease) ||
				!new Set(installation.approvedWorkerImageIds).size ||
				!installation.approvedWorkerImageIds.every((image) =>
					opaqueId.test(image),
				)
			)
				throw new Error("Invalid trusted self-update installation");
			this.installations.set(installation.installationId, {
				...installation,
				approvedWorkerImageIds: [...installation.approvedWorkerImageIds],
				activeRelease: {
					...installation.activeRelease,
					workerImageIds: [...installation.activeRelease.workerImageIds],
				},
			});
		}
		this.root = join(options.store.stateDir, "update-quarantine");
		mkdirSync(this.root, { recursive: true, mode: 0o700 });
		assertPrivate(this.root, "directory");
	}

	installationIds(): string[] {
		return [...this.installations.keys()];
	}
	installationFor(id: string): TrustedInstallation | undefined {
		const value = this.installations.get(id);
		return value && structuredClone(value);
	}

	private installation(id: string): TrustedInstallation {
		const installation = this.installations.get(id);
		if (!installation) throw new Error("Unknown trusted update installation");
		return installation;
	}

	private packet(input: {
		packetId: string;
		packetVersion: number;
		targetInstallationId: string;
	}): { packet: ReviewPacket; installation: TrustedInstallation } {
		const packet = this.options.store.getReviewPacket(input.packetId);
		const task = packet && this.options.store.getTask(packet.taskId);
		const installation = this.installation(input.targetInstallationId);
		if (
			!packet ||
			packet.version !== input.packetVersion ||
			!task?.selfUpdate ||
			task.selfUpdate.targetInstallationId !== input.targetInstallationId ||
			task.projectId !== installation.projectId ||
			!packet.evidence.provenance.realComponents ||
			(this.options.withSnapshot &&
				(!packet.recipe || packet.evidence.exitCode !== 0)) ||
			!this.options.store.isCurrentReviewPacket(packet)
		)
			throw new Error("A current verified self-update packet is required");
		if (
			packet.candidateSet.length !== 1 ||
			packet.candidateSet[0].repoId !== installation.repoId ||
			(task.selfUpdate.baseReleaseId &&
				task.selfUpdate.baseReleaseId !==
					installation.activeRelease.releaseId) ||
			packet.candidateSet[0].baseSha !==
				installation.activeRelease.localSourceCommit
		)
			throw new Error("Candidate does not use the installed source base");
		return { packet, installation };
	}

	private validate(
		manifest: ReleaseManifest,
		artifactDigest: string,
		packet: ReviewPacket,
		installation: TrustedInstallation,
	): void {
		if (!validManifest(manifest))
			throw new Error("Invalid trusted release manifest");
		const [candidate] = packet.candidateSet;
		if (manifest.coordinatorPackageDigest !== artifactDigest)
			throw new Error("Package digest does not match trusted manifest");
		if (
			manifest.baseReleaseId !== installation.activeRelease.releaseId ||
			manifest.localSourceCommit !== candidate.headSha
		)
			throw new Error("Release manifest does not bind the verified snapshot");
		if (
			manifest.schema.minimum > FACTORY_SCHEMA ||
			manifest.schema.maximum < FACTORY_SCHEMA
		)
			throw new Error("Release manifest does not support the installed schema");
		if (
			manifest.checkpointCompatibility !==
				installation.activeRelease.checkpointCompatibility ||
			manifest.invocationCompatibility !==
				installation.activeRelease.invocationCompatibility
		)
			throw new Error(
				"Checkpoint or invocation compatibility is not preserved",
			);
		if (
			!manifest.workerImageIds.every((image) =>
				installation.approvedWorkerImageIds.includes(image),
			) ||
			!installation.activeRelease.workerImageIds.every((image) =>
				manifest.workerImageIds.includes(image),
			)
		)
			throw new Error(
				"Worker image binding is not owner-approved or loses parked work",
			);
	}

	validateCandidate(candidate: UpdateCandidate): void {
		const { packet, installation } = this.packet(candidate);
		if (
			!/^[a-f0-9-]{36}$/.test(candidate.candidateId) ||
			candidate.artifactPath !==
				join(this.root, candidate.candidateId, "package.tar") ||
			candidate.baseReleaseId !== installation.activeRelease.releaseId ||
			candidate.buildRecipeDigest !== installation.buildRecipe.digest ||
			candidateSetDigest(packet.candidateSet) !== candidate.candidateSetDigest
		)
			throw new Error("Stale candidate binding");
		assertPrivate(candidate.artifactPath, "file");
		const actual = digest(
			readBoundedBytes(candidate.artifactPath, 128 * 1024 * 1024),
		);
		if (actual !== candidate.artifactDigest)
			throw new Error("Exact update package changed");
		this.validate(candidate.manifest, actual, packet, installation);
	}

	async stageUpdate(input: {
		packetId: string;
		packetVersion: number;
		targetInstallationId: string;
	}): Promise<UpdateCandidate> {
		if (
			typeof input.packetId !== "string" ||
			!Number.isSafeInteger(input.packetVersion) ||
			input.packetVersion < 1 ||
			typeof input.targetInstallationId !== "string"
		)
			throw new Error("Invalid update staging request");
		const { packet, installation } = this.packet(input);
		const task = this.options.store.getTask(packet.taskId)!;
		const prior = this.options.store
			.updateCandidates(input.targetInstallationId)
			.find(
				(entry) =>
					entry.packetId === packet.packetId &&
					entry.buildRecipeDigest === installation.buildRecipe.digest,
			);
		if (prior) {
			this.validateCandidate(prior);
			return prior;
		}
		const candidateId = randomUUID();
		const directory = join(this.root, candidateId);
		mkdirSync(directory, { mode: 0o700 });
		try {
			const build = async (snapshot?: CandidateSnapshot) => {
				if (
					snapshot &&
					(candidateSetDigest([snapshot.revision]) !==
						candidateSetDigest(packet.candidateSet) ||
						!snapshot.sourceTree)
				)
					throw new Error("Packaging snapshot does not match review evidence");
				if (snapshot?.changedPaths.some(isProtectedUpdatePath))
					throw new Error(
						"Trust-root changes require an owner-controlled host upgrade",
					);
				const output = await this.options.trustedBuild({
					packet: structuredClone(packet),
					candidateSetDigest: candidateSetDigest(packet.candidateSet),
					installation: structuredClone(installation),
					outputDirectory: directory,
					snapshot,
				});
				if (snapshot && output.manifest.localSourceTree !== snapshot.sourceTree)
					throw new Error("Packager did not bind the exact source tree");
				return output;
			};
			const output = this.options.withSnapshot
				? await this.options.withSnapshot(packet, build)
				: await build();
			if (
				!output ||
				!(output.artifact instanceof Uint8Array) ||
				!output.artifact.byteLength ||
				output.artifact.byteLength > 128 * 1024 * 1024
			)
				throw new Error("Trusted packager produced an invalid artifact");
			const artifactDigest = digest(output.artifact);
			this.validate(output.manifest, artifactDigest, packet, installation);
			// Recheck after the trusted build: no changed packet may inherit its output.
			const current = this.packet(input).packet;
			if (
				current.packetId !== packet.packetId ||
				candidateSetDigest(current.candidateSet) !==
					candidateSetDigest(packet.candidateSet) ||
				this.options.store.getTask(task.id)?.selfUpdate
					?.targetInstallationId !== input.targetInstallationId
			)
				throw new Error("Verified update packet changed during packaging");
			const artifactPath = join(directory, "package.tar");
			writeFileSync(artifactPath, output.artifact, { mode: 0o600, flag: "wx" });
			const candidate: UpdateCandidate = {
				candidateId,
				status: "staged",
				packetId: packet.packetId,
				packetVersion: packet.version,
				taskId: task.id,
				targetInstallationId: installation.installationId,
				candidateSetDigest: candidateSetDigest(packet.candidateSet),
				artifactDigest,
				artifactPath,
				buildRecipeDigest: installation.buildRecipe.digest,
				baseReleaseId: installation.activeRelease.releaseId,
				currentReleaseId: installation.activeRelease.releaseId,
				manifest: structuredClone(output.manifest),
				verifiedAt: (this.options.now ?? Date.now)(),
				verificationRecipeDigest: packet.recipe?.digest,
				provenance: packet.evidence.provenance,
			};
			return this.options.store.saveUpdateCandidate(candidate);
		} catch (error) {
			rmSync(directory, { recursive: true, force: true });
			throw error;
		}
	}
}

export function createUpdateBuildService(
	options: UpdateBuildServiceOptions,
): UpdateBuildService {
	return new UpdateBuildService(options);
}
