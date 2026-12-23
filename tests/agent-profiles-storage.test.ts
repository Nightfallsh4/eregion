import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
const {
	BUNDLED_AGENT_PROFILES,
	buildCustomProfilePrompt,
	loadProfileLayers,
	resolveProfilePaths,
	resolveProfiles,
	restoreSelectedProfile,
	saveProfile,
} = await import("../extensions/eregion/agent-profiles/storage.ts");

function makeWorkspace(t: TestContext) {
	const root = fs.mkdtempSync(
		path.join(os.tmpdir(), "eregion-agent-profiles-"),
	);
	const cwd = path.join(root, "project");
	const globalDirectory = path.join(root, "global");
	fs.mkdirSync(cwd, { recursive: true });
	fs.mkdirSync(globalDirectory, { recursive: true });
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	return { cwd, globalDirectory };
}

function writeJson(filePath: string, value: unknown): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, JSON.stringify(value, null, 2), "utf8");
}

test("project profiles replace global profiles while both shared assignments remain grants", (t) => {
	const { cwd, globalDirectory } = makeWorkspace(t);
	const paths = resolveProfilePaths(cwd, globalDirectory);
	writeJson(paths.global, {
		version: 1,
		sharedSkills: ["using-superpowers"],
		sharedMcps: ["global-docs"],
		profiles: {
			builder: {
				description: "global",
				skills: ["test-driven-development"],
				mcps: [],
			},
		},
	});
	writeJson(paths.project, {
		version: 1,
		sharedSkills: ["using-worktrunk"],
		sharedMcps: ["project-docs"],
		profiles: {
			builder: {
				description: "project",
				skills: ["systematic-debugging"],
				mcps: [],
			},
		},
	});

	const builder = resolveProfiles(cwd, { globalDirectory }).profiles.get(
		"builder",
	)!;
	assert.equal(builder.source, "project");
	assert.equal(builder.description, "project");
	assert.deepEqual(builder.skills, [
		"using-superpowers",
		"using-worktrunk",
		"systematic-debugging",
	]);
	assert.deepEqual(builder.mcps, ["global-docs", "project-docs"]);
});

test("untrusted project profile definitions are ignored", (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "profiles-untrusted-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const document = {
		version: 1 as const,
		sharedSkills: [],
		sharedMcps: [],
		profiles: {
			builder: { description: "untrusted", skills: ["bad"], mcps: [] },
		},
	};
	saveProfile("project", root, document);
	assert.notEqual(
		resolveProfiles(root, { projectTrusted: false }).profiles.get("builder")!
			.description,
		"untrusted",
	);
});

test("bundled profiles provide conservative role defaults", () => {
	assert.ok(BUNDLED_AGENT_PROFILES.general);
	assert.deepEqual(BUNDLED_AGENT_PROFILES.builder.skills, [
		"test-driven-development",
		"systematic-debugging",
		"verification-before-completion",
	]);
	assert.deepEqual(BUNDLED_AGENT_PROFILES["get-docs"].mcps, ["context7"]);
});

test("a saved general override can narrow its bundled skill defaults", (t) => {
	const { cwd, globalDirectory } = makeWorkspace(t);
	const { project } = resolveProfilePaths(cwd, globalDirectory);
	writeJson(project, {
		version: 1,
		sharedSkills: ["shared-skill"],
		sharedMcps: [],
		profiles: {
			general: {
				description: "Focused local profile",
				skills: ["audit"],
				mcps: [],
			},
		},
	});
	const trusted = resolveProfiles(cwd, {
		globalDirectory,
		projectTrusted: true,
	});
	assert.deepEqual(trusted.profiles.get("general")?.skills, [
		"shared-skill",
		"audit",
	]);
	const untrusted = resolveProfiles(cwd, {
		globalDirectory,
		projectTrusted: false,
	});
	assert.ok(untrusted.profiles.get("general")?.skills.includes("unslop"));
});

test("malformed higher-precedence profiles do not hide valid bundled definitions", (t) => {
	const { cwd, globalDirectory } = makeWorkspace(t);
	const paths = resolveProfilePaths(cwd, globalDirectory);
	fs.mkdirSync(path.dirname(paths.project), { recursive: true });
	fs.writeFileSync(paths.project, "{not json", "utf8");

	const resolved = resolveProfiles(cwd, { globalDirectory });
	assert.ok(resolved.profiles.has("builder"));
	assert.match(resolved.diagnostics.join("\n"), /agent-profiles\.json/i);
});

test("custom profile prompts are deterministic and state the responsibility", () => {
	const prompt = buildCustomProfilePrompt(
		"release-manager",
		"Coordinates release readiness",
	);
	assert.equal(
		prompt,
		buildCustomProfilePrompt(
			"release-manager",
			"Coordinates release readiness",
		),
	);
	assert.match(prompt, /release-manager/i);
	assert.match(prompt, /Coordinates release readiness/);
	assert.match(prompt, /only assigned skills and MCP servers/i);
});

test("saveProfile atomically persists a scope document and reloads it", (t) => {
	const { cwd, globalDirectory } = makeWorkspace(t);
	saveProfile(
		"project",
		cwd,
		{
			version: 1,
			sharedSkills: [],
			sharedMcps: [],
			profiles: {
				release: {
					description: "Coordinates releases",
					systemPrompt: "Prompt",
					skills: ["writing-plans"],
					mcps: ["context7"],
				},
			},
		},
		{ globalDirectory },
	);

	const loaded = loadProfileLayers(cwd, { globalDirectory }).project.document!;
	assert.deepEqual(loaded.profiles.release, {
		description: "Coordinates releases",
		systemPrompt: "Prompt",
		skills: ["writing-plans"],
		mcps: ["context7"],
	});
	assert.equal(
		fs
			.readdirSync(
				path.dirname(resolveProfilePaths(cwd, globalDirectory).project),
			)
			.some((name) => name.includes(".tmp-")),
		false,
	);
});

test("explicit selection wins over latest saved session state and unknown selections fall back to general", () => {
	const profiles = new Map([
		["general", { name: "general" }],
		["builder", { name: "builder" }],
	]);
	const entries = [
		{ type: "custom", customType: "agent-profile", data: { name: "general" } },
		{ type: "custom", customType: "agent-profile", data: { name: "builder" } },
	];
	assert.equal(restoreSelectedProfile(entries, profiles, "general"), "general");
	assert.equal(restoreSelectedProfile(entries, profiles), "builder");
	assert.equal(
		restoreSelectedProfile(
			[
				{
					type: "custom",
					customType: "agent-profile",
					data: { name: "missing" },
				},
			],
			profiles,
		),
		"general",
	);
});
