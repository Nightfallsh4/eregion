import { randomBytes, timingSafeEqual } from "node:crypto";
import { unlinkSync } from "node:fs";
import { resolve } from "node:path";
import { MutationWithheldError } from "./maintenance.js";
import { readPrivateControl, writePrivateControl } from "./service-control.js";

const MAX_BYTES = 64 * 1024;
const endpoint = (configPath: string) =>
	`${resolve(configPath)}.local-control.json`;
type ControlAddress = { port: number; token: string };

/** The endpoint and its independent random credential are accessible only to the state owner. */
export function startLocalControl(
	configPath: string,
	handle: (input: unknown) => unknown | Promise<unknown>,
) {
	const token = randomBytes(32).toString("hex");
	const bytes = Buffer.from(token);
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		maxRequestBodySize: MAX_BYTES,
		idleTimeout: 120,
		async fetch(request, server) {
			const url = new URL(request.url);
			if (
				url.origin !== `http://127.0.0.1:${server.port}` ||
				url.pathname !== "/command" ||
				request.method !== "POST" ||
				request.headers.has("origin")
			)
				return new Response(null, { status: 404 });
			const candidate = Buffer.from(
				request.headers.get("x-eregion-local-control") ?? "",
			);
			if (
				candidate.length !== bytes.length ||
				!timingSafeEqual(candidate, bytes)
			)
				return new Response(null, { status: 401 });
			if (request.headers.get("content-type") !== "application/json")
				return new Response(null, { status: 415 });
			try {
				return Response.json({ result: await handle(await request.json()) });
			} catch (error) {
				const retriable = error instanceof MutationWithheldError;
				return Response.json(
					{
						error:
							error instanceof Error ? error.message : "Local command blocked",
					},
					{
						status: retriable ? 503 : 409,
						headers: retriable ? { "Retry-After": "5" } : {},
					},
				);
			}
		},
	});
	try {
		writePrivateControl(endpoint(configPath), { port: server.port, token });
	} catch (error) {
		server.stop(true);
		throw error;
	}
	return async () => {
		try {
			unlinkSync(endpoint(configPath));
		} finally {
			await server.stop(false);
		}
	};
}

export async function sendLocalCommand(
	configPath: string,
	input: unknown,
): Promise<string[]> {
	const address = readPrivateControl<ControlAddress>(endpoint(configPath));
	if (
		!address ||
		!Number.isInteger(address.port) ||
		address.port < 1 ||
		address.port > 65535 ||
		!/^[a-f0-9]{64}$/.test(address.token)
	)
		throw new Error(
			"Factory writer is held but local control is unavailable; retry once startup completes",
		);
	const body = JSON.stringify(input);
	if (Buffer.byteLength(body) > MAX_BYTES)
		throw new Error("Local command is too large");
	let response: Response;
	try {
		response = await fetch(`http://127.0.0.1:${address.port}/command`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-eregion-local-control": address.token,
			},
			body,
			redirect: "error",
			proxy: false,
			signal: AbortSignal.timeout(120_000),
		});
	} catch {
		throw new Error(
			"Factory local control is unavailable; check command status before retrying",
		);
	}
	const reply = await response.json().catch(() => null);
	if (!response.ok)
		throw new Error(
			typeof reply?.error === "string"
				? reply.error
				: "Factory local command rejected",
		);
	if (
		!Array.isArray(reply?.result) ||
		!reply.result.every((line: unknown) => typeof line === "string")
	)
		throw new Error("Invalid local control reply");
	return reply.result;
}
