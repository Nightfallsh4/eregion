#!/usr/bin/node
// Owner-installed trusted static recipe; candidate files are data, never code here.
import {
	constants,
	lstatSync,
	openSync,
	closeSync,
	fstatSync,
	readdirSync,
	readSync,
} from "node:fs";
import { join } from "node:path";

const limit = 128 * 1024;
const allowed = new Set([
	"html",
	"css",
	"js",
	"png",
	"jpg",
	"jpeg",
	"webp",
	"gif",
	"ico",
	"woff2",
]);
try {
	const args = process.argv.slice(2);
	if (
		args.length &&
		(args.length !== 1 || !["--preview-bundle", "--scaffold"].includes(args[0]))
	)
		throw new Error();
	const candidates =
		process.env.EREGION_CANDIDATES === undefined
			? null
			: JSON.parse(process.env.EREGION_CANDIDATES);
	if (args[0] === "--scaffold") {
		if (!Array.isArray(candidates) || candidates.length !== 0)
			throw new Error();
		process.stdout.write(
			JSON.stringify({
				"README.md":
					"# Static web app\n\nKeep the app in public/ with local assets only. No package installation or server is needed.\n",
				"public/index.html":
					'<!doctype html>\n<html lang="en"><meta charset="utf-8"><title>Local web app</title><main><h1>Local web app</h1><button type="button">Count: 0</button></main><script src="./app.js" defer></script></html>\n',
				"public/app.js":
					"let count = 0; const button = document.querySelector('button');\nbutton.addEventListener('click', () => { button.textContent = 'Count: ' + ++count; });\n",
			}),
		);
		process.exit(0);
	}
	if (
		candidates &&
		(candidates.length !== 1 ||
			!/^\/repos\/[A-Za-z0-9_-]{1,100}$/.test(candidates[0].path))
	)
		throw new Error();
	const root = join(candidates?.[0]?.path ?? process.cwd(), "public");
	const files = [];
	let entries = 0,
		size = 0;
	function collect(directory, prefix, depth) {
		if (depth > 12 || !lstatSync(directory).isDirectory()) throw new Error();
		for (const name of readdirSync(directory).sort()) {
			const key = prefix + name;
			if (
				++entries > 512 ||
				key.length > 1024 ||
				!/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/.test(name) ||
				name.endsWith(".")
			)
				throw new Error();
			const path = join(directory, name),
				info = lstatSync(path);
			if (info.isDirectory()) collect(path, `${key}/`, depth + 1);
			else {
				if (
					!info.isFile() ||
					info.nlink !== 1 ||
					!allowed.has(name.split(".").at(-1))
				)
					throw new Error();
				const fd = openSync(
					path,
					constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
				);
				try {
					const stat = fstatSync(fd);
					if (!stat.isFile() || stat.nlink !== 1 || size + stat.size > limit)
						throw new Error();
					size += stat.size;
					const bytes = Buffer.alloc(stat.size);
					let offset = 0;
					while (offset < bytes.length) {
						const read = readSync(
							fd,
							bytes,
							offset,
							bytes.length - offset,
							offset,
						);
						if (!read) throw new Error();
						offset += read;
					}
					files.push([key, bytes.toString("base64")]);
				} finally {
					closeSync(fd);
				}
			}
		}
	}
	collect(root, "", 0);
	const index = files.find(([name]) => name === "index.html");
	if (!index || !Buffer.from(index[1], "base64").toString("utf8").trim())
		throw new Error();
	const data = JSON.stringify(files);
	if (Buffer.byteLength(data) > 192 * 1024) throw new Error();
	process.stdout.write(
		args.length
			? `${data}\n`
			: "Verified bounded offline static assets. This does not certify product criteria.\n",
	);
} catch {
	process.stderr.write(
		"Unsupported, missing or oversized public/ static assets.\n",
	);
	process.exitCode = 1;
}
