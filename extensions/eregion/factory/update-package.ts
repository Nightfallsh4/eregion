import { createHash } from "node:crypto";
import {
	lstatSync,
	mkdirSync,
	readdirSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { readBoundedBytes } from "./files.js";
import type { RecipeBinding } from "./contracts.js";
import { FACTORY_SCHEMA } from "./store.js";
import type { TrustedUpdateBuilder } from "./update-build.js";

export const isProtectedUpdatePath = (path: string) =>
	/^(?:package\.json$|bun\.lockb?$|bunfig\.toml$|scripts\/factory\/|extensions\/eregion\/factory\/(?:update-|quick-fix-policy\.|worker[.-]|sandbox\.|integration-runner\.|local-control\.|service-control\.|state-relocation\.))/.test(
		path,
	);

const magic = Buffer.from("EREGION-SOURCE-V1\n");
export const MAX_UPDATE_PACKAGE = 128 * 1024 * 1024;
const maxFile = 16 * 1024 * 1024;
const maxFiles = 10_000;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const hash = (bytes: Uint8Array) =>
	createHash("sha256").update(bytes).digest("hex");
export const SOURCE_PACKAGING_RECIPE: Readonly<RecipeBinding> = Object.freeze({
	id: "eregion-inert-source",
	version: 1,
	digest: hash(
		Buffer.from(
			"eregion-inert-source/v1;regular-files-only;host-pinned-bun;no-build-hooks",
		),
	),
});

function validPath(path: string) {
	const segments = path.split("/");
	if (
		segments.length > 32 ||
		/[\\\p{Cc}]/u.test(path) ||
		segments.some(
			(name) =>
				!name ||
				[".", "..", ".git", "node_modules"].includes(name.toLowerCase()),
		)
	)
		throw new Error("Unsafe update package path");
}

/** Bun runs the source directly. No package scripts, transpilation hooks or dependency installation. */
export function packUpdateSource(checkout: string): Buffer {
	if (
		!isAbsolute(checkout) ||
		realpathSync(checkout) !== checkout ||
		!lstatSync(checkout).isDirectory()
	)
		throw new Error("Expected a canonical snapshot directory");
	const chunks: Buffer[] = [magic];
	let size = magic.length + 4,
		count = 0,
		visited = 0;
	function walk(parent: string, prefix: string) {
		for (const leaf of readdirSync(parent).sort()) {
			if (++visited > 2 * maxFiles)
				throw new Error("Too many snapshot entries");
			const path = `${prefix}${leaf}`;
			const name = Buffer.from(path);
			if (name.length > 4096 || name.toString("utf8") !== path)
				throw new Error("Invalid update package path");
			validPath(path);
			const absolute = join(parent, leaf),
				stat = lstatSync(absolute);
			if (stat.isDirectory()) {
				walk(absolute, `${path}/`);
				continue;
			}
			if (!stat.isFile() || stat.nlink !== 1)
				throw new Error(
					"Snapshot must contain independent regular files, not links",
				);
			if (++count > maxFiles) throw new Error("Too many snapshot files");
			const bytes = readBoundedBytes(
				absolute,
				Math.min(maxFile, MAX_UPDATE_PACKAGE - size - name.length - 9),
			);
			size += 9 + name.length + bytes.length;
			const header = Buffer.alloc(9);
			header.writeUInt32BE(name.length);
			header.writeUInt32BE(bytes.length, 4);
			header[8] = stat.mode & 0o111 ? 1 : 0;
			chunks.push(header, name, bytes);
		}
	}
	walk(checkout, "");
	if (!count) throw new Error("Empty update package");
	chunks.push(Buffer.alloc(4));
	return Buffer.concat(chunks, size);
}

/** Validate the entire archive before creating any file. Only normalised, relative regular files. */
export function inspectUpdatePackage(artifact: Uint8Array) {
	const bytes = Buffer.from(
		artifact.buffer,
		artifact.byteOffset,
		artifact.byteLength,
	);
	if (
		bytes.length > MAX_UPDATE_PACKAGE ||
		!bytes.subarray(0, magic.length).equals(magic)
	)
		throw new Error("Invalid update package format");
	const entries = new Map<string, { executable: boolean; bytes: Buffer }>();
	const directories = new Set<string>();
	let offset = magic.length;
	while (offset + 4 <= bytes.length) {
		const length = bytes.readUInt32BE(offset);
		offset += 4;
		if (!length) {
			if (offset !== bytes.length)
				throw new Error("Unexpected trailing package data");
			if (!entries.size) throw new Error("Empty update package");
			return entries;
		}
		if (
			length > 4096 ||
			entries.size >= maxFiles ||
			offset + 5 + length > bytes.length
		)
			throw new Error("Invalid update package entry");
		const size = bytes.readUInt32BE(offset),
			mode = bytes[offset + 4];
		offset += 5;
		if (size > maxFile || mode > 1 || offset + length + size > bytes.length)
			throw new Error("Invalid update package entry");
		const path = decoder.decode(bytes.subarray(offset, offset + length));
		validPath(path);
		if (entries.has(path) || directories.has(path))
			throw new Error("Conflicting update package path");
		for (let parent = dirname(path); parent !== "."; parent = dirname(parent)) {
			if (entries.has(parent))
				throw new Error("Conflicting update package path");
			directories.add(parent);
		}
		offset += length;
		entries.set(path, {
			executable: mode === 1,
			bytes: bytes.subarray(offset, offset + size),
		});
		offset += size;
	}
	throw new Error("Truncated update package");
}

export function unpackUpdateSource(
	artifact: Uint8Array,
	destination: string,
	access: "private" | "service" = "private",
) {
	const entries = inspectUpdatePackage(artifact);
	if (
		!isAbsolute(destination) ||
		realpathSync(dirname(destination)) !== dirname(destination)
	)
		throw new Error("Unsafe release destination");
	const publicRead = access === "service";
	mkdirSync(destination, { mode: publicRead ? 0o755 : 0o700 });
	try {
		for (const [path, entry] of entries) {
			const target = join(destination, path);
			mkdirSync(dirname(target), {
				recursive: true,
				mode: publicRead ? 0o755 : 0o700,
			});
			writeFileSync(target, entry.bytes, {
				flag: "wx",
				mode:
					(publicRead ? 0o644 : 0o600) |
					(entry.executable ? (publicRead ? 0o111 : 0o100) : 0),
				flush: true,
			});
		}
	} catch (error) {
		rmSync(destination, { force: true, recursive: true });
		throw error;
	}
}

export const buildPinnedUpdateSource: TrustedUpdateBuilder = async ({
	snapshot,
	installation,
}) => {
	if (
		!snapshot?.sourceTree ||
		installation.buildRecipe.digest !== SOURCE_PACKAGING_RECIPE.digest ||
		installation.buildRecipe.id !== SOURCE_PACKAGING_RECIPE.id ||
		installation.buildRecipe.version !== SOURCE_PACKAGING_RECIPE.version
	)
		throw new Error("Owner-pinned source packaging recipe is required");
	const artifact = packUpdateSource(snapshot.checkout);
	if (!inspectUpdatePackage(artifact).has("extensions/eregion/factory/cli.ts"))
		throw new Error("Packaged coordinator entry point is missing");
	const digest = hash(artifact);
	const baseline = installation.activeRelease;
	return {
		artifact,
		manifest: {
			...baseline,
			releaseId: `source-${hash(Buffer.from(`${baseline.releaseId}:${snapshot.revision.headSha}:${digest}`))}`,
			baseReleaseId: baseline.releaseId,
			coordinatorPackageDigest: digest,
			localSourceCommit: snapshot.revision.headSha,
			localSourceTree: snapshot.sourceTree,
			schema: { minimum: FACTORY_SCHEMA, maximum: FACTORY_SCHEMA },
		},
	};
};
