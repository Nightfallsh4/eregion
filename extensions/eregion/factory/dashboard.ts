import { randomUUID, timingSafeEqual } from "node:crypto";

export interface DashboardSnapshot {
	tasks: Array<{ id?: unknown; title?: unknown }>;
	events: Array<{ cursor?: unknown; summary?: unknown }>;
}
export interface DashboardServices {
	secret: string;
	snapshot: () => DashboardSnapshot;
	submitTask?: (input: Record<string, unknown>) => unknown;
	requestQuestion?: (input: Record<string, unknown>) => unknown;
	resolveRequest?: (
		requestId: string,
		version: number,
		decision: Record<string, unknown>,
	) => unknown;
}
const origin = "http://127.0.0.1:4318";
const escapeHtml = (value: unknown) =>
	String(value ?? "")
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");

export function getDashboardSnapshot(
	services: DashboardServices,
): DashboardSnapshot {
	return services.snapshot();
}
export function createDashboardHandler(
	services: DashboardServices,
): (request: Request) => Promise<Response> {
	const sessions = new Set<string>();
	const authenticated = (request: Request) =>
		(request.headers.get("cookie") ?? "")
			.split(/;\s*/)
			.some((part) => sessions.has(part.replace(/^eregion_session=/, "")));
	const json = (value: unknown, status = 200) =>
		new Response(JSON.stringify(value), {
			status,
			headers: {
				"content-type": "application/json",
				"cache-control": "no-store",
			},
		});
	return async (request) => {
		const url = new URL(request.url);
		if (url.hostname !== "127.0.0.1")
			return new Response("Not found", { status: 404 });
		if (url.pathname === "/session" && request.method === "POST") {
			if (request.headers.get("origin") !== origin)
				return new Response("Forbidden", { status: 403 });
			const supplied = String(
				((await request.json().catch(() => ({}))) as { secret?: unknown })
					.secret ?? "",
			);
			const expected = Buffer.from(services.secret);
			const actual = Buffer.from(supplied);
			if (
				expected.length !== actual.length ||
				!timingSafeEqual(expected, actual)
			)
				return new Response("Unauthorized", { status: 401 });
			const token = randomUUID();
			sessions.add(token);
			return new Response(null, {
				status: 204,
				headers: {
					"set-cookie": `eregion_session=${token}; HttpOnly; SameSite=Strict; Path=/`,
				},
			});
		}
		if (!authenticated(request))
			return new Response("Unauthorized", { status: 401 });
		if (request.method !== "GET" && request.headers.get("origin") !== origin)
			return new Response("Forbidden", { status: 403 });
		const snapshot = services.snapshot();
		if (url.pathname === "/api/portfolio" && request.method === "GET")
			return json(snapshot);
		if (url.pathname.startsWith("/api/tasks/") && request.method === "GET") {
			const task = snapshot.tasks.find(
				(item) => item.id === url.pathname.slice("/api/tasks/".length),
			);
			return task ? json(task) : new Response("Not found", { status: 404 });
		}
		if (url.pathname === "/api/tasks" && request.method === "POST") {
			if (!services.submitTask)
				return new Response("Not implemented", { status: 501 });
			const input = (await request.json().catch(() => null)) as Record<
				string,
				unknown
			> | null;
			if (!input) return new Response("Invalid task", { status: 400 });
			try {
				return json(services.submitTask(input), 201);
			} catch {
				return new Response("Invalid task", { status: 400 });
			}
		}
		if (url.pathname === "/api/requests" && request.method === "POST") {
			if (!services.requestQuestion)
				return new Response("Not implemented", { status: 501 });
			const input = (await request.json().catch(() => null)) as Record<
				string,
				unknown
			> | null;
			if (!input) return new Response("Invalid request", { status: 400 });
			try {
				return json(services.requestQuestion(input), 201);
			} catch {
				return new Response("Invalid request", { status: 400 });
			}
		}
		const resolution = /^\/api\/requests\/([^/]+)\/resolve$/.exec(url.pathname);
		if (resolution && request.method === "POST") {
			if (!services.resolveRequest)
				return new Response("Not implemented", { status: 501 });
			const input = (await request.json().catch(() => null)) as {
				version?: unknown;
				decision?: Record<string, unknown>;
			} | null;
			const version = input?.version;
			if (
				!input ||
				typeof version !== "number" ||
				!Number.isSafeInteger(version) ||
				!input.decision
			)
				return new Response("Invalid resolution", { status: 400 });
			try {
				return json(
					services.resolveRequest(resolution[1], version, input.decision),
				);
			} catch (error) {
				return new Response("Conflict", {
					status:
						error instanceof Error && /stale/i.test(error.message) ? 409 : 400,
				});
			}
		}
		if (url.pathname === "/api/events" && request.method === "GET") {
			const after = Number(url.searchParams.get("after") ?? "0");
			return json({
				events: snapshot.events
					.filter((event) => Number(event.cursor) > after)
					.sort((a, b) => Number(a.cursor) - Number(b.cursor)),
			});
		}
		if (url.pathname === "/" && request.method === "GET")
			return new Response(
				`<!doctype html><meta charset=utf-8><title>Eregion Factory</title><main><h1>Portfolio</h1><ul>${snapshot.tasks.map((task) => `<li>${escapeHtml(task.title)}</li>`).join("")}</ul></main>`,
				{
					headers: {
						"content-type": "text/html; charset=utf-8",
						"content-security-policy":
							"default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'",
					},
				},
			);
		return new Response("Not found", { status: 404 });
	};
}
