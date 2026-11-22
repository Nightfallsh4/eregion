import { timingSafeEqual } from "node:crypto";
import type { UpdateReceiver } from "./update-approval.js";
import {
	digestPattern,
	updateId,
	type UpdateJournal,
	type UpdateReceipt,
} from "./update-journal.js";
import {
	UpdateAuthorizationRejected,
	type FactoryUpdater,
	type UpdateHost,
} from "./update-switch.js";

type Address = { port: number; token: string };
function assertAddress(address: Address) {
	if (
		!Number.isSafeInteger(address.port) ||
		address.port < 1 ||
		address.port > 65535 ||
		!digestPattern.test(address.token)
	)
		throw new Error("Invalid owner-enrolled updater channel");
}
export function connectUpdateReceiver(address: Address): UpdateReceiver {
	assertAddress(address);
	const { port, token } = address;
	const call = async <T>(operation: string, input: unknown): Promise<T> => {
		const response = await fetch(`http://127.0.0.1:${port}/${operation}`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-eregion-update": token,
			},
			body: JSON.stringify(input),
			signal: AbortSignal.timeout(5_000),
			redirect: "error",
			proxy: false,
		});
		if (response.status === 422) throw new UpdateAuthorizationRejected();
		if (!response.ok)
			throw new Error("Owner-controlled updater did not accept the request");
		return (await response.json()).result as T;
	};
	return {
		selection: (id) => call("selection", id),
		accept: (receipt) => call("accept", receipt),
		history: () => call("history", null),
		withdraw: (id) => call("withdraw", id),
		quickFixEligible: (candidateId, policyRevision) =>
			call("quick-fix-eligible", { candidateId, policyRevision }),
	};
}
export function startUpdateReceiver(options: {
	address: Address;
	installationId: string;
	updater: FactoryUpdater;
	journal: UpdateJournal;
	host: UpdateHost;
}) {
	const { address, installationId, updater, journal, host } = options;
	assertAddress(address);
	return Bun.serve({
		hostname: "127.0.0.1",
		port: address.port,
		maxRequestBodySize: 64 * 1024,
		async fetch(request) {
			const url = new URL(request.url);
			const token = Buffer.from(request.headers.get("x-eregion-update") ?? "");
			if (
				url.origin !== `http://127.0.0.1:${address.port}` ||
				request.method !== "POST" ||
				request.headers.has("origin") ||
				request.headers.get("content-type") !== "application/json" ||
				token.length !== 64 ||
				!timingSafeEqual(token, Buffer.from(address.token))
			)
				return new Response(null, { status: 403 });
			try {
				const input: unknown = await request.json();
				switch (url.pathname) {
					case "/selection":
						if (input === installationId)
							return Response.json({ result: await host.selection() });
						break;
					case "/history":
						return Response.json({
							result: journal
								.list()
								.filter(
									({ intent }) =>
										intent.targetInstallationId === installationId,
								)
								.slice(-1000),
						});
					case "/quick-fix-eligible": {
						const { candidateId, policyRevision } = (input ?? {}) as {
							candidateId?: string;
							policyRevision?: number;
						};
						if (
							typeof candidateId === "string" &&
							updateId.test(candidateId) &&
							Number.isSafeInteger(policyRevision)
						)
							return Response.json({
								result: Boolean(
									await host.quickFixEligible?.(candidateId, policyRevision!),
								),
							});
						break;
					}
					case "/withdraw":
						if (typeof input === "string" && updateId.test(input))
							return Response.json({ result: updater.withdraw(input) });
						break;
					case "/accept": {
						const receipt = input as UpdateReceipt | undefined;
						if (
							receipt?.intent?.targetInstallationId === installationId &&
							updateId.test(receipt.intent.intentId)
						)
							return Response.json({ result: await updater.accept(receipt) });
						break;
					}
				}
			} catch (error) {
				return new Response(null, {
					status: error instanceof UpdateAuthorizationRejected ? 422 : 409,
				});
			}
			return new Response(null, { status: 400 });
		},
	});
}
