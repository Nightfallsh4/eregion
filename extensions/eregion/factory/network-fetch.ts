import { lookup } from "node:dns/promises";
import { request as http } from "node:http";
import { request as https } from "node:https";
import { isIP } from "node:net";
import { type Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { checkServerIdentity } from "node:tls";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import {
	isPublicAddress,
	type DocumentPhaseBinding,
	type NetworkAddress,
} from "./network-policy.js";

const MAX_URL = 2048;
const MAX_REDIRECTS = 5;
const MAX_WIRE = 2 * 1024 * 1024;
const MAX_TEXT = 256 * 1024;
const DEFAULT_TIMEOUT = 8000;
const MAX_ACTIVE = 4;
const truncatedBody = new Error("truncated");
const redirects = new Set([301, 302, 303, 307, 308]);
const blockers = {
	"grant-required": "An active documentation phase grant is required",
	"unsupported-url":
		"Use a public HTTP(S) URL without credentials and on an enrolled port",
	"public-address-required":
		"The destination did not resolve exclusively to public addresses",
	"redirect-limit": "The document exceeded the redirect limit",
	"response-too-large": "The document exceeded the transfer limit",
	"unsupported-content":
		"The destination did not return a supported text document",
	"document-timeout": "The documentation request timed out",
	"fetch-failed":
		"The documentation destination could not be reached; check DNS, TLS and availability",
	"fetch-busy": "Too many documentation requests are active",
} as const;
type FetchBlocker = keyof typeof blockers;
const fail = (code: FetchBlocker) => new DocumentFetchError(code);
class DocumentFetchError extends Error {
	constructor(readonly code: FetchBlocker) {
		super(`${code}: ${blockers[code]}`);
	}
}
export interface PublicDocumentResponse {
	status: number;
	headers: Record<string, string | string[] | undefined>;
	body: Readable;
}
export type PublicDocumentConnection = (
	url: URL,
	target: NetworkAddress,
	signal: AbortSignal,
) => Promise<PublicDocumentResponse>;
const hostname = (url: URL) => url.hostname.replace(/^\[|\]$/g, "");

/** Connect only to the validated numeric address; HTTP Host and TLS identity remain the URL's origin. */
export const connectPublicDocument: PublicDocumentConnection = (
	url,
	target,
	signal,
) =>
	new Promise((resolve, reject) => {
		const secure = url.protocol === "https:";
		const open = secure ? https : http;
		const host = hostname(url);
		const request = open(
			{
				hostname: target.address,
				port: url.port || (secure ? 443 : 80),
				path: `${url.pathname}${url.search}`,
				method: "GET",
				agent: false,
				signal,
				maxHeaderSize: 16 * 1024,
				...(secure
					? {
							rejectUnauthorized: true,
							servername: isIP(host) ? "" : host,
							checkServerIdentity: (
								_name: string,
								cert: Parameters<typeof checkServerIdentity>[1],
							) => checkServerIdentity(host, cert),
						}
					: {}),
				headers: {
					host: url.host,
					"user-agent": "EregionFactoryDocumentation/1",
					accept:
						"text/html, text/plain, text/markdown, application/json, application/xml",
					"accept-encoding": "gzip, br, deflate",
				},
			},
			(res) =>
				resolve({
					status: res.statusCode ?? 0,
					headers: res.headers,
					body: res,
				}),
		);
		request.on("error", reject);
		request.end();
	});

function parseUrl(
	raw: string,
	httpPorts: ReadonlySet<number>,
	httpsPorts: ReadonlySet<number>,
	base?: URL,
) {
	if (
		typeof raw !== "string" ||
		!raw ||
		Buffer.byteLength(raw) > MAX_URL ||
		[...raw].some(
			(char) => char <= " " || char.charCodeAt(0) === 127 || char === "\\",
		)
	)
		throw fail("unsupported-url");
	let url: URL;
	try {
		url = new URL(raw, base);
	} catch {
		throw fail("unsupported-url");
	}
	const secure = url.protocol === "https:";
	if (
		(!secure && url.protocol !== "http:") ||
		!url.hostname ||
		url.username ||
		url.password ||
		!(secure ? httpsPorts : httpPorts).has(
			Number(url.port || (secure ? 443 : 80)),
		)
	)
		throw fail("unsupported-url");
	url.hash = "";
	if (Buffer.byteLength(url.href) > MAX_URL) throw fail("unsupported-url");
	return url;
}

function abortable<T>(value: Promise<T>, signal: AbortSignal) {
	return new Promise<T>((resolve, reject) => {
		const stop = () => reject(signal.reason);
		signal.addEventListener("abort", stop, { once: true });
		if (signal.aborted) stop();
		void value
			.then(resolve, reject)
			.finally(() => signal.removeEventListener("abort", stop));
	});
}

function header(value: string | string[] | undefined): string | undefined {
	if (Array.isArray(value)) throw fail("unsupported-content");
	return value;
}

async function documentBody(
	response: PublicDocumentResponse,
	maxBytes: number,
	signal: AbortSignal,
) {
	const advertised = header(response.headers["content-length"]);
	if (
		advertised &&
		(!/^\d+$/.test(advertised) || Number(advertised) > MAX_WIRE)
	)
		throw fail("response-too-large");
	const media = header(response.headers["content-type"])
		?.split(";")[0]
		.trim()
		.toLowerCase();
	if (
		!media ||
		!/^(?:text\/[a-z0-9.+-]+|application\/(?:json|xml|xhtml\+xml))$/.test(media)
	)
		throw fail("unsupported-content");
	const contentEncoding =
		header(response.headers["content-encoding"])?.trim().toLowerCase() ??
		"identity";
	const decode =
		contentEncoding === "gzip"
			? createGunzip()
			: contentEncoding === "br"
				? createBrotliDecompress()
				: contentEncoding === "deflate"
					? createInflate()
					: undefined;
	if (!decode && contentEncoding !== "identity")
		throw fail("unsupported-content");
	let wire = 0;
	let read = 0;
	let truncated = false;
	const parts: Buffer[] = [];
	const limit = new Transform({
		transform(chunk: Buffer, _enc, cb) {
			wire += chunk.byteLength;
			if (wire > MAX_WIRE) cb(fail("response-too-large"));
			else cb(null, chunk);
		},
	});
	const collect = new Writable({
		write(chunk: Buffer, _enc, cb) {
			const remaining = maxBytes - read;
			parts.push(chunk.subarray(0, remaining));
			read += chunk.byteLength;
			if (read > maxBytes) cb(truncatedBody);
			else cb();
		},
	});
	try {
		await pipeline(
			[response.body, limit, ...(decode ? [decode] : []), collect],
			{ signal },
		);
	} catch (error) {
		if (error !== truncatedBody) throw error;
		truncated = true;
	}
	return {
		text: new TextDecoder().decode(Buffer.concat(parts), { stream: truncated }),
		contentType: media,
		truncated,
	};
}

/** Owner-side primitive. `grant` must return the same live, revocable signal for this exact phase. */
export function createPublicDocumentFetcher(options: {
	grant: (binding: DocumentPhaseBinding) => AbortSignal | undefined;
	extraHttpPorts?: readonly number[];
	extraHttpsPorts?: readonly number[];
	timeoutMs?: number;
	resolve?: (hostname: string) => Promise<NetworkAddress[]>;
	connect?: PublicDocumentConnection;
}) {
	const ports = (base: number, extra: readonly number[] = []) => {
		if (
			extra.length > 16 ||
			!extra.every(
				(port) => Number.isInteger(port) && port >= 1 && port <= 65535,
			)
		)
			throw new Error("Invalid enrolled documentation ports");
		return new Set([base, ...extra]);
	};
	const httpPorts = ports(80, options.extraHttpPorts);
	const httpsPorts = ports(443, options.extraHttpsPorts);
	const connect = options.connect ?? connectPublicDocument;
	const resolve = options.resolve ?? ((host) => lookup(host, { all: true }));
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT;
	if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000)
		throw new Error("Invalid documentation deadline");
	let active = 0;
	return async function fetchPublicDocument(
		binding: DocumentPhaseBinding,
		input: { url: string; maxBytes?: number },
	) {
		const grant =
			binding.role === "get-docs" ? options.grant(binding) : undefined;
		if (!grant || grant.aborted) throw fail("grant-required");
		if (active >= MAX_ACTIVE) throw fail("fetch-busy");
		const maxBytes = input.maxBytes ?? MAX_TEXT;
		if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_TEXT)
			throw fail("response-too-large");
		const timeout = AbortSignal.timeout(timeoutMs);
		const signal = AbortSignal.any([grant, timeout]);
		const assertGrant = () => {
			if (grant.aborted || options.grant(binding) !== grant)
				throw fail("grant-required");
			signal.throwIfAborted();
		};
		active++;
		try {
			let url = parseUrl(input.url, httpPorts, httpsPorts);
			for (let depth = 0; depth <= MAX_REDIRECTS; depth++) {
				assertGrant();
				const host = hostname(url);
				const family = isIP(host);
				const addresses = family
					? [{ address: host, family }]
					: await abortable(resolve(host), signal);
				if (
					!addresses.length ||
					addresses.length > 64 ||
					addresses.some((address) => !isPublicAddress(address))
				)
					throw fail("public-address-required");
				assertGrant();
				const response = await abortable(
					connect(url, addresses[0], signal),
					signal,
				);
				try {
					assertGrant();
					if (redirects.has(response.status)) {
						const redirect = header(response.headers.location);
						if (!redirect || depth === MAX_REDIRECTS)
							throw fail("redirect-limit");
						url = parseUrl(redirect, httpPorts, httpsPorts, url);
						continue;
					}
					if (response.status !== 200) throw fail("fetch-failed");
					const result = await documentBody(response, maxBytes, signal);
					assertGrant();
					return { finalUrl: url.href, ...result, untrusted: true as const };
				} finally {
					response.body.destroy();
				}
			}
			throw fail("redirect-limit");
		} catch (error) {
			if (grant.aborted) throw fail("grant-required");
			if (timeout.aborted) throw fail("document-timeout");
			throw error instanceof DocumentFetchError ? error : fail("fetch-failed");
		} finally {
			active--;
		}
	};
}
