import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { GuardrailRelayEndpoint } from "../global/guardrails-relay.js";

export interface ClaudeInteractiveArtifacts {
	settingsPath: string;
	metadataPath: string;
	handoffPath: string;
	nonce: string;
	cleanup(): void;
}

export function createClaudeInteractivePhaseArtifacts(options: {
	runDirectory: string;
	endpoint: GuardrailRelayEndpoint;
	cwd: string;
	workflow: string;
	role: string;
	phase: string;
}): ClaudeInteractiveArtifacts {
	const nonce = randomUUID();
	const directory = path.join(options.runDirectory, "claude-interactive");
	fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
	const base = `${options.role}-${options.phase}-${nonce}`.replace(/[^a-zA-Z0-9._-]/g, "_");
	const metadataPath = path.join(directory, `${base}.hook.json`);
	const settingsPath = path.join(directory, `${base}.settings.json`);
	const handoffPath = path.join(directory, `${base}.handoff.json`);
	const hookPath = fileURLToPath(new URL("./claude-interactive-hook.mjs", import.meta.url));
	fs.writeFileSync(metadataPath, JSON.stringify({ endpoint: options.endpoint, cwd: options.cwd, workflow: options.workflow, role: options.role, phase: options.phase }), { mode: 0o600 });
	fs.writeFileSync(settingsPath, JSON.stringify({ hooks: { PermissionRequest: [{ hooks: [{ type: "command", command: `node ${JSON.stringify(hookPath)} ${JSON.stringify(metadataPath)}`, timeout: 35 }] }] } }), { mode: 0o600 });
	return {
		settingsPath, metadataPath, handoffPath, nonce,
		cleanup: () => {
			for (const filename of [settingsPath, metadataPath, handoffPath]) fs.rmSync(filename, { force: true });
		},
	};
}

export function readClaudeInteractiveHandoff(handoffPath: string, nonce: string): string {
	let payload: unknown;
	try { payload = JSON.parse(fs.readFileSync(handoffPath, "utf8")); } catch { throw new Error("Interactive Claude did not write a complete handoff file"); }
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("Interactive Claude handoff is malformed");
	const value = payload as Record<string, unknown>;
	if (value.nonce !== nonce) throw new Error("Interactive Claude handoff nonce does not match this phase");
	if (!value.handoff || typeof value.handoff !== "object" || Array.isArray(value.handoff)) throw new Error("Interactive Claude handoff payload is malformed");
	return JSON.stringify(value.handoff);
}
