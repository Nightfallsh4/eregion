import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { createClaudeInteractivePhaseArtifacts, readClaudeInteractiveHandoff } from "../extensions/eregion/one-for-all/claude-interactive.js";

test("creates private interactive Claude settings and accepts only its nonce-bound handoff", () => {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "eregion-claude-interactive-"));
	try {
		const artifacts = createClaudeInteractivePhaseArtifacts({
			runDirectory: cwd,
			endpoint: { socketPath: "/tmp/relay.sock", token: "secret-token" },
			cwd: "/project",
			workflow: "PBT",
			role: "builder",
			phase: "build-1",
		});
		assert.equal(fs.statSync(artifacts.settingsPath).mode & 0o777, 0o600);
		assert.equal(fs.statSync(artifacts.metadataPath).mode & 0o777, 0o600);
		const settings = JSON.parse(fs.readFileSync(artifacts.settingsPath, "utf8"));
		assert.ok(settings.hooks.PermissionRequest);
		assert.match(JSON.stringify(settings), /claude-interactive-hook\.mjs/);
		fs.writeFileSync(artifacts.handoffPath, JSON.stringify({ nonce: artifacts.nonce, handoff: { phase: "build", summary: "done" } }));
		assert.equal(readClaudeInteractiveHandoff(artifacts.handoffPath, artifacts.nonce), JSON.stringify({ phase: "build", summary: "done" }));
		assert.throws(() => readClaudeInteractiveHandoff(artifacts.handoffPath, "stale"), /nonce/i);
		artifacts.cleanup();
		assert.equal(fs.existsSync(artifacts.settingsPath), false);
	} finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});
