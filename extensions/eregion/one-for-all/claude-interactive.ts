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

/** Replace discovery data atomically so a live hook never reads a half-written endpoint. */
function writePrivateJson(filename: string, value: unknown): void {
	const temporary = `${filename}.${randomUUID()}.tmp`;
	try {
		fs.writeFileSync(temporary, JSON.stringify(value), {
			mode: 0o600,
			flag: "wx",
		});
		fs.renameSync(temporary, filename);
	} finally {
		fs.rmSync(temporary, { force: true });
	}
}

export function createClaudeInteractivePhaseArtifacts(options: {
	runDirectory: string;
	sessionId: string;
	endpoint: GuardrailRelayEndpoint;
	cwd: string;
	workflow: string;
	role: string;
	phase: string;
}): ClaudeInteractiveArtifacts {
	const nonce = randomUUID();
	const directory = path.join(options.runDirectory, "claude-interactive");
	fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
	const base = `${options.role}-${options.phase}-${nonce}`.replace(
		/[^a-zA-Z0-9._-]/g,
		"_",
	);
	// Claude loads its hook command once. Reused turns must discover each new
	// phase through the same per-session path, not a discarded phase nonce.
	const sessionBase = `${options.role}-${options.sessionId}`.replace(
		/[^a-zA-Z0-9._-]/g,
		"_",
	);
	const metadataPath = path.join(directory, `${sessionBase}.hook.json`);
	const settingsPath = path.join(directory, `${sessionBase}.settings.json`);
	const handoffPath = path.join(directory, `${base}.handoff.json`);
	const hookPath = fileURLToPath(
		new URL("./claude-interactive-hook.mjs", import.meta.url),
	);
	const metadata = {
		nonce,
		cwd: options.cwd,
		workflow: options.workflow,
		role: options.role,
		phase: options.phase,
	};
	writePrivateJson(metadataPath, { ...metadata, endpoint: options.endpoint });
	writePrivateJson(settingsPath, {
		hooks: {
			PermissionRequest: [
				{
					hooks: [
						{
							type: "command",
							command: `node ${JSON.stringify(hookPath)} ${JSON.stringify(metadataPath)}`,
							timeout: 35,
						},
					],
				},
			],
		},
	});
	return {
		settingsPath,
		metadataPath,
		handoffPath,
		nonce,
		cleanup: () => {
			fs.rmSync(handoffPath, { force: true });
			// Keep the loaded hook valid, but remove its credential between turns.
			// Delayed cleanup must not deactivate a newer phase of this session.
			let current: { nonce?: string };
			try {
				current = JSON.parse(fs.readFileSync(metadataPath, "utf8"));
			} catch {
				return;
			}
			if (current?.nonce === nonce) writePrivateJson(metadataPath, metadata);
		},
	};
}

export function readClaudeInteractiveHandoff(
	handoffPath: string,
	nonce: string,
): string {
	let payload: unknown;
	try {
		payload = JSON.parse(fs.readFileSync(handoffPath, "utf8"));
	} catch {
		throw new Error("Interactive Claude did not write a complete handoff file");
	}
	if (!payload || typeof payload !== "object" || Array.isArray(payload))
		throw new Error("Interactive Claude handoff is malformed");
	const value = payload as Record<string, unknown>;
	if (value.nonce !== nonce)
		throw new Error(
			"Interactive Claude handoff nonce does not match this phase",
		);
	if (
		!value.handoff ||
		typeof value.handoff !== "object" ||
		Array.isArray(value.handoff)
	)
		throw new Error("Interactive Claude handoff payload is malformed");
	return JSON.stringify(value.handoff);
}
