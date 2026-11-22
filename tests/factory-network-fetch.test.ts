import { expect, test } from "bun:test";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import {
	createPublicDocumentFetcher,
	type PublicDocumentConnection,
} from "../extensions/eregion/factory/network-fetch.js";
import type { DocumentPhaseBinding } from "../extensions/eregion/factory/network-policy.js";

const docs: DocumentPhaseBinding = {
	installationId: "factory",
	taskId: "task",
	jobId: "job",
	role: "get-docs",
	phaseId: "phase-docs",
	attempt: 2,
	policyRevision: 9,
};
const publicIp = { address: "93.184.216.34", family: 4 };
const otherPublicIp = { address: "1.1.1.1", family: 4 };
const html = (text: string) => ({
	status: 200,
	headers: { "content-type": "text/html; charset=utf-8" },
	body: Readable.from([Buffer.from(text)]),
});
function fixture() {
	const controller = new AbortController();
	const connected: string[] = [];
	let resolver = (_host: string) => Promise.resolve([publicIp]);
	let connection: PublicDocumentConnection = async () =>
		html("Public docs — fixture");
	const fetch = createPublicDocumentFetcher({
		grant: (binding) =>
			JSON.stringify(binding) === JSON.stringify(docs)
				? controller.signal
				: undefined,
		resolve: (hostname) => resolver(hostname),
		connect: async (url, target, signal) => {
			connected.push(`${url.protocol}//${url.host} via ${target.address}`);
			return connection(url, target, signal);
		},
		timeoutMs: 100,
	});
	return {
		controller,
		fetch,
		connected,
		resolve: (next: typeof resolver) => {
			resolver = next;
		},
		connect: (next: PublicDocumentConnection) => {
			connection = next;
		},
	};
}

test("normal redirects and HTTPS use pinned DNS answers and return explicitly untrusted document text", async () => {
	const f = fixture();
	let calls = 0;
	f.resolve(async () => [calls++ ? otherPublicIp : publicIp]);
	f.connect(async (url) =>
		url.protocol === "http:"
			? {
					status: 301,
					headers: { location: "https://docs.example/guide" },
					body: Readable.from([]),
				}
			: html("Public docs — fixture"),
	);
	const result = await f.fetch(docs, { url: "http://docs.example/" });
	expect(result).toEqual({
		finalUrl: "https://docs.example/guide",
		contentType: "text/html",
		text: "Public docs — fixture",
		truncated: false,
		untrusted: true,
	});
	expect(f.connected).toEqual([
		"http://docs.example via 93.184.216.34",
		"https://docs.example via 1.1.1.1",
	]);
	expect(calls).toBe(2);
});

test("refuses mixed answers and unusual private literal spellings before connecting", async () => {
	const f = fixture();
	f.resolve(async () => [publicIp, { address: "10.0.0.5", family: 4 }]);
	for (const url of [
		"https://docs.example",
		"http://127.0.0.1",
		"http://2130706433",
		"http://0x7f000001",
		"http://0177.1",
		"http://169.254.169.254",
		"http://168.63.129.16",
		"http://169.254.170.2",
		"http://100.100.100.200",
		"http://[::1]",
		"https://[::ffff:7f00:1]",
		"http://[fd00:ec2::254]",
		"http://[fe80::a]",
		"http://224.0.0.1",
		"http://[ff02::1]",
		"http://0.0.0.0",
		"http://[::]",
		"http://[2002:7f00:1::]",
		"http://[64:ff9b::a9fe:a9fe]",
	])
		await expect(f.fetch(docs, { url })).rejects.toThrow(
			"public-address-required",
		);
	expect(f.connected).toEqual([]);
});

test("validates scheme, URL credentials, ports, redirects and revocation at each hop", async () => {
	const f = fixture();
	for (const url of [
		"ftp://docs.example/file",
		"https://user:password@docs.example/",
		"http://docs.example:8080/",
	])
		await expect(f.fetch(docs, { url })).rejects.toThrow("unsupported-url");
	f.connect(async () => ({
		status: 302,
		headers: { location: "http://169.254.169.254/latest" },
		body: Readable.from([]),
	}));
	try {
		await f.fetch(docs, { url: "https://docs.example/" });
		throw new Error("must reject");
	} catch (error) {
		expect(String(error)).toContain("public-address-required");
		expect(String(error)).not.toContain("169.254");
	}
	expect(f.connected).toHaveLength(1);
	f.connect(async () => ({
		status: 307,
		headers: { location: "/loop" },
		body: Readable.from([]),
	}));
	await expect(f.fetch(docs, { url: "https://docs.example/" })).rejects.toThrow(
		"redirect-limit",
	);
	const stopped = f.connected.length;
	await expect(
		f.fetch({ ...docs, role: "builder" } as unknown as DocumentPhaseBinding, {
			url: "https://docs.example/",
		}),
	).rejects.toThrow("grant-required");
	await expect(
		f.fetch({ ...docs, attempt: 3 }, { url: "https://docs.example/" }),
	).rejects.toThrow("grant-required");
	f.controller.abort();
	await expect(f.fetch(docs, { url: "https://docs.example/" })).rejects.toThrow(
		"grant-required",
	);
	expect(f.connected).toHaveLength(stopped);
});

test("caps decoded and compressed bytes, and times out if DNS never returns", async () => {
	const f = fixture();
	f.connect(async () => ({
		status: 200,
		headers: { "content-type": "text/plain", "content-encoding": "gzip" },
		body: Readable.from([gzipSync("z".repeat(1024 * 1024))]),
	}));
	await expect(
		f.fetch(docs, { url: "https://docs.example/", maxBytes: 32 }),
	).resolves.toMatchObject({ text: "z".repeat(32), truncated: true });
	f.connect(async () => ({
		status: 200,
		headers: { "content-type": "text/plain", "content-length": "9000000" },
		body: Readable.from([]),
	}));
	await expect(f.fetch(docs, { url: "https://docs.example/" })).rejects.toThrow(
		"response-too-large",
	);
	f.resolve(() => new Promise(() => {}));
	await expect(f.fetch(docs, { url: "https://docs.example/" })).rejects.toThrow(
		"document-timeout",
	);
});

test("revocation aborts an in-progress public request and does not return partial content", async () => {
	const f = fixture();
	f.connect(async (_url, _target, signal) => {
		const body = new Readable({
			read() {
				this.push("secret-partial");
				f.controller.abort();
			},
		});
		signal.addEventListener("abort", () => body.destroy(), { once: true });
		return { status: 200, headers: { "content-type": "text/plain" }, body };
	});
	await expect(f.fetch(docs, { url: "https://docs.example/" })).rejects.toThrow(
		"grant-required",
	);
});
