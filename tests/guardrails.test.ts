import assert from "node:assert/strict";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	writeFileSync,
	rmSync,
	mkdirSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import guardrails from "../extensions/eregion/global/guardrails.js";

function harness(cwd: string) {
	let toolCall: (event: unknown, ctx: unknown) => Promise<unknown>;
	let toolResult: (event: unknown, ctx: unknown) => Promise<unknown>;
	let allow: (args: string, ctx: unknown) => Promise<void>;
	const choices: string[] = [];
	const notices: string[] = [];
	let prompts = 0;
	guardrails({
		on: (name: string, handler: typeof toolCall) => {
			if (name === "tool_call") toolCall = handler;
			if (name === "tool_result") toolResult = handler;
		},
		registerCommand: (_name: string, command: { handler: typeof allow }) => {
			allow = command.handler;
		},
	} as unknown as ExtensionAPI);
	const ctx = {
		cwd,
		hasUI: true,
		abort() {},
		ui: {
			notify: (message: string) => notices.push(message),
			select: async () => {
				prompts++;
				return choices.shift();
			},
		},
	};
	return {
		choices,
		notices,
		get prompts() {
			return prompts;
		},
		allow: (args: string) => allow(args, ctx),
		call: (toolName: string, input: Record<string, unknown>) =>
			toolCall({ toolName, input, toolCallId: "test-call" }, ctx),
		result: (command: string, output: string, isError = false) => {
			if (!toolResult)
				throw new Error("Guardrails did not register a tool_result handler");
			return toolResult(
				{
					toolName: "bash",
					toolCallId: "test-call",
					input: { command },
					content: [{ type: "text", text: output }],
					isError,
				},
				ctx,
			);
		},
	};
}

test("project whitelist persists for the current project and covers descendants, not sibling prefixes", async () => {
	const root = mkdtempSync(join(process.cwd(), "guardrails-test-"));
	const old = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	try {
		const cwd = join(root, "project");
		mkdirSync(cwd);
		const first = harness(cwd);
		await first.allow("project .env");
		await first.allow("project .env");
		assert.deepEqual(
			JSON.parse(readFileSync(join(cwd, ".pi/guardrails.json"), "utf8")),
			{ whitelist: [join(cwd, ".env")] },
		);
		assert.equal(await harness(cwd).call("read", { path: ".env" }), undefined);
		assert.equal(
			await harness(cwd).call("bash", { command: "cat .env" }),
			undefined,
		);
		const settingsWrite = harness(cwd);
		settingsWrite.choices.push("Reject");
		assert.ok(
			await settingsWrite.call("write", { path: ".pi/guardrails.json" }),
		);
		const other = harness(join(root, "other"));
		other.choices.push("Reject");
		assert.deepEqual(await other.call("read", { path: ".env" }), {
			block: true,
			reason:
				"Guardrails: Read file blocked — sensitive: .env file (rejected by user).",
		});
		const nested = harness(cwd);
		await nested.allow("project secrets");
		assert.equal(
			await harness(cwd).call("read", { path: "secrets/credentials.json" }),
			undefined,
		);
		const sibling = harness(cwd);
		sibling.choices.push("Reject");
		assert.ok(
			await sibling.call("read", { path: "secrets-other/credentials.json" }),
		);
	} finally {
		if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = old;
		rmSync(root, { recursive: true, force: true });
	}
});

test("plain Worktrunk create grants only the newly created matching branch", async () => {
	const root = mkdtempSync(join(tmpdir(), "guardrails-plain-worktree-"));
	try {
		const source = join(root, "source");
		mkdirSync(source);
		const git = (...args: string[]) =>
			execFileSync("git", ["-C", source, ...args], { stdio: "pipe" });
		git("init", "-q");
		git("config", "user.email", "test@example.test");
		git("config", "user.name", "Test");
		git("commit", "--allow-empty", "-qm", "initial");
		const session = harness(source);
		const command = "wt switch --create esf-tasks-1-3";
		await session.call("bash", { command });
		const target = join(root, "target");
		git("worktree", "add", "-qb", "esf-tasks-1-3", target);
		await session.result(command, "human-readable output");
		assert.deepEqual(
			JSON.parse(readFileSync(join(source, ".pi/guardrails.json"), "utf8")),
			{ whitelist: [realpathSync(target)] },
		);
		const unchanged = readFileSync(join(source, ".pi/guardrails.json"), "utf8");
		const existing = join(root, "existing");
		git("worktree", "add", "-qb", "existing", existing);
		await session.call("bash", { command: "wt switch --create existing" });
		await session.result("wt switch --create existing", "success");
		await session.call("bash", { command: "wt switch --create failed" });
		git("worktree", "add", "-qb", "failed", join(root, "failed"));
		await session.result("wt switch --create failed", "error", true);
		await session.call("bash", { command: "wt switch --create requested" });
		git("worktree", "add", "-qb", "other", join(root, "other"));
		await session.result("wt switch --create requested", "success");
		assert.equal(
			readFileSync(join(source, ".pi/guardrails.json"), "utf8"),
			unchanged,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("automatically whitelists a verified Worktrunk-created worktree and rejects unverified results", async () => {
	const root = mkdtempSync(join(tmpdir(), "guardrails-worktree-test-"));
	const old = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	try {
		const source = join(root, "source");
		const target = join(root, "target");
		mkdirSync(source);
		const git = (...args: string[]) =>
			execFileSync("git", ["-C", source, ...args], { stdio: "pipe" });
		git("init", "-q");
		git("config", "user.email", "guardrails@example.test");
		git("config", "user.name", "Guardrails Test");
		writeFileSync(join(source, "tracked.txt"), "initial\n");
		git("add", "tracked.txt");
		git("commit", "-qm", "initial");
		git("worktree", "add", "-qb", "feature", target);

		const created = harness(source);
		const output = JSON.stringify({ action: "created", path: target });
		assert.equal(
			await created.result("wt switch --create feature --format=json", output),
			undefined,
		);
		const canonicalTarget = realpathSync(target);
		assert.deepEqual(
			JSON.parse(readFileSync(join(source, ".pi/guardrails.json"), "utf8")),
			{ whitelist: [canonicalTarget] },
		);
		assert.equal(
			await harness(source).call("read", { path: canonicalTarget }),
			undefined,
		);
		assert.equal(
			await harness(source).call("write", {
				path: join(canonicalTarget, "new.txt"),
			}),
			undefined,
		);
		assert.equal(
			await harness(source).call("edit", {
				path: join(canonicalTarget, "tracked.txt"),
			}),
			undefined,
		);

		const wrappedTarget = join(root, "wrapped-target");
		git("worktree", "add", "-qb", "wrapped", wrappedTarget);
		assert.equal(
			await created.result(
				"wt list --format=json >/dev/null && wt switch --create wrapped --format=json",
				JSON.stringify({ action: "created", path: wrappedTarget }),
			),
			undefined,
		);
		assert.deepEqual(
			JSON.parse(readFileSync(join(source, ".pi/guardrails.json"), "utf8")),
			{
				whitelist: [canonicalTarget, realpathSync(wrappedTarget)],
			},
		);

		const checkedTarget = join(root, "checked-target");
		git("worktree", "add", "-qb", "factory-chat-to-review", checkedTarget);
		assert.equal(
			await created.result(
				"wt switch --create factory-chat-to-review --base @ --no-hooks --no-cd --format json; command -v bun; command -v podman",
				JSON.stringify({ action: "created", path: checkedTarget }),
			),
			undefined,
		);
		assert.deepEqual(
			JSON.parse(readFileSync(join(source, ".pi/guardrails.json"), "utf8")),
			{
				whitelist: [
					canonicalTarget,
					realpathSync(wrappedTarget),
					realpathSync(checkedTarget),
				],
			},
		);

		const globalOptionsTarget = join(root, "global-options-target");
		git(
			"worktree",
			"add",
			"-qb",
			"factory-phase-02-projects-previews",
			globalOptionsTarget,
		);
		assert.equal(
			await created.result(
				`wt -C ${source} -y switch --create factory-phase-02-projects-previews --base main --no-cd --format json`,
				JSON.stringify({ action: "created", path: globalOptionsTarget }),
			),
			undefined,
		);
		assert.deepEqual(
			JSON.parse(readFileSync(join(source, ".pi/guardrails.json"), "utf8")),
			{
				whitelist: [
					canonicalTarget,
					realpathSync(wrappedTarget),
					realpathSync(checkedTarget),
					realpathSync(globalOptionsTarget),
				],
			},
		);

		const spoofedTarget = join(root, "spoofed-target");
		git("worktree", "add", "-qb", "spoofed", spoofedTarget);
		const unchanged = readFileSync(join(source, ".pi/guardrails.json"), "utf8");
		assert.equal(
			await created.result(
				'wt switch --create ignored --format=json || printf \'%s\\n\' \'{"action":"created","path":"/spoofed"}\'',
				JSON.stringify({ action: "created", path: spoofedTarget }),
			),
			undefined,
		);
		assert.equal(
			readFileSync(join(source, ".pi/guardrails.json"), "utf8"),
			unchanged,
		);

		assert.equal(
			await harness(source).result("wt switch --create ignored", output),
			undefined,
		);
		assert.equal(
			await harness(source).result(
				"wt switch --create ignored --format=json",
				"not json",
			),
			undefined,
		);
		assert.equal(
			await harness(source).result(
				"wt switch --create ignored --format=json",
				output,
				true,
			),
			undefined,
		);
		assert.equal(
			await harness(source).result(
				"wt switch --create ignored --format=json",
				JSON.stringify({
					action: "created",
					path: join(root, "not-a-worktree"),
				}),
			),
			undefined,
		);
		assert.equal(
			readFileSync(join(source, ".pi/guardrails.json"), "utf8"),
			unchanged,
		);
		assert.ok(!existsSync(join(source, ".pi/guardrails-unverified.json")));
	} finally {
		if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = old;
		rmSync(root, { recursive: true, force: true });
	}
});

test("popup can persist global approval for bash, including /tmp execution; invalid settings fail closed", async () => {
	const root = mkdtempSync(join(process.cwd(), "guardrails-test-"));
	const old = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	try {
		const first = harness(root);
		first.choices.push("Allow and add path to global whitelist");
		assert.equal(await first.call("read", { path: ".env" }), undefined);
		assert.deepEqual(
			JSON.parse(readFileSync(join(root, "agent/guardrails.json"), "utf8")),
			{ whitelist: [join(root, ".env")] },
		);
		assert.equal(
			await harness(join(root, "other")).call("bash", {
				command: `cat ${join(root, ".env")}`,
			}),
			undefined,
		);
		const globalCommand = harness(root);
		await globalCommand.allow("global ../another path/.env");
		assert.ok(
			JSON.parse(
				readFileSync(join(root, "agent/guardrails.json"), "utf8"),
			).whitelist.includes(join(process.cwd(), "another path/.env")),
		);
		const script = join(tmpdir(), `guardrails-script-${process.pid}.sh`);
		const execCheck = harness(root);
		execCheck.choices.push("Allow and add path to project whitelist");
		assert.equal(
			await execCheck.call("bash", { command: `bash ${script}` }),
			undefined,
		);
		assert.equal(
			await harness(root).call("bash", { command: `bash ${script}` }),
			undefined,
		);
		writeFileSync(join(root, "agent/guardrails.json"), "invalid json");
		const broken = harness(root);
		await broken.allow("global credentials.json");
		assert.ok(
			broken.notices.some((notice) => notice.includes("Could not update")),
		);
		await assert.rejects(() =>
			broken.call("read", { path: "credentials.json" }),
		);
	} finally {
		if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = old;
		rmSync(root, { recursive: true, force: true });
	}
});
