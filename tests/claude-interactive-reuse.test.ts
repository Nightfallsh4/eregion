import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { createClaudeInteractivePhaseArtifacts } from "../extensions/eregion/one-for-all/claude-interactive.js";
import { startGuardrailRelay } from "../extensions/eregion/global/guardrails-relay.js";

function invokeHook(command: string) {
	return new Promise<{ code: number | null; stdout: string; stderr: string }>(
		(resolve, reject) => {
			const child = spawn(command, {
				shell: true,
				stdio: ["pipe", "pipe", "pipe"],
			});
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
					tool_input: { command: "cat /etc/hosts" },
				}),
			);
		},
	);
}

function hookCommand(settingsPath: string): string {
	return JSON.parse(fs.readFileSync(settingsPath, "utf8")).hooks
		.PermissionRequest[0].hooks[0].command;
}

test("a reused Claude hook reaches the current Pi relay and phase after initial build cleanup", async (t) => {
	const directory = fs.mkdtempSync(
		path.join(os.tmpdir(), "eregion-claude-reuse-"),
	);
	const controller = new AbortController();
	t.after(() => {
		controller.abort();
		fs.rmSync(directory, { recursive: true, force: true });
	});
	const titles: string[] = [];
	const ctx = {
		hasUI: true,
		signal: controller.signal,
		ui: {
			select: async (title: string) => {
				titles.push(title);
				return "Allow this once";
			},
		},
	};
	const common = {
		runDirectory: directory,
		cwd: directory,
		workflow: "PBT",
		role: "builder",
		sessionId: "builder-session",
	};
	const firstRelay = await startGuardrailRelay({
		ctx: ctx as never,
		label: "builder",
		signal: controller.signal,
	});
	const first = createClaudeInteractivePhaseArtifacts({
		...common,
		endpoint: firstRelay.endpoint,
		phase: "build-1",
	});
	// Claude loads this command at process startup, not again on each phase.
	const originalCommand = hookCommand(first.settingsPath);
	const initial = await invokeHook(originalCommand);
	assert.equal(initial.code, 0, initial.stderr);
	assert.equal(
		JSON.parse(initial.stdout).hookSpecificOutput.decision.behavior,
		"allow",
	);
	assert.match(titles[0], /builder · build-1\n/);
	first.cleanup();
	firstRelay.close();

	const repairRelay = await startGuardrailRelay({
		ctx: ctx as never,
		label: "builder",
		signal: controller.signal,
	});
	const repair = createClaudeInteractivePhaseArtifacts({
		...common,
		endpoint: repairRelay.endpoint,
		phase: "build-1-lint-repair",
	});
	try {
		const result = await invokeHook(originalCommand);
		assert.equal(result.code, 0, result.stderr || result.stdout);
		assert.deepEqual(JSON.parse(result.stdout), {
			hookSpecificOutput: {
				hookEventName: "PermissionRequest",
				decision: {
					behavior: "allow",
					updatedInput: { command: "cat /etc/hosts" },
				},
			},
		});
		assert.equal(titles.length, 2);
		assert.match(titles[1], /builder · build-1-lint-repair\n/);
		assert.equal(hookCommand(first.settingsPath), originalCommand);
		assert.notEqual(first.handoffPath, repair.handoffPath);
		assert.notEqual(first.nonce, repair.nonce);
		assert.equal(fs.statSync(repair.metadataPath).mode & 0o777, 0o600);

		// A late cleanup from the completed phase must not clear the new relay.
		first.cleanup();
		const afterLateCleanup = await invokeHook(originalCommand);
		assert.equal(
			afterLateCleanup.code,
			0,
			afterLateCleanup.stderr || afterLateCleanup.stdout,
		);
		assert.equal(
			JSON.parse(afterLateCleanup.stdout).hookSpecificOutput.decision.behavior,
			"allow",
		);
		assert.equal(titles.length, 3);
	} finally {
		repair.cleanup();
		repairRelay.close();
	}
});

test("the startup hook fails closed between phases without retaining a live relay credential", async (t) => {
	const directory = fs.mkdtempSync(
		path.join(os.tmpdir(), "eregion-claude-inactive-"),
	);
	t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
	const artifacts = createClaudeInteractivePhaseArtifacts({
		runDirectory: directory,
		cwd: directory,
		workflow: "PBT",
		role: "builder",
		sessionId: "builder-session",
		phase: "build-1",
		endpoint: {
			socketPath: path.join(directory, "absent.sock"),
			token: "expired-credential",
		},
	});
	const command = hookCommand(artifacts.settingsPath);
	artifacts.cleanup();
	const result = await invokeHook(command);
	assert.equal(result.code, 2);
	assert.deepEqual(JSON.parse(result.stdout), {
		hookSpecificOutput: {
			hookEventName: "PermissionRequest",
			decision: {
				behavior: "deny",
				message: "Pi permission bridge is unavailable",
				interrupt: true,
			},
		},
	});
	assert.equal(fs.existsSync(artifacts.settingsPath), true);
	assert.doesNotMatch(
		fs.readFileSync(artifacts.metadataPath, "utf8"),
		/expired-credential/,
	);
});
