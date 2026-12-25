import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

const { default: registerAgentProfiles } = await import(
	"../extensions/eregion/agent-profiles/index.ts"
);
const {
	missingPackageExtensionNames,
	missingSkillPaths,
	superpowersSkillPaths,
} = await import("../extensions/eregion/resources.ts");
const {
	runCreateAgentWizard,
	selectMany,
	editProfileAssignments,
	editSharedAssignments,
	editProfileDetails,
	deleteProfileOverride,
} = await import("../extensions/eregion/agent-profiles/ui.ts");
const { resolveProfiles } = await import(
	"../extensions/eregion/agent-profiles/storage.ts"
);

function fakePi() {
	const handlers = new Map<string, Function[]>();
	const commands = new Map<string, any>();
	const flags = new Map<string, any>();
	return {
		handlers,
		commands,
		flags,
		on(name: string, handler: Function) {
			handlers.set(name, [...(handlers.get(name) || []), handler]);
		},
		registerCommand(name: string, options: any) {
			commands.set(name, options);
		},
		registerFlag(name: string, options: any) {
			flags.set(name, options);
		},
		getFlag() {
			return undefined;
		},
		getActiveTools() {
			return ["read", "mcp__context7__query_docs", "mcp__github__search"];
		},
		setActiveTools(_tools: string[]) {},
		getAllTools() {
			return [];
		},
		getMcpServers() {
			return [];
		},
		appendEntry() {},
	};
}

test("catalogue multi-select toggles items and returns only selected names", async () => {
	const replies = ["[ ] alpha — First", "[x] beta — Second", "Done"];
	const selected = await selectMany(
		{
			select: async (_title: string, choices: string[]) => {
				const reply = replies.shift()!;
				assert.ok(choices.includes(reply));
				return reply;
			},
		},
		"Skills",
		[
			{ name: "alpha", description: "First" },
			{ name: "beta", description: "Second" },
		],
		["beta"],
	);
	assert.deepEqual(selected, ["alpha"]);
});

test("editing keeps unavailable prior assignments unless explicitly removed", async () => {
	const selected = await selectMany(
		{ select: async () => "Done" },
		"Skills",
		[{ name: "available" }],
		["temporarily-missing"],
	);
	assert.deepEqual(selected, ["temporarily-missing"]);
});

test("interactive creation reviews a prompt and saves selected skills and MCPs", async (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-wizard-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const answers = ["release-manager", "Coordinates releases"];
	const selections = [
		"[ ] writing-plans — Plan",
		"Done",
		"[ ] context7 — Docs",
		"Done",
		"project",
	];
	const ctx = {
		cwd: root,
		hasUI: true,
		isProjectTrusted: () => true,
		ui: {
			input: async () => answers.shift(),
			editor: async () => "Reviewed role prompt",
			select: async () => selections.shift(),
			confirm: async () => true,
		},
	};
	const state = resolveProfiles(root, {
		globalDirectory: path.join(root, "global"),
	});
	assert.equal(
		await runCreateAgentWizard(ctx, state, "", {
			skills: [{ name: "writing-plans", description: "Plan" }],
			mcps: [{ name: "context7", description: "Docs" }],
		}),
		"release-manager",
	);
	const saved = resolveProfiles(root, {
		globalDirectory: path.join(root, "global"),
	}).profiles.get("release-manager")!;
	assert.equal(saved.systemPrompt, "Reviewed role prompt");
	assert.deepEqual(saved.skills, ["writing-plans"]);
	assert.deepEqual(saved.mcps, ["context7"]);
});

test("edits built-in role assignments by writing a project override", async (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-edit-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const choices = [
		"project",
		"[ ] writing-plans — Plan",
		"Done",
		"[ ] context7 — Docs",
		"Done",
	];
	const ctx = {
		cwd: root,
		isProjectTrusted: () => true,
		ui: { select: async () => choices.shift() },
	};
	const state = resolveProfiles(root, {
		globalDirectory: path.join(root, "global"),
	});
	await editProfileAssignments(ctx, state, "documentation", {
		skills: [{ name: "writing-plans", description: "Plan" }],
		mcps: [{ name: "context7", description: "Docs" }],
	});
	const changed = resolveProfiles(root, {
		globalDirectory: path.join(root, "global"),
	}).profiles.get("documentation")!;
	assert.equal(changed.source, "project");
	assert.deepEqual(changed.skills, ["writing-plans"]);
	assert.deepEqual(changed.mcps, ["context7"]);
});

test("editing a bundled profile prompt does not bake shared grants into its override", async (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-shared-edit-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const options = { globalDirectory: path.join(root, "global") };
	const { saveProfile } = await import(
		"../extensions/eregion/agent-profiles/storage.ts"
	);
	saveProfile(
		"global",
		root,
		{
			version: 1,
			sharedSkills: ["shared-example"],
			sharedMcps: [],
			profiles: {},
		},
		options,
	);
	const ctx = {
		cwd: root,
		isProjectTrusted: () => true,
		ui: {
			select: async () => "project",
			input: async () => "New role",
			editor: async () => "New prompt",
		},
	};
	await editProfileDetails(
		ctx,
		resolveProfiles(root, options),
		"documentation",
	);
	assert.deepEqual(
		resolveProfiles(root, options).layers.project.document!.profiles
			.documentation.skills,
		[],
	);
});

test("edits shared assignments without changing role definitions", async (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-shared-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const choices = ["project", "[ ] writing-plans — Plan", "Done", "Done"];
	const ctx = {
		cwd: root,
		isProjectTrusted: () => true,
		ui: { select: async () => choices.shift() },
	};
	const options = { globalDirectory: path.join(root, "global") };
	await editSharedAssignments(ctx, resolveProfiles(root, options), {
		skills: [{ name: "writing-plans", description: "Plan" }],
		mcps: [],
	});
	assert.ok(
		resolveProfiles(root, options)
			.profiles.get("general")!
			.skills.includes("writing-plans"),
	);
});

test("creating an override requires confirmation even for a bundled profile", async (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-override-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	let confirmed = false;
	const ctx = {
		cwd: root,
		hasUI: true,
		isProjectTrusted: () => true,
		ui: {
			input: async () => "New role",
			editor: async () => "Prompt",
			select: async (title: string) =>
				title === "Save profile scope" ? "project" : "Done",
			confirm: async () => {
				confirmed = true;
				return false;
			},
		},
	};
	const state = resolveProfiles(root, {
		globalDirectory: path.join(root, "global"),
	});
	await assert.rejects(
		runCreateAgentWizard(ctx, state, "builder New role", {
			skills: [],
			mcps: [],
		}),
		/not overwritten/,
	);
	assert.equal(confirmed, true);
	assert.equal(
		fs.existsSync(path.join(root, ".pi", "agent-profiles.json")),
		false,
	);
});

test("edits role description and prompt and deletes only a confirmed override", async (t) => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-detail-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const options = { globalDirectory: path.join(root, "global") };
	const ui = {
		select: async () => "project",
		input: async () => "New responsibility",
		editor: async () => "Updated prompt",
		confirm: async () => true,
	};
	const ctx = { cwd: root, isProjectTrusted: () => true, ui };
	await editProfileDetails(ctx, resolveProfiles(root, options), "builder");
	let state = resolveProfiles(root, options);
	assert.equal(
		state.profiles.get("builder")!.description,
		"New responsibility",
	);
	assert.equal(state.profiles.get("builder")!.systemPrompt, "Updated prompt");
	await deleteProfileOverride(ctx, state, "builder");
	state = resolveProfiles(root, options);
	assert.equal(state.profiles.get("builder")!.source, "bundled");
});

test("registers agent profile commands, aliases, and profile CLI flag", () => {
	const pi = fakePi();
	registerAgentProfiles(pi as never);
	for (const name of [
		"create-agent",
		"switch-agent",
		"swa",
		"list-agents",
		"la",
	])
		assert.ok(pi.commands.has(name));
	assert.ok(pi.flags.has("agent-profile"));
});

test("package entrypoint reserves agent-profiles under the collision policy", (t) => {
	const root = fs.mkdtempSync(
		path.join(os.tmpdir(), "eregion-agent-extension-"),
	);
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	assert.ok(missingPackageExtensionNames(root).includes("agent-profiles"));
	fs.mkdirSync(path.join(root, ".pi", "extensions", "agent-profiles"), {
		recursive: true,
	});
	fs.writeFileSync(
		path.join(root, ".pi", "extensions", "agent-profiles", "index.ts"),
		"",
	);
	assert.ok(!missingPackageExtensionNames(root).includes("agent-profiles"));
});

test("session tree restores profile selection and enforces allowed MCP for nested calls", async () => {
	const pi = fakePi();
	registerAgentProfiles(pi as never);
	let entries: unknown[] = [];
	const ctx = {
		cwd: process.cwd(),
		ui: { setStatus() {} },
		sessionManager: { getBranch: () => entries },
	};
	await pi.handlers.get("session_start")![0]({}, ctx);
	entries = [
		{ type: "custom", customType: "agent-profile", data: { name: "get-docs" } },
	];
	await pi.handlers.get("session_tree")![0]({}, ctx);
	const hook = pi.handlers.get("tool_call")![0];
	assert.equal(
		await hook(
			{
				toolName: "mcp__context7__query_docs",
				input: {},
				parentToolCallId: "code-1",
			},
			ctx,
		),
		undefined,
	);
	assert.equal(
		(
			await hook(
				{
					toolName: "mcp__github__search",
					input: {},
					parentToolCallId: "code-1",
				},
				ctx,
			)
		).block,
		true,
	);
	assert.equal(
		(
			await hook(
				{
					toolName: "read_mcp_resource",
					input: { server: "github", uri: "x" },
				},
				ctx,
			)
		).block,
		true,
	);
});

test("profile completions narrow results to the requested prefix", async () => {
	const pi = fakePi();
	registerAgentProfiles(pi as never);
	await pi.handlers.get("session_start")![0](
		{},
		{
			cwd: process.cwd(),
			ui: { setStatus() {} },
			sessionManager: { getBranch: () => [] },
		},
	);
	assert.deepEqual(
		pi.commands
			.get("swa")
			.getArgumentCompletions("b")
			.map((item: { value: string }) => item.value),
		["brainstormer", "builder"],
	);
});

test("built-in builder profile includes the bundled workflow role prompt", async () => {
	const pi = fakePi();
	pi.getFlag = () => "builder" as never;
	registerAgentProfiles(pi as never);
	const ctx = {
		cwd: process.cwd(),
		ui: { setStatus() {} },
		sessionManager: { getBranch: () => [] },
	};
	await pi.handlers.get("session_start")![0]({}, ctx);
	const options = { skills: [], sections: {} as Record<string, string> };
	await pi.handlers.get("before_agent_start")![0](
		{ systemPromptOptions: options },
		ctx,
	);
	assert.match(
		options.sections.agent_profile,
		/You are the builder in a local plan-build-test workflow/,
	);
});

test("a get-docs child activates its assigned direct MCP tools even with an explicit generic tools list", async () => {
	const pi = fakePi();
	let active = ["read"];
	pi.getActiveTools = () => [...active];
	pi.setActiveTools = (tools: string[]) => {
		active = tools;
	};
	pi.getAllTools = () =>
		[{ name: "mcp__context7__query_docs", exposure: "direct" }] as never[];
	pi.getFlag = () => "get-docs" as never;
	registerAgentProfiles(pi as never);
	const ctx = {
		cwd: process.cwd(),
		isProjectTrusted: () => true,
		ui: { setStatus() {}, notify() {} },
		sessionManager: { getBranch: () => [] },
	};
	await pi.handlers.get("session_start")![0]({}, ctx);
	assert.ok(active.includes("mcp__context7__query_docs"));
});

test("switching profiles restores a previously hidden allowed MCP tool", async () => {
	const pi = fakePi();
	let active = ["read", "mcp__context7__query_docs"];
	pi.getActiveTools = () => [...active];
	pi.setActiveTools = (tools: string[]) => {
		active = tools;
	};
	registerAgentProfiles(pi as never);
	const ctx = {
		cwd: process.cwd(),
		isProjectTrusted: () => true,
		ui: { setStatus() {}, notify() {} },
		sessionManager: { getBranch: () => [] },
	};
	await pi.handlers.get("session_start")![0]({}, ctx);
	assert.ok(active.includes("mcp__context7__query_docs"));
	await pi.commands.get("swa").handler("tester", ctx);
	assert.deepEqual(active, ["read"]);
	await pi.commands.get("swa").handler("general", ctx);
	assert.ok(active.includes("mcp__context7__query_docs"));
});

test("general advertises and allows every bundled skill, but specialist roles remain scoped", async (t) => {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "eregion-design-skills-"));
	t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
	const pi = fakePi();
	registerAgentProfiles(pi as never);
	const ctx = {
		cwd,
		ui: { setStatus() {}, notify() {} },
		sessionManager: { getBranch: () => [] },
	};
	await pi.handlers.get("session_start")![0]({}, ctx);
	const bundledNames = [
		...missingSkillPaths(cwd),
		...superpowersSkillPaths(),
	].map((skillPath) => path.basename(skillPath));
	const advertisedSkills = async () => {
		const options = {
			skills: [...bundledNames, "unassigned-external"].map((name) => ({
				name,
			})),
			sections: {},
		};
		await pi.handlers.get("before_agent_start")![0](
			{ systemPromptOptions: options },
			ctx,
		);
		return options.skills.map(({ name }) => name).sort();
	};
	assert.deepEqual(await advertisedSkills(), [...new Set(bundledNames)].sort());
	const input = pi.handlers.get("input")![0];
	for (const name of bundledNames)
		assert.equal(await input({ text: `/skill:${name}` }, ctx), undefined);
	assert.deepEqual(await input({ text: "/skill:unassigned-external" }, ctx), {
		action: "handled",
	});
	await pi.commands.get("swa").handler("designer", ctx);
	assert.deepEqual(await advertisedSkills(), ["impeccable", "unslop"]);
	assert.equal(
		await input({ text: "/skill:impeccable audit" }, ctx),
		undefined,
	);
	assert.deepEqual(await input({ text: "/skill:writing-plans" }, ctx), {
		action: "handled",
	});
});

test("before_agent_start filters profile skills and blocks unassigned MCP calls", async () => {
	const pi = fakePi();
	registerAgentProfiles(pi as never);
	const notifications: Array<[string, string]> = [];
	const ctx = {
		cwd: process.cwd(),
		ui: {
			setStatus() {},
			notify(message: string, level: string) {
				notifications.push([message, level]);
			},
		},
		sessionManager: { getBranch: () => [] },
		getSystemPromptOptions: () => ({ skills: [] }),
	};
	await pi.handlers.get("session_start")![0]({}, ctx);
	const options = {
		skills: [{ name: "writing-plans" }, { name: "external-skill" }],
		sections: {} as Record<string, string>,
	};
	await pi.handlers.get("before_agent_start")![0](
		{ systemPromptOptions: options },
		ctx,
	);
	assert.deepEqual(options.skills, [{ name: "writing-plans" }]);
	assert.match(options.sections.agent_profile, /general/i);
	const denied = await pi.handlers.get("tool_call")![0](
		{ toolName: "mcp__github__search", input: {} },
		ctx,
	);
	assert.equal(denied.block, true);
	const nested = await pi.handlers.get("tool_call")![0](
		{
			toolName: "mcp__github__search",
			input: {},
			parentToolCallId: "codemode-1",
		},
		ctx,
	);
	assert.equal(nested.block, true);
	const skillInput = await pi.handlers.get("input")![0](
		{ text: "/skill:external-skill create a plan" },
		ctx,
	);
	assert.deepEqual(skillInput, { action: "handled" });
	assert.equal(notifications.length, 1);
	assert.match(notifications[0][0], /not assigned.*general.*\/list-agents/i);
	assert.equal(notifications[0][1], "warning");
});
