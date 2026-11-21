import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	openSync,
	readSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import type { ProgressEvent } from "../one-for-all/types.js";
import type { RepoRunKey, WorkerActivity } from "./contracts.js";
import { displayText } from "./display-text.js";
import { inOwnedRoot } from "./files.js";
import type { FactoryStore } from "./store.js";

export const WORKER_ACTIVITY_FILE = "live-activity.jsonl";
const maxBytes = 128 * 1024;
const maxLine = 4096;
const maxEntries = 128;
const maxPage = 32;
const flags = constants.O_NOFOLLOW | constants.O_NONBLOCK;
const truncated = {
	kind: "truncated",
	role: "worker",
	stage: "workflow",
} as const;
const roles = new Set([
	"planner",
	"designer",
	"builder",
	"tester",
	"reviewer",
	"getDocs",
	"get-docs",
	"quality",
	"worker",
]);
const kinds = new Set([
	"started",
	"completed",
	"failed",
	"assistant",
	"log",
	"truncated",
]);
const hash = (bytes: Buffer) =>
	createHash("sha256").update(bytes).digest("hex");

type Entry = Omit<WorkerActivity, "attempt">;
export type ActivityIngestResult = { imported: number; truncated: boolean };

function readStream(fd: number) {
	const stat = fstatSync(fd, { bigint: true });
	if (
		!stat.isFile() ||
		stat.nlink !== 1n ||
		stat.uid !== BigInt(process.getuid?.() ?? -1) ||
		stat.size > BigInt(maxBytes)
	)
		throw new Error("Unsafe worker activity stream");
	const size = Number(stat.size);
	const bytes = Buffer.alloc(size);
	for (let offset = 0; offset < size; ) {
		const count = readSync(fd, bytes, offset, size - offset, offset);
		if (!count) throw new Error("Worker activity stream shrank");
		offset += count;
	}
	return { bytes, identity: `${stat.dev}:${stat.ino}` };
}

function assistantProse(message: string): string {
	// Factory CLI phases often end with a structured handoff. Only its public
	// summary (not tool arguments, clarification payloads or test output) is activity.
	const text = message.trim();
	const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text);
	const payload = fenced?.[1] ?? text;
	if (payload.startsWith("{") || payload.startsWith("[")) {
		try {
			const summary = JSON.parse(payload)?.summary;
			return typeof summary === "string" ? summary : "";
		} catch {
			return "";
		}
	}
	return text.replace(/```[\s\S]*?(?:```|$)/g, "").trim();
}

function excerpt(text: string, secrets?: readonly string[]) {
	const visible = Array.from(displayText(text, secrets).trim()).slice(0, 513);
	return visible.length > 512
		? `${visible.slice(0, 512).join("")}…`
		: visible.join("") || undefined;
}

/** Worker-side: only the assigned attempt directory is used, never a session log. */
export function appendWorkerActivity(
	attemptDir: string,
	event: ProgressEvent,
	secrets?: readonly string[],
): void {
	const { agent: role, phase: stage } = event;
	if (!roles.has(role) || !/^[a-zA-Z0-9 _-]{1,64}$/.test(stage)) return;
	const kind = event.kind === "stderr" ? "log" : event.kind;
	if (!kinds.has(kind)) return;
	// Diagnostics and reasoning are not part of the visible message channel.
	if (
		(kind === "assistant" || kind === "log") &&
		/<(?:think(?:ing)?|analysis|tool_call)>/i.test(event.message)
	)
		return;
	const text =
		kind === "assistant"
			? excerpt(assistantProse(event.message), secrets)
			: kind === "log"
				? excerpt(event.message, secrets)
				: undefined;
	if ((kind === "assistant" || kind === "log") && !text) return;
	try {
		inOwnedRoot(attemptDir, WORKER_ACTIVITY_FILE, (path) => {
			const fd = openSync(
				path,
				flags | constants.O_CREAT | constants.O_RDWR | constants.O_APPEND,
				0o600,
			);
			try {
				const { bytes } = readStream(fd);
				if (bytes.length && bytes.at(-1) !== 10) return;
				const sequence = bytes.reduce((n, b) => n + Number(b === 10), 1);
				if (sequence > maxEntries + 1 || bytes.includes('"kind":"truncated"'))
					return;
				const line = `${JSON.stringify({ sequence, role, stage, kind, text })}\n`;
				if (
					sequence > maxEntries ||
					Buffer.byteLength(line) > maxLine ||
					bytes.length + Buffer.byteLength(line) > maxBytes - maxLine
				)
					writeSync(fd, `${JSON.stringify({ sequence, ...truncated })}\n`);
				else writeSync(fd, line);
			} finally {
				closeSync(fd);
			}
		});
	} catch {
		/* A missing or unsafe display stream must not stop execution. */
	}
}

function parse(
	line: Buffer,
	sequence: number,
	secrets?: readonly string[],
): Entry {
	if (line.length > maxLine) throw new Error("Oversized activity line");
	const entry = JSON.parse(
		new TextDecoder("utf-8", { fatal: true }).decode(line),
	);
	if (
		!entry ||
		entry.sequence !== sequence ||
		typeof entry.role !== "string" ||
		!roles.has(entry.role) ||
		typeof entry.stage !== "string" ||
		!/^[a-zA-Z0-9 _-]{1,64}$/.test(entry.stage) ||
		typeof entry.kind !== "string" ||
		!kinds.has(entry.kind)
	)
		throw new Error("Invalid activity line");
	const takesText = entry.kind === "assistant" || entry.kind === "log";
	if (
		takesText &&
		(typeof entry.text !== "string" ||
			/<(?:think(?:ing)?|analysis|tool_call)>/i.test(entry.text))
	)
		throw new Error("Invalid visible activity");
	if (entry.kind === "truncated") return { sequence, ...truncated };
	return {
		sequence,
		role: entry.role,
		stage: entry.stage,
		kind: entry.kind,
		text: takesText
			? excerpt(
					entry.kind === "assistant" ? assistantProse(entry.text) : entry.text,
					secrets,
				)
			: undefined,
	};
}

/** Coordinator-side: one bounded page from the current lease, with a prefix fence. */
export function ingestWorkerActivity(
	store: FactoryStore,
	key: RepoRunKey,
	attempt: number,
	options: { now?: number; secrets?: readonly string[]; final?: boolean } = {},
): ActivityIngestResult {
	if (
		!/^[a-zA-Z0-9_-]{1,100}$/.test(key.jobId) ||
		!Number.isSafeInteger(attempt) ||
		attempt < 1
	)
		throw new Error("Invalid worker attempt");
	const job = store.getJob(key);
	if (!job || job.state !== "running" || job.version !== attempt)
		return { imported: 0, truncated: false };
	const prior = store.workerActivityCursor(key.jobId, attempt);
	if (prior?.sealed) return { imported: 0, truncated: true };
	const now = options.now ?? Date.now();
	let identity = prior?.identity ?? "";
	let offset = prior?.offset ?? 0;
	let digest = prior?.digest ?? hash(Buffer.alloc(0));
	let sealed = false;
	const entries: Entry[] = [];
	try {
		inOwnedRoot(
			join(store.stateDir, "jobs", key.jobId, String(attempt)),
			WORKER_ACTIVITY_FILE,
			(path) => {
				const fd = openSync(path, constants.O_RDONLY | flags);
				try {
					const stream = readStream(fd);
					const { bytes } = stream;
					if (
						prior &&
						(identity !== stream.identity ||
							bytes.length < offset ||
							hash(bytes.subarray(0, offset)) !== digest)
					)
						throw new Error("Activity stream replaced or truncated");
					identity = stream.identity;
					for (
						let index = 0;
						index < maxPage && offset < bytes.length;
						index++
					) {
						const end = bytes.indexOf(10, offset);
						if (end < 0) {
							if (options.final || bytes.length - offset > maxLine)
								throw new Error("Incomplete activity line");
							break;
						}
						const sequence = (prior?.sequence ?? 0) + entries.length + 1;
						if (sequence > maxEntries + 1)
							throw new Error("Activity stream cap reached");
						const entry = parse(
							bytes.subarray(offset, end),
							sequence,
							options.secrets,
						);
						offset = end + 1;
						if (entry.kind === "truncated" || sequence > maxEntries) {
							sealed = true;
							break;
						}
						entries.push(entry);
					}
					digest = hash(bytes.subarray(0, offset));
				} finally {
					closeSync(fd);
				}
			},
		);
	} catch (error) {
		if (
			!prior &&
			!entries.length &&
			(error as NodeJS.ErrnoException).code === "ENOENT"
		)
			return { imported: 0, truncated: false };
		sealed = true;
	}
	if (sealed)
		entries.push({
			sequence: (prior?.sequence ?? 0) + entries.length + 1,
			...truncated,
		});
	if (!entries.length) return { imported: 0, truncated: false };
	const committed = store.commitWorkerActivity(
		key,
		attempt,
		prior,
		{
			identity,
			offset,
			digest,
			sealed,
			sequence: entries.at(-1)?.sequence ?? 0,
		},
		entries,
		now,
	);
	return {
		imported: committed ? entries.length : 0,
		truncated: committed && sealed,
	};
}
