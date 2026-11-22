import { createHmac, timingSafeEqual } from "node:crypto";
import type { IntakeOutcome, SourceBinding, SourceEvent } from "./contracts.js";
import { normalizeGitHubIssue, object } from "./github-issues.js";
import type { SourceRegistry } from "./projects.js";
import {
	isProviderId,
	normalizeMonitoringAlert,
	normalizeSupportMessage,
} from "./source-adapters.js";
import { SOURCE_RECEIPT_RETENTION_MS } from "./source-budget.js";

export const MAX_HOOK_BYTES = 128 * 1024;

export interface VerifiedDelivery {
	binding: SourceBinding;
	providerEventId: string;
	event: string;
	signedAt?: number;
	payload: Record<string, unknown>;
}

export interface IntakeService {
	admitSourceEvent(event: SourceEvent, now: number): IntakeOutcome;
	recordIgnoredSource?(sourceId: string): void;
}

async function readBody(request: Request): Promise<Buffer | null> {
	const reader = request.body?.getReader();
	if (!reader) return Buffer.alloc(0);
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) return Buffer.concat(chunks, size);
			size += value.byteLength;
			if (size > MAX_HOOK_BYTES) {
				void reader.cancel().catch(() => {});
				return null;
			}
			if (value.byteLength) chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
}

export function createIngressHandler(
	sources: SourceRegistry,
	intake: IntakeService,
	clock: () => number = Date.now,
	admit: () => void = () => {},
): (request: Request) => Promise<Response> {
	return async (request) => {
		const path = /^\/hooks\/([a-zA-Z0-9_-]{1,100})$/.exec(
			new URL(request.url).pathname,
		);
		const source = path && sources.enrollment(path[1]);
		if (!source) return new Response(null, { status: 404 });
		if (request.method !== "POST")
			return new Response(null, { status: 405, headers: { allow: "POST" } });
		if (Number(request.headers.get("content-length")) > MAX_HOOK_BYTES)
			return new Response(null, { status: 413 });
		if (
			!/^application\/json(?:\s*;|$)/i.test(
				request.headers.get("content-type") ?? "",
			) ||
			request.headers.has("content-encoding")
		)
			return new Response(null, { status: 415 });
		let bytes: Buffer | null;
		try {
			bytes = await readBody(request);
		} catch {
			return new Response(null, { status: 400 });
		}
		if (!bytes) return new Response(null, { status: 413 });
		const now = clock();
		const github = source.binding.kind === "github";
		const mac = createHmac("sha256", source.secret);
		let signedAt: number | undefined;
		if (!github) {
			const stamp = request.headers.get("x-eregion-timestamp") ?? "";
			signedAt = Number(stamp);
			if (
				!/^[1-9][0-9]{0,15}$/.test(stamp) ||
				!Number.isSafeInteger(signedAt) ||
				Math.abs(now - signedAt) > 300_000
			)
				return new Response(null, { status: 401 });
			mac.update(`${stamp}.`);
		}
		const signature = /^sha256=([a-f0-9]{64})$/.exec(
			request.headers.get(
				github ? "x-hub-signature-256" : "x-eregion-signature-256",
			) ?? "",
		);
		if (
			!signature ||
			!timingSafeEqual(
				Buffer.from(signature[1], "hex"),
				mac.update(bytes).digest(),
			)
		)
			return new Response(null, { status: 401 });
		let payload: Record<string, unknown> | undefined;
		try {
			payload = object(
				JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
			);
		} catch {
			return new Response(null, { status: 400 });
		}
		const providerEventId = github
			? request.headers.get("x-github-delivery")
			: payload?.deliveryId;
		if (!payload || !isProviderId(providerEventId))
			return new Response(null, { status: 400 });
		const delivery: VerifiedDelivery = {
			binding: source.binding,
			providerEventId,
			event: request.headers.get("x-github-event") ?? "",
			payload,
			signedAt,
		};
		const event = github
			? normalizeGitHubIssue(delivery)
			: source.binding.kind === "support"
				? normalizeSupportMessage(delivery)
				: normalizeMonitoringAlert(delivery);
		try {
			// A withheld delivery remains unacknowledged so the source may retry after
			// the supervisor resumes; it is never recorded as accepted while frozen.
			admit();
			// GitHub signs the issue's creation time, not a separate delivery time.
			if (
				!event ||
				event.timestamp > now + 300_000 ||
				now - event.timestamp >= SOURCE_RECEIPT_RETENTION_MS
			) {
				intake.recordIgnoredSource?.(source.binding.sourceId);
				return Response.json({ outcome: "ignored" }, { status: 202 });
			}
			const redactSecret = (value: string) =>
				value.replaceAll(source.secret, "[redacted]");
			return Response.json(
				intake.admitSourceEvent(
					{
						...event,
						title: redactSecret(event.title),
						text: redactSecret(event.text),
						threadId: event.threadId?.includes(source.secret)
							? undefined
							: event.threadId,
					},
					now,
				),
				{ status: 202 },
			);
		} catch {
			return new Response(null, { status: 503 });
		}
	};
}

/** Expose this listener alone through a separately configured owner relay. */
export function startIngress(
	sources: SourceRegistry,
	intake: IntakeService,
	port: number,
	admit: () => void = () => {},
): ReturnType<typeof Bun.serve> {
	return Bun.serve({
		hostname: "127.0.0.1",
		port,
		maxRequestBodySize: MAX_HOOK_BYTES,
		idleTimeout: 10,
		fetch: createIngressHandler(sources, intake, Date.now, admit),
	});
}
