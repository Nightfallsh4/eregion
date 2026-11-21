import {
	closeSync,
	constants,
	fstatSync,
	openSync,
	readSync,
	realpathSync,
} from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";

/** Pin every ancestor before opening an owner-controlled known leaf. */
export function inOwnedRoot<T>(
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

/** Read a bounded regular file, not a symlink, device, FIFO or hard link. */
export function readBoundedBytes(path: string, limit: number): Buffer {
	const parent = dirname(path);
	if (realpathSync(parent) !== parent)
		throw new Error("Unexpected file parent");
	const fd = openSync(
		path,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
	);
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit)
			throw new Error("Unexpected factory file");
		const bytes = Buffer.alloc(stat.size + 1);
		let offset = 0;
		while (offset < bytes.length) {
			const count = readSync(fd, bytes, offset, bytes.length - offset, null);
			if (count === 0) break;
			offset += count;
		}
		if (offset !== stat.size)
			throw new Error("Factory file changed while reading");
		return bytes.subarray(0, offset);
	} finally {
		closeSync(fd);
	}
}

export function readBoundedText(path: string, limit: number): string {
	return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
		readBoundedBytes(path, limit),
	);
}

export function readBoundedJson(path: string, limit: number): unknown {
	return JSON.parse(readBoundedText(path, limit));
}

export function record(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("Expected a JSON object");
	return value as Record<string, unknown>;
}
