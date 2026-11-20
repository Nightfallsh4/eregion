import {
	closeSync,
	constants,
	fstatSync,
	openSync,
	readSync,
	realpathSync,
} from "node:fs";
import { dirname } from "node:path";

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
