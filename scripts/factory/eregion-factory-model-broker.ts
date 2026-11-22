#!/usr/bin/env bun
import { AuthStorage, ModelRegistry } from "@mariozechner/pi-coding-agent";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { readBoundedJson } from "../../extensions/eregion/factory/files.js";
import { parsePiModel } from "../../extensions/eregion/factory/pi-broker-protocol.js";
import { servePiBroker } from "../../extensions/eregion/factory/pi-broker-transport.js";
import {
	piId,
	piRecord,
} from "../../extensions/eregion/factory/pi-broker-validation.js";
import {
	createPiProviderBackend,
	FACTORY_PI_VERSION,
	type PiAuthMode,
} from "../../extensions/eregion/factory/pi-provider-broker.js";

function privatePath(
	path: string,
	kind: "file" | "directory",
	optional = false,
) {
	if (
		!isAbsolute(path) ||
		resolve(path) !== path ||
		realpathSync(dirname(path)) !== dirname(path)
	)
		throw new Error("Broker requires an explicit absolute private path");
	try {
		const info = lstatSync(path);
		if (
			info.uid !== process.getuid?.() ||
			info.mode & 0o077 ||
			(kind === "file"
				? !info.isFile() || info.nlink !== 1
				: !info.isDirectory())
		)
			throw new Error("Unsafe broker filesystem ownership");
	} catch (error) {
		if (!optional || (error as NodeJS.ErrnoException).code !== "ENOENT")
			throw error;
	}
}

async function main(args: string[]) {
	if (
		args.length !== 2 ||
		args[0] !== "--config" ||
		process.platform !== "linux" ||
		!process.getuid?.()
	)
		throw new Error(
			"Broker requires a dedicated unprivileged Linux service account and --config <path>",
		);
	for (const pkg of ["@mariozechner/pi-coding-agent", "@mariozechner/pi-ai"]) {
		const metadata = piRecord(
			JSON.parse(
				readFileSync(
					new URL("../package.json", import.meta.resolve(pkg)),
					"utf8",
				),
			),
		);
		if (metadata.version !== FACTORY_PI_VERSION)
			throw new Error("Incompatible Pi SDK version");
	}
	privatePath(args[1], "file");
	const row = piRecord(readBoundedJson(args[1], 64 * 1024));
	if (
		Object.keys(row).some(
			(key) =>
				![
					"version",
					"installationId",
					"socketPath",
					"agentDir",
					"allowedModels",
					"authModes",
				].includes(key),
		) ||
		row.version !== 1 ||
		!piId(row.installationId) ||
		typeof row.socketPath !== "string" ||
		typeof row.agentDir !== "string" ||
		!Array.isArray(row.allowedModels) ||
		row.allowedModels.length > 256 ||
		new Set(row.allowedModels).size !== row.allowedModels.length
	)
		throw new Error("Invalid broker enrollment");
	for (const model of row.allowedModels) {
		if (typeof model !== "string") throw new Error("Invalid model enrollment");
		parsePiModel(model);
	}
	const authModes = new Map<string, PiAuthMode>();
	for (const [provider, value] of Object.entries(
		row.authModes === undefined ? {} : piRecord(row.authModes),
	)) {
		if (
			parsePiModel(`${provider}/fixture`).provider !== provider ||
			(value !== "stored" &&
				value !== "oauth" &&
				value !== "api-key" &&
				value !== "pi-config")
		)
			throw new Error("Invalid enrolled Pi auth mode");
		authModes.set(provider, value);
	}
	const agentDir = row.agentDir;
	privatePath(agentDir, "directory");
	if (agentDir === resolve(process.env.HOME ?? "/", ".pi/agent"))
		throw new Error("Use an explicit factory-only Pi agent directory");
	const authPath = join(agentDir, "auth.json");
	const modelPath = join(agentDir, "models.json");
	privatePath(authPath, "file", true);
	privatePath(modelPath, "file", true);
	process.umask(0o077);
	const authStorage = AuthStorage.create(authPath);
	const backend = createPiProviderBackend(
		ModelRegistry.create(authStorage, modelPath),
		authModes,
	);
	const server = await servePiBroker({
		socketPath: row.socketPath,
		installationId: row.installationId,
		allowedModels: row.allowedModels,
		backend,
	});
	console.log(`Factory model broker listening (Pi ${FACTORY_PI_VERSION})`);
	try {
		await new Promise<void>((done) => {
			process.once("SIGTERM", done);
			process.once("SIGINT", done);
		});
	} finally {
		await server.stop();
	}
}

if (import.meta.main) {
	await main(process.argv.slice(2)).catch(() => {
		console.error(
			"Factory model broker could not start; check the private enrollment, socket ownership and pinned Pi SDK",
		);
		process.exitCode = 1;
	});
}
