import type { PreviewBroker, PreviewView } from "./preview-broker.js";
import {
	previewMime,
	safePreviewPath,
	STATIC_PREVIEW_CSP,
} from "./preview-recipes.js";
import { escapeHtml } from "./dashboard-layout.js";

const credentials = /^[A-Za-z0-9_-]{43}$/;
const cookie = "eregion_preview";
const headers = {
	"cache-control": "no-store",
	"content-security-policy": STATIC_PREVIEW_CSP,
	"referrer-policy": "no-referrer",
	"x-content-type-options": "nosniff",
	"x-frame-options": "DENY",
	"cross-origin-opener-policy": "same-origin",
	"cross-origin-resource-policy": "same-origin",
	"origin-agent-cluster": "?1",
	"permissions-policy":
		"camera=(), microphone=(), geolocation=(), payment=(), usb=()",
};

export function previewHandler(
	broker: PreviewBroker,
	origin: (previewId: string) => string,
) {
	return (request: Request): Response => {
		const missing = () =>
			new Response("Preview not available", { status: 404, headers });
		const url = new URL(request.url);
		const launch = /^\/launch\/([a-f0-9-]{36})$/.exec(url.pathname);
		const asset = /^\/p\/([a-f0-9-]{36})\/(.*)$/.exec(url.pathname);
		const id = launch?.[1] ?? asset?.[1];
		if (!id || request.method !== "GET") return missing();
		const expected = new URL(origin(id));
		if (
			url.origin !== expected.origin ||
			request.headers.get("host") !== expected.host
		)
			return missing();
		if (launch) {
			const grant = url.searchParams.get("grant");
			if (
				!grant ||
				!credentials.test(grant) ||
				url.searchParams.getAll("grant").length !== 1
			)
				return missing();
			const access = broker.consumeGrant(launch[1], grant);
			if (!access) return missing();
			const path = `/p/${launch[1]}/`;
			return new Response(null, {
				status: 303,
				headers: {
					...headers,
					location: path,
					"set-cookie": `${cookie}=${access}; HttpOnly; SameSite=Lax; Path=${path}`,
				},
			});
		}
		if (!asset || url.search) return missing();
		const path = asset[2] || "index.html";
		if (!safePreviewPath(path)) return missing();
		const mime = previewMime(path);
		const access = request.headers
			.get("cookie")
			?.split(/;\s*/)
			.find((part) => part.startsWith(`${cookie}=`))
			?.slice(cookie.length + 1);
		if (!mime || !access || !credentials.test(access)) return missing();
		const bytes = broker.asset(asset[1], access, path);
		if (!bytes) return missing();
		return new Response(new Uint8Array(bytes), {
			headers: { ...headers, "content-type": mime },
		});
	};
}

export async function packetPreviewInput(
	request: Request,
	form: boolean,
): Promise<{ previewId: string; packetVersion: number }> {
	const reader = request.body?.getReader();
	if (!reader) throw new Error("Preview input required");
	let bytes = 0;
	const parts: Uint8Array[] = [];
	try {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) break;
			bytes += value.byteLength;
			if (bytes > 4096) throw new Error("Preview input too large");
			parts.push(value);
		}
	} finally {
		await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
	const text = Buffer.concat(parts).toString();
	const body = form
		? Object.fromEntries(new URLSearchParams(text))
		: JSON.parse(text);
	const packetVersion = form
		? Number(body?.packetVersion)
		: body?.packetVersion;
	if (
		typeof body?.previewId !== "string" ||
		!/^[a-f0-9-]{36}$/.test(body.previewId) ||
		!Number.isSafeInteger(packetVersion) ||
		packetVersion < 1
	)
		throw new Error("Invalid packet preview input");
	return { previewId: body.previewId, packetVersion };
}

export function startPreviewServer(
	broker: PreviewBroker,
	port: number,
	origin: (previewId: string) => string,
	admitted: () => boolean = () => true,
) {
	const handler = previewHandler(broker, origin);
	return Bun.serve({
		hostname: "127.0.0.1",
		port,
		fetch: (request) =>
			admitted()
				? handler(request)
				: new Response("Factory maintenance; retry later", {
						status: 503,
						headers: { "retry-after": "5" },
					}),
		maxRequestBodySize: 4096,
	});
}

export function renderPacketPreview(
	packetId: string,
	version: number,
	preview: PreviewView | undefined,
	stale: boolean,
): string {
	const prefix = `/api/packets/${encodeURIComponent(packetId)}/preview`;
	const state = stale ? "stale" : (preview?.state ?? "preparing");
	const fields = `<input type="hidden" name="previewId" value="${escapeHtml(preview?.previewId)}"><input type="hidden" name="packetVersion" value="${version}">`;
	const usable = Boolean(
		!stale &&
			preview &&
			["ready", "running", "stopped", "expired"].includes(preview.state) &&
			!preview.blocker,
	);
	return `<section class="detail-section" data-live-key="review-preview"><h2>Local preview</h2><p>${escapeHtml(state)}${preview?.blocker ? ` · ${escapeHtml(preview.blocker)}` : ""}</p><p>Static assets only, on this machine. This preview is not verification. Two previews may be open; idle previews stop after 30 minutes.${preview?.expiresAt ? ` Current session expires ${escapeHtml(new Date(preview.expiresAt).toISOString())}.` : ""}</p>${usable ? `<form action="${prefix}/open" method="post" target="_blank" rel="noopener noreferrer">${fields}<button>${state === "stopped" || state === "expired" ? "Reopen preview" : "Open preview"}</button></form>` : ""}${state === "running" ? `<form action="${prefix}/stop" method="post">${fields}<button>Stop preview</button></form>` : ""}</section>`;
}
