import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readSync,
	unlinkSync,
} from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { RepoRunKey } from "./contracts.js";
import {
	type ArtifactLocator,
	type ArtifactObservation,
	ENGINE_ARTIFACTS,
	type FactoryArtifact,
	type FactoryStore,
	JOB_ARTIFACTS,
} from "./store.js";

const day = 86_400_000;
export interface RetentionPolicy {
	successMs: number;
	failureMs: number;
	telemetryMs: number;
	maxBytes: number;
}
export interface RetentionReport {
	removed: number;
	reclaimedBytes: number;
	unsafe: number;
	/** Compact redacted summaries expire on telemetry retention, not raw-log retention. */
	outcomesExpired: number;
	bytes: number;
	pressure: boolean;
}
export const DEFAULT_RETENTION: Readonly<RetentionPolicy> = {
	successMs: 14 * day,
	failureMs: 30 * day,
	telemetryMs: 180 * day,
	maxBytes: 512 * 1024 * 1024,
};

// Pin each directory while opening its child. Never resolve an untrusted
// parent to a different tree before opening or unlinking the leaf.
function inOwnedRoot<T>(
	root: string,
	file: string,
	use: (anchored: string) => T,
): T {
	if (
		process.platform !== "linux" ||
		!isAbsolute(root) ||
		root !== resolve(root) ||
		!/^[a-z.-]+$/.test(file) ||
		file === "." ||
		file === ".."
	)
		throw new Error("Unsafe artifact locator");
	const flags =
		constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
	let directory = openSync("/", flags);
	try {
		for (const part of root.slice(1).split("/")) {
			if (!part || part === ".git") throw new Error("Unsafe artifact parent");
			const child = openSync(`/proc/self/fd/${directory}/${part}`, flags);
			closeSync(directory);
			directory = child;
		}
		return use(`/proc/self/fd/${directory}/${file}`);
	} finally {
		closeSync(directory);
	}
}
function observe(path: string): ArtifactObservation {
	const info = lstatSync(path, { bigint: true });
	if (
		!info.isFile() ||
		info.nlink !== 1n ||
		info.uid !== BigInt(process.getuid?.() ?? -1) ||
		info.size > BigInt(Number.MAX_SAFE_INTEGER)
	)
		throw new Error("Unsafe raw artifact");
	return {
		bytes: Number(info.size),
		inode: String(info.ino),
		device: String(info.dev),
	};
}

/** Index only the known files belonging to a closed job. Never walk a repo tree. */
export function indexJobArtifacts(
	store: FactoryStore,
	key: RepoRunKey,
	includeEngine = true,
): FactoryArtifact[] {
	const job = store.getJob(key);
	if (!job?.closed || job.terminalAt === undefined) return [];
	const candidates: ArtifactLocator[] = [];
	for (let attempt = 1; attempt <= job.version; attempt++) {
		for (const relativePath of JOB_ARTIFACTS)
			candidates.push({ kind: "job", relativePath, attempt });
	}
	if (job.workspace && includeEngine) {
		for (const relativePath of ENGINE_ARTIFACTS)
			candidates.push({ kind: "engine", relativePath });
		candidates.push({ kind: "design", relativePath: "index.html" });
	}
	const artifacts: FactoryArtifact[] = [];
	for (const locator of candidates) {
		let observation: ArtifactObservation;
		try {
			observation = inOwnedRoot(
				store.artifactRoot(job, locator),
				locator.relativePath,
				observe,
			);
		} catch {
			continue;
		}
		const artifact = store.indexArtifact(key, locator, observation);
		if (artifact) artifacts.push(artifact);
	}
	return artifacts;
}

export function indexIntegrationLog(
	store: FactoryStore,
	key: RepoRunKey,
	verificationId: string,
): FactoryArtifact | undefined {
	const job = store.getJob(key);
	if (!job?.closed) return;
	const locator = {
		kind: "integration",
		relativePath: "integration.log",
		verificationId,
	} as const;
	return store.indexArtifact(
		key,
		locator,
		inOwnedRoot(
			store.artifactRoot(job, locator),
			locator.relativePath,
			observe,
		),
	);
}

export function readIntegrationLog(artifact: FactoryArtifact): string {
	if (artifact.kind !== "integration")
		throw new Error("Not recorded integration output");
	return inOwnedRoot(artifact.root, artifact.relativePath, (file) => {
		const fd = openSync(
			file,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
		try {
			const stat = fstatSync(fd, { bigint: true });
			if (
				!stat.isFile() ||
				stat.nlink !== 1n ||
				stat.uid !== BigInt(process.getuid?.() ?? -1) ||
				stat.size !== BigInt(artifact.bytes) ||
				String(stat.dev) !== artifact.device ||
				String(stat.ino) !== artifact.inode ||
				artifact.bytes > 256 * 1024
			)
				throw new Error("Integration output identity changed");
			const bytes = Buffer.alloc(artifact.bytes);
			for (let offset = 0; offset < bytes.length; ) {
				const count = readSync(fd, bytes, offset, bytes.length - offset, null);
				if (!count) throw new Error("Integration output changed while reading");
				offset += count;
			}
			return bytes.toString("utf8");
		} finally {
			closeSync(fd);
		}
	});
}

function unlinkArtifact(
	artifact: FactoryArtifact,
): "removed" | "missing" | "unsafe" {
	try {
		return inOwnedRoot(artifact.root, artifact.relativePath, (file) => {
			const observation = observe(file);
			if (
				observation.inode !== artifact.inode ||
				observation.device !== artifact.device ||
				observation.bytes !== artifact.bytes
			)
				return "unsafe";
			unlinkSync(file);
			return "removed";
		});
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT"
			? "missing"
			: "unsafe";
	}
}

export async function sweepRetention(
	store: FactoryStore,
	now: number,
	policy: RetentionPolicy,
): Promise<RetentionReport> {
	if (
		![
			now,
			policy.successMs,
			policy.failureMs,
			policy.telemetryMs,
			policy.maxBytes,
		].every((value) => Number.isSafeInteger(value) && value >= 0)
	)
		throw new Error("Invalid retention policy");
	let removed = 0;
	let reclaimedBytes = 0;
	let unsafe = 0;
	for (const artifact of store.artifacts()) {
		const result = store.pruneArtifact(
			artifact.id,
			now,
			policy.successMs,
			policy.failureMs,
			unlinkArtifact,
		);
		if (result === "removed") {
			removed++;
			reclaimedBytes += artifact.bytes;
		} else if (result === "unsafe") unsafe++;
	}
	return {
		removed,
		reclaimedBytes,
		unsafe,
		outcomesExpired: store.compactOutcomeSummaries(now - policy.telemetryMs),
		...store.compactRetention(now, now - policy.telemetryMs, policy.maxBytes),
	};
}
