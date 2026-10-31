import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { createServer } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import {
	createClaudeInteractivePhaseArtifacts,
	readClaudeInteractiveHandoff,
} from "../extensions/eregion/one-for-all/claude-interactive.js";

test("creates private interactive Claude settings and accepts only its nonce-bound handoff", () => {
	const cwd = fs.mkdtempSync(
		path.join(os.tmpdir(), "eregion-claude-interactive-"),
	);
	try {
		const artifacts = createClaudeInteractivePhaseArtifacts({
			runDirectory: cwd,
			sessionId: "builder-session",
			endpoint: { socketPath: "/tmp/relay.sock", token: "secret-token" },
			cwd: "/project",
			workflow: "PBT",
			role: "builder",
			phase: "build-1",
		});
		assert.equal(fs.statSync(artifacts.settingsPath).mode & 0o777, 0o600);
		assert.equal(fs.statSync(artifacts.metadataPath).mode & 0o777, 0o600);
		const settings = JSON.parse(
			fs.readFileSync(artifacts.settingsPath, "utf8"),
		);
		assert.ok(settings.hooks.PermissionRequest);
		assert.match(JSON.stringify(settings), /claude-interactive-hook\.mjs/);
		fs.writeFileSync(
			artifacts.handoffPath,
			JSON.stringify({
				nonce: artifacts.nonce,
				handoff: { phase: "build", summary: "done" },
			}),
		);
		assert.equal(
			readClaudeInteractiveHandoff(artifacts.handoffPath, artifacts.nonce),
			JSON.stringify({ phase: "build", summary: "done" }),
		);
		assert.throws(
			() => readClaudeInteractiveHandoff(artifacts.handoffPath, "stale"),
			/nonce/i,
		);
		artifacts.cleanup();
		assert.equal(fs.existsSync(artifacts.settingsPath), true);
		assert.equal(fs.existsSync(artifacts.handoffPath), false);
		assert.equal(
			JSON.parse(fs.readFileSync(artifacts.metadataPath, "utf8")).endpoint,
			undefined,
		);
	} finally {
		fs.rmSync(cwd, { recursive: true, force: true });
	}
});

for (const decision of [
	{ behavior: "allow", updatedInput: { command: "pwd" } },
	{ behavior: "deny", message: "Rejected by user" },
	{ behavior: "deny", message: "Stopped by user", interrupt: true },
]) {
	test(`PermissionRequest hook emits Claude's required event discriminator for ${decision.behavior}${decision.interrupt ? " and stop" : ""}`, async () => {
		const directory = fs.mkdtempSync(
			path.join(os.tmpdir(), "eregion-claude-hook-"),
		);
		const socketPath = path.join(directory, "relay.sock");
		const metadataPath = path.join(directory, "metadata.json");
		const server = createServer((socket) => {
			let request = "";
			socket.on("data", (chunk) => {
				request += chunk.toString();
				if (!request.includes("\n")) return;
				assert.deepEqual(JSON.parse(request), {
					token: "test-token",
					interactiveClaude: {
						toolName: "Bash",
						toolInput: { command: "pwd" },
						cwd: "/project",
						workflow: "PBT",
						role: "builder",
						phase: "build",
					},
				});
				socket.end(JSON.stringify({ decision }) + "\n");
			});
		});
		try {
			await new Promise<void>((resolve, reject) =>
				server.listen(socketPath, () => resolve()).once("error", reject),
			);
			fs.writeFileSync(
				metadataPath,
				JSON.stringify({
					endpoint: { socketPath, token: "test-token" },
					cwd: "/project",
					workflow: "PBT",
					role: "builder",
					phase: "build",
				}),
			);
			const output = await new Promise<{
				code: number | null;
				stdout: string;
				stderr: string;
			}>((resolve, reject) => {
				const child = spawn(process.execPath, [
					path.resolve(
						"extensions/eregion/one-for-all/claude-interactive-hook.mjs",
					),
					metadataPath,
				]);
				let stdout = "";
				let stderr = "";
				child.stdout.on("data", (chunk) => {
					stdout += chunk.toString();
				});
				child.stderr.on("data", (chunk) => {
					stderr += chunk.toString();
				});
				child.on("error", reject);
				child.on("close", (code) => resolve({ code, stdout, stderr }));
				child.stdin.end(
					JSON.stringify({
						hook_event_name: "PermissionRequest",
						tool_name: "Bash",
						tool_input: { command: "pwd" },
					}),
				);
			});
			assert.equal(output.code, 0, output.stderr);
			assert.deepEqual(JSON.parse(output.stdout), {
				hookSpecificOutput: { hookEventName: "PermissionRequest", decision },
			});
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
			fs.rmSync(directory, { recursive: true, force: true });
		}
	});
}

test("malformed PermissionRequest input emits a typed denial without contacting the relay", async () => {
	const directory = fs.mkdtempSync(
		path.join(os.tmpdir(), "eregion-claude-hook-invalid-"),
	);
	try {
		const metadataPath = path.join(directory, "metadata.json");
		fs.writeFileSync(metadataPath, "{}");
		const output = await new Promise<{ code: number | null; stdout: string }>(
			(resolve, reject) => {
				const child = spawn(process.execPath, [
					path.resolve(
						"extensions/eregion/one-for-all/claude-interactive-hook.mjs",
					),
					metadataPath,
				]);
				let stdout = "";
				child.stdout.on("data", (chunk) => {
					stdout += chunk.toString();
				});
				child.on("error", reject);
				child.on("close", (code) => resolve({ code, stdout }));
				child.stdin.end("not json");
			},
		);
		assert.equal(output.code, 2);
		assert.deepEqual(JSON.parse(output.stdout), {
			hookSpecificOutput: {
				hookEventName: "PermissionRequest",
				decision: {
					behavior: "deny",
					message: "Malformed Claude permission request",
					interrupt: true,
				},
			},
		});
	} finally {
		fs.rmSync(directory, { recursive: true, force: true });
	}
});
