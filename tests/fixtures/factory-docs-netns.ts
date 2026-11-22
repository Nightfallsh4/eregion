import { writeFileSync } from "node:fs";
import { createPublicDocumentFetcher } from "../../extensions/eregion/factory/network-fetch.js";
import type { DocumentPhaseBinding } from "../../extensions/eregion/factory/network-policy.js";

const fixtureAddress = "93.184.216.34";
const privateAddress = "10.55.0.2";
const metadataAddress = "169.254.169.254";
const port = 4080;
const tlsPort = 4443;
const entry = process.argv[2];
if (entry === "server") {
	const handler = (req: Request) => {
		const url = new URL(req.url);
		if (url.pathname === "/redirect")
			return new Response(null, {
				status: 302,
				headers: { location: `http://${metadataAddress}:${port}/` },
			});
		if (
			![port, tlsPort].some(
				(value) => url.host === `docs.fixture.invalid:${value}`,
			)
		)
			return new Response("negative control", { status: 400 });
		return new Response("Pinned public documentation fixture", {
			headers: { "content-type": "text/plain" },
		});
	};
	const server = Bun.serve({ hostname: "0.0.0.0", port, fetch: handler });
	const secure = Bun.serve({
		hostname: "0.0.0.0",
		port: tlsPort,
		tls: { key: Bun.file(process.argv[4]), cert: Bun.file(process.argv[5]) },
		fetch: handler,
	});
	writeFileSync(process.argv[3], "ready");
	await new Promise<void>((resolve) => process.once("SIGTERM", resolve));
	server.stop(true);
	secure.stop(true);
} else if (entry === "client") {
	const binding: DocumentPhaseBinding = {
		installationId: "fixture",
		taskId: "task",
		jobId: "job",
		role: "get-docs",
		phaseId: "docs",
		attempt: 1,
		policyRevision: 1,
	};
	const active = new AbortController();
	const fetch = createPublicDocumentFetcher({
		grant: () => active.signal,
		extraHttpPorts: [port],
		extraHttpsPorts: [tlsPort],
		resolve: async (host) => [
			{
				address:
					host === "private.fixture.invalid" ? privateAddress : fixtureAddress,
				family: 4,
			},
		],
	});
	const result = await fetch(binding, {
		url: `http://docs.fixture.invalid:${port}/`,
	});
	if (
		result.text !== "Pinned public documentation fixture" ||
		result.truncated ||
		!result.untrusted
	)
		throw new Error(
			"Did not reach the pinned public-address-equivalent fixture",
		);
	const tls = await fetch(binding, {
		url: `https://docs.fixture.invalid:${tlsPort}/`,
	});
	if (tls.text !== result.text)
		throw new Error("Expected TLS to preserve the original DNS identity");
	let tlsRejected = false;
	try {
		await fetch(binding, {
			url: `https://wrong-name.fixture.invalid:${tlsPort}/`,
		});
	} catch (error) {
		tlsRejected = String(error).includes("fetch-failed");
	}
	if (!tlsRejected)
		throw new Error("Mismatching TLS origin certificate did not fail closed");
	for (const url of [
		`http://docs.fixture.invalid:${port}/redirect`,
		`http://private.fixture.invalid:${port}/`,
		`http://${privateAddress}:${port}/`,
		`http://[fd00::2]:${port}/`,
		`http://127.0.0.1:${port}/`,
	]) {
		let blocked = false;
		try {
			await fetch(binding, { url });
		} catch (error) {
			blocked = String(error).includes("public-address-required");
		}
		if (!blocked)
			throw new Error(
				"Private documentation destination was not rejected at the policy boundary",
			);
	}
} else throw new Error("Unknown disposable fixture step");
