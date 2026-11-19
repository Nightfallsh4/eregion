import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";

const root = path.resolve(import.meta.dirname, "..");
const manifest = (): { scripts?: Record<string, string> } =>
	JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

test("publishes the canonical Bun verification commands", () => {
	const scripts = manifest().scripts;
	assert.ok(scripts, "package scripts are required");
	assert.equal(
		scripts.format,
		"biome format --write extensions tests package.json biome.json .pi/quality.json tsconfig.json",
	);
	assert.equal(
		scripts["format:check"],
		"biome format extensions tests package.json biome.json .pi/quality.json tsconfig.json",
	);
	assert.equal(scripts.lint, "biome lint extensions tests");
	assert.equal(scripts.typecheck, "tsc --noEmit");
	assert.equal(scripts["verify:unit"], "bun test");
	assert.equal(
		scripts["verify:workflow-regression"],
		"bun test tests/claude-permission-bridge.test.ts tests/guardrails-relay.test.ts tests/claude-subagent.test.ts tests/claude-phase-lifecycle.test.ts tests/claude-interactive-hook.test.ts tests/claude-interactive-reuse.test.ts tests/workflow-execution.test.ts tests/claude-review-workflow.test.ts",
	);
	assert.equal(
		scripts["verify:integration"],
		"bun run verify:workflow-regression",
	);
	assert.equal(
		scripts["verify:package-smoke"],
		"bash scripts/verify-package-smoke.sh",
	);
	assert.equal(
		scripts["verify:all"],
		"bun run verify:package-smoke && bun run format:check && bun run lint && bun run typecheck && bun run verify:unit && bun run verify:integration",
	);
	assert.equal(
		fs.readFileSync(path.join(root, ".bun-version"), "utf8").trim(),
		"1.4.0",
	);
	assert.ok(
		fs.existsSync(path.join(root, "biome.json")),
		"Biome configuration is required",
	);
	assert.ok(
		fs.existsSync(path.join(root, "tsconfig.json")),
		"TypeScript configuration is required",
	);
});

test("uses an isolated Pi package smoke gate and dogfood quality profile", () => {
	const smokePath = path.join(root, "scripts", "verify-package-smoke.sh");
	const smoke = fs.readFileSync(smokePath, "utf8");
	assert.match(smoke, /bun install --frozen-lockfile/);
	assert.match(smoke, /mktemp -d/);
	assert.match(smoke, /trap/);
	assert.match(smoke, /PI_CODING_AGENT_DIR/);
	assert.match(smoke, /PI_OFFLINE=1/);
	assert.match(smoke, /pi -e \. --list-models/);

	const profile = JSON.parse(
		fs.readFileSync(path.join(root, ".pi", "quality.json"), "utf8"),
	);
	assert.deepEqual(profile, {
		commands: {
			format: "bun run format:check",
			lint: "bun run lint",
			typecheck: "bun run typecheck",
			"package-smoke": "bun run verify:package-smoke",
			unit: "bun run verify:unit",
			integration: "bun run verify:integration",
			verify: "bun run verify:all",
		},
		required: ["verify"],
	});

	const ignore = fs.readFileSync(path.join(root, ".gitignore"), "utf8");
	assert.match(ignore, /^\.pi\/$/m);
	assert.match(ignore, /^!\.pi\/$/m);
	assert.match(ignore, /^!\.pi\/quality\.json$/m);
});

test("provisions CI with the canonical verification gate and documents local use", () => {
	const workflow = fs.readFileSync(
		path.join(root, ".github", "workflows", "verify.yml"),
		"utf8",
	);
	assert.match(workflow, /node-version: 22\.19\.0/);
	assert.match(workflow, /bun-version-file: \.bun-version/);
	assert.match(workflow, /@earendil-works\/pi-coding-agent@1\.4\.0/);
	assert.match(workflow, /bun run verify:all/);

	const guidance = [
		fs.readFileSync(path.join(root, "README.md"), "utf8"),
		fs.readFileSync(
			path.join(
				root,
				"skills",
				"profiles",
				"eregion-core",
				"using-eregion",
				"reference",
				"development.md",
			),
			"utf8",
		),
	].join("\n");
	for (const command of [
		"format",
		"format:check",
		"lint",
		"typecheck",
		"verify:unit",
		"verify:workflow-regression",
		"verify:integration",
		"verify:package-smoke",
		"verify:all",
	]) {
		assert.match(guidance, new RegExp(command));
	}
	assert.match(
		guidance,
		/bun run verify:unit -- tests\/claude-subagent\.test\.ts/,
	);
	assert.match(guidance, /\.pi\/quality\.json/);
	assert.match(guidance, /\/pbt.*\/pbr.*\/b/s);
});
