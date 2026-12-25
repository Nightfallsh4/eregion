import { randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { getAgentDir } from "@mariozechner/pi-coding-agent";
import {
	type AutoCompactPreferences,
	DEFAULT_PREFERENCES,
	validThreshold,
} from "./policy.js";

function errorCode(error: unknown): string | undefined {
	return (error as NodeJS.ErrnoException | undefined)?.code;
}

export function resolveAutoCompactAgentDir(): string {
	return resolve(
		typeof getAgentDir === "function"
			? getAgentDir()
			: process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"),
	);
}

export function preferencesPath(dir: string): string {
	return join(dir, "eregion-auto-compact.json");
}

interface PreferencesLoad {
	preferences: AutoCompactPreferences;
	source: "default" | "saved";
	revision: string | null;
	warning?: string;
}

type Snapshot = { revision: string | null; text?: string };

function readSnapshot(file: string): Snapshot {
	let fd: number;
	try {
		if (!lstatSync(file).isFile())
			throw new Error("destination is not a regular file");
		fd = openSync(
			file,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
	} catch (error) {
		if (errorCode(error) === "ENOENT") return { revision: null };
		throw error;
	}
	try {
		const stat = fstatSync(fd, { bigint: true });
		if (!stat.isFile() || stat.size > 65_536n)
			throw new Error("invalid preferences file size or type");
		const text = readFileSync(fd, "utf8");
		return {
			revision: `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${text}`,
			text,
		};
	} finally {
		closeSync(fd);
	}
}

export function loadPreferences(dir: string): PreferencesLoad {
	try {
		const { revision, text } = readSnapshot(preferencesPath(dir));
		if (text === undefined)
			return {
				preferences: { ...DEFAULT_PREFERENCES },
				source: "default",
				revision,
			};
		try {
			const data: unknown = JSON.parse(text);
			if (
				typeof data === "object" &&
				data !== null &&
				"version" in data &&
				data.version === 1 &&
				"enabled" in data &&
				typeof data.enabled === "boolean" &&
				"thresholdPercent" in data &&
				validThreshold(data.thresholdPercent)
			) {
				return {
					preferences: {
						enabled: data.enabled,
						thresholdPercent: data.thresholdPercent,
					},
					source: "saved",
					revision,
				};
			}
		} catch {
			/* Malformed content is replaceable only after confirmation. */
		}
		return {
			preferences: { ...DEFAULT_PREFERENCES },
			source: "default",
			revision,
			warning: "Saved auto-compact preferences are invalid; using defaults.",
		};
	} catch {
		return {
			preferences: { ...DEFAULT_PREFERENCES },
			source: "default",
			revision: null,
			warning:
				"Could not safely read auto-compact preferences; using defaults.",
		};
	}
}

type SaveResult =
	| { kind: "saved"; revision: string }
	| { kind: "conflict" }
	| { kind: "error"; message: string };

export function savePreferences(
	dir: string,
	preferences: AutoCompactPreferences,
	expectedRevision: string | null,
): SaveResult {
	if (
		typeof preferences.enabled !== "boolean" ||
		!validThreshold(preferences.thresholdPercent)
	)
		return { kind: "error", message: "Invalid preferences." };
	const file = preferencesPath(dir);
	const lock = `${file}.lock`;
	const temporary = `${file}.${randomUUID()}.tmp`;
	let lockFd: number | undefined;
	try {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		lockFd = openSync(lock, "wx", 0o600);
		if (readSnapshot(file).revision !== expectedRevision)
			return { kind: "conflict" };
		writeFileSync(
			temporary,
			`${JSON.stringify({ version: 1, ...preferences }, null, 2)}\n`,
			{ flag: "wx", mode: 0o600 },
		);
		if (readSnapshot(file).revision !== expectedRevision)
			return { kind: "conflict" };
		renameSync(temporary, file);
		const revision = readSnapshot(file).revision;
		if (revision === null) return { kind: "conflict" };
		return { kind: "saved", revision };
	} catch (error) {
		if (lockFd === undefined && errorCode(error) === "EEXIST")
			return { kind: "conflict" };
		return {
			kind: "error",
			message: "Could not safely save auto-compact preferences.",
		};
	} finally {
		const acquiredLock = lockFd;
		if (acquiredLock !== undefined) {
			for (const operation of [
				() => unlinkSync(temporary),
				() => closeSync(acquiredLock),
				() => unlinkSync(lock),
			]) {
				try {
					operation();
				} catch {
					/* best effort when the filesystem is unavailable */
				}
			}
		}
	}
}
