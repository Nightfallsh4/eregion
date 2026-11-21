import { createHash } from "node:crypto";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { readBoundedBytes } from "./files.js";
import { STATIC_WEB_RECIPE } from "./project-recipes.js";

const mime: Readonly<Record<string, string>> = Object.freeze({
	html: "text/html; charset=utf-8",
	css: "text/css; charset=utf-8",
	js: "text/javascript; charset=utf-8",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	webp: "image/webp",
	gif: "image/gif",
	ico: "image/x-icon",
	woff2: "font/woff2",
});
const pathPart = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/;
export const STATIC_PREVIEW_CSP =
	"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'none'; worker-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox allow-scripts allow-same-origin";
export const MAX_PREVIEW_BUNDLE = 192 * 1024;
const MAX_ASSETS_BYTES = 128 * 1024;
export const PREVIEW_RECIPE_DIGEST = createHash("sha256")
	.update(
		JSON.stringify([STATIC_WEB_RECIPE, 1, "public", STATIC_PREVIEW_CSP, mime]),
	)
	.digest("hex");
export const previewDigest = (bytes: string | Uint8Array) =>
	createHash("sha256").update(bytes).digest("hex");
export const previewMime = (path: string) => {
	const ext = path.split(".").pop() ?? "";
	return Object.hasOwn(mime, ext) ? mime[ext] : undefined;
};
export function safePreviewPath(path: string): boolean {
	return (
		path.length <= 1024 &&
		path.split("/").every((part) => pathPart.test(part) && !part.endsWith("."))
	);
}
export type StaticBundle = [path: string, base64: string][];
export function packStaticPreview(checkout: string): Buffer {
	const root = join(checkout, "public");
	const files: StaticBundle = [];
	let bytes = 0,
		entries = 0;
	function visit(dir: string, prefix: string, depth: number) {
		if (
			depth > 12 ||
			!lstatSync(dir).isDirectory() ||
			realpathSync(dir) !== dir
		)
			throw new Error("Unsafe preview directory");
		for (const name of readdirSync(dir).sort()) {
			const key = prefix + name;
			if (++entries > 512 || !safePreviewPath(key))
				throw new Error("Unsafe or oversized preview tree");
			const path = join(dir, name),
				info = lstatSync(path);
			if (info.isDirectory()) visit(path, `${key}/`, depth + 1);
			else {
				if (
					!info.isFile() ||
					info.nlink !== 1 ||
					!previewMime(key) ||
					bytes + info.size > MAX_ASSETS_BYTES
				)
					throw new Error("Unsupported or oversized static preview asset");
				bytes += info.size;
				files.push([
					key,
					readBoundedBytes(path, MAX_ASSETS_BYTES).toString("base64"),
				]);
			}
		}
	}
	visit(root, "", 0);
	if (!files.some(([name]) => name === "index.html"))
		throw new Error("Static web recipe requires public/index.html");
	const bundle = Buffer.from(JSON.stringify(files));
	if (bundle.byteLength > MAX_PREVIEW_BUNDLE)
		throw new Error("Static preview bundle exceeded its byte limit");
	return bundle;
}
export function loadStaticBundle(
	data: Uint8Array,
	expectedDigest: string,
): Map<string, Buffer> {
	if (
		data.byteLength > MAX_PREVIEW_BUNDLE ||
		previewDigest(data) !== expectedDigest
	)
		throw new Error("Preview artifact has changed");
	const parsed = JSON.parse(Buffer.from(data).toString());
	if (!Array.isArray(parsed) || parsed.length > 512)
		throw new Error("Invalid preview artifact");
	const files = new Map<string, Buffer>();
	let total = 0;
	for (const entry of parsed) {
		if (
			!Array.isArray(entry) ||
			entry.length !== 2 ||
			typeof entry[0] !== "string" ||
			typeof entry[1] !== "string" ||
			!safePreviewPath(entry[0]) ||
			!previewMime(entry[0]) ||
			files.has(entry[0])
		)
			throw new Error("Unsafe preview bundle path");
		const bytes = Buffer.from(entry[1], "base64");
		if (
			bytes.toString("base64") !== entry[1] ||
			total + bytes.length > MAX_ASSETS_BYTES
		)
			throw new Error("Invalid preview asset size");
		total += bytes.length;
		files.set(entry[0], bytes);
	}
	if (!files.has("index.html")) throw new Error("Preview entry point missing");
	return files;
}
