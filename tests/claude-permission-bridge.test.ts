import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import {
	runClaudeSubagent,
	type ClaudeSubagentOptions,
} from "../extensions/eregion/one-for-all/claude-subagent.js";
import type { ProgressEvent } from "../extensions/eregion/one-for-all/types.js";
import {
	applyGuardrailChoice,
	classifyGuardrailRequest,
	renderGuardrailPrompt,
} from "../extensions/eregion/global/guardrail-policy.js";
import { GUARDRAIL_CHOICES } from "../extensions/eregion/global/guardrails-relay.js";
import {
	encodeClaudeControlResponse,
	parseClaudeControlRequest,
} from "../extensions/eregion/one-for-all/claude-protocol.js";

const fixture = path.join(
	path.dirname(new URL(import.meta.url).pathname),
	"claude-fixture.mjs",
);

// Captured once: tests that call setup() repeatedly must restore the true originals, not a prior setup's values.
const original = {
	bin: process.env.CLAUDE_CODE_BIN,
	scenario: process.env.CLAUDE_FIXTURE_SCENARIO,
	requests: process.env.CLAUDE_FIXTURE_REQUESTS,
	agentDir: process.env.PI_CODING_AGENT_DIR,
};

function setup(t: TestContext, requests: unknown[], scenario = "permissions") {
	const cwd = fs.mkdtempSync(path.join(process.cwd(), "claude-perm-test-"));
	fs.writeFileSync(path.join(cwd, "agent.md"), "agent");
	fs.chmodSync(fixture, 0o755);
	const previous = original;
	process.env.CLAUDE_CODE_BIN = fixture;
	process.env.CLAUDE_FIXTURE_SCENARIO = scenario;
	process.env.CLAUDE_FIXTURE_REQUESTS = JSON.stringify(requests);
	process.env.PI_CODING_AGENT_DIR = path.join(cwd, "agent");
	t.after(() => {
		for (const [key, value] of [
			["CLAUDE_CODE_BIN", previous.bin],
			["CLAUDE_FIXTURE_SCENARIO", previous.scenario],
			["CLAUDE_FIXTURE_REQUESTS", previous.requests],
			["PI_CODING_AGENT_DIR", previous.agentDir],
		] as const) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		fs.rmSync(cwd, { recursive: true, force: true });
	});
	return cwd;
}

const request = (
	id: string,
	tool_name: string,
	input: unknown,
	subtype = "can_use_tool",
) => ({
	type: "control_request",
	request_id: id,
	request: { subtype, tool_name, input },
});

type TestContextPicker = {
	pick: (
		title: string,
		choices: string[],
		opts: { signal: AbortSignal },
	) => string | undefined | Promise<string | undefined>;
	hasUI?: boolean;
};

function run(
	cwd: string,
	ctx: TestContextPicker | undefined,
	extra: Partial<ClaudeSubagentOptions> = {},
) {
	const prompts: string[] = [];
	const controller = new AbortController();
	const events: ProgressEvent[] = [];
	const wrapped =
		ctx === undefined
			? undefined
			: {
					hasUI: true,
					signal: controller.signal,
					...ctx,
					ui: {
						select: async (
							title: string,
							choices: string[],
							opts: { signal: AbortSignal },
						) => {
							prompts.push(title);
							return ctx.pick(title, choices, opts);
						},
					},
				};
	const promise = runClaudeSubagent({
		cwd,
		agentPath: path.join(cwd, "agent.md"),
		task: "go",
		signal: controller.signal,
		agentName: "builder",
		phase: "build",
		activityLogPath: path.join(cwd, "activity.jsonl"),
		onProgress: (event: ProgressEvent) => events.push(event),
		execution: { executor: "claude", claude: { permissionMode: "manual" } },
		permissionContext: wrapped as ClaudeSubagentOptions["permissionContext"],
		permissionWorkflow: "PBT run",
		...extra,
	});
	return { promise, prompts, controller, events };
}

const handoff = (output: string): { id: string; behavior: string }[] =>
	JSON.parse(JSON.parse(output).summary);

test("protocol adapter parses can_use_tool frames and encodes exact allow/deny responses", () => {
	const parsed = parseClaudeControlRequest(
		request("r1", "Bash", { command: "ls" }),
	);
	assert.deepEqual(parsed, {
		requestId: "r1",
		subtype: "can_use_tool",
		toolName: "Bash",
		input: { command: "ls" },
	});
	assert.equal(parseClaudeControlRequest({ type: "assistant" }), undefined);
	assert.deepEqual(
		JSON.parse(
			encodeClaudeControlResponse("r1", {
				behavior: "allow",
				updatedInput: { command: "ls" },
			}),
		),
		{
			type: "control_response",
			response: {
				subtype: "success",
				request_id: "r1",
				response: { behavior: "allow", updatedInput: { command: "ls" } },
			},
		},
	);
	assert.deepEqual(
		JSON.parse(
			encodeClaudeControlResponse("r1", { behavior: "deny", message: "no" }),
		).response.response,
		{ behavior: "deny", message: "no" },
	);
});

test("shared policy classifies sensitive/outside paths and keeps choice semantics", () => {
	const cwd = fs.mkdtempSync(path.join(process.cwd(), "claude-policy-test-"));
	try {
		const sensitive = classifyGuardrailRequest(
			{ tool: "read", path: ".env" },
			cwd,
		);
		assert.ok(sensitive);
		assert.equal(sensitive.check?.reasonType, "sensitive");
		assert.match(
			renderGuardrailPrompt(sensitive),
			/Read file — sensitive: \.env file/,
		);
		assert.equal(
			classifyGuardrailRequest({ tool: "read", path: "src/a.ts" }, cwd),
			null,
		);
		assert.equal(
			classifyGuardrailRequest(
				{ tool: "bash", command: "cat /etc/passwd" },
				cwd,
			)?.check?.reasonType,
			"outside",
		);
		assert.deepEqual(applyGuardrailChoice("Allow this once", sensitive, cwd), {
			allow: true,
			stop: false,
		});
		assert.equal(applyGuardrailChoice("Reject", sensitive, cwd).allow, false);
		assert.deepEqual(
			{ ...applyGuardrailChoice("Reject and stop execution", sensitive, cwd) }
				.stop,
			true,
		);
		assert.equal(applyGuardrailChoice(undefined, sensitive, cwd).allow, false);
	} finally {
		fs.rmSync(cwd, { recursive: true, force: true });
	}
});

test("project-local Claude reads, writes, edits, and commands are allowed without prompting", async (t) => {
	const cwd = setup(t, [
		request("r1", "Read", { file_path: "src/a.ts" }),
		request("w1", "Write", { file_path: "src/a.ts", content: "text" }),
		request("e1", "Edit", {
			file_path: "src/a.ts",
			old_string: "old",
			new_string: "new",
		}),
		request("s1", "Read", { file_path: ".env" }),
		request("b1", "Bash", { command: "printf local > src/a.ts" }),
	]);
	const { promise, prompts } = run(cwd, {
		pick: () => {
			throw new Error(
				"project-local Claude operations must not open a permission prompt",
			);
		},
	});
	const result = await promise;
	assert.equal(result.exitCode, 0);
	assert.deepEqual(
		handoff(result.output).map((r) => [r.id, r.behavior]),
		[
			["r1", "allow"],
			["w1", "allow"],
			["e1", "allow"],
			["s1", "allow"],
			["b1", "allow"],
		],
	);
	assert.deepEqual(prompts, []);
});

test("outside Claude targets show the operation, exact target, and reason before the parent prompt", async (t) => {
	const cwd = setup(t, [
		request("r1", "Read", { file_path: "/etc/hosts" }),
		request("b1", "Bash", { command: "cat /etc/hosts" }),
	]);
	const { promise, prompts } = run(cwd, { pick: () => "Allow this once" });
	await promise;
	assert.match(prompts[0], /Read file — outside working directory/);
	assert.match(prompts[0], /Target path:.*\/etc\/hosts/);
	assert.match(prompts[0], /Path:.*\/etc\/hosts/);
	assert.match(prompts[1], /Bash command — outside working directory/);
	assert.match(prompts[1], /Target path:.*\/etc\/hosts/);
	assert.match(prompts[1], /Command:.*cat \/etc\/hosts/);
});

test("external Claude prompts offer the full guardrail grant scopes", async (t) => {
	const cwd = setup(t, [request("p1", "Read", { file_path: "/etc/hosts" })]);
	let offered: string[] = [];
	const { promise } = run(cwd, {
		pick: (_title: string, choices: string[]) => {
			offered = choices;
			return "Allow this once";
		},
	});
	await promise;
	assert.deepEqual(offered, GUARDRAIL_CHOICES);
	assert.equal(fs.existsSync(path.join(cwd, ".pi")), false);
	assert.equal(
		fs.existsSync(path.join(cwd, "agent", "guardrails.json")),
		false,
	);
});

test("a project grant for an external Claude path is reused without another prompt", async (t) => {
	const cwd = setup(t, []);
	const approved = path.join(path.dirname(cwd), "approved.txt");
	process.env.CLAUDE_FIXTURE_REQUESTS = JSON.stringify([
		request("g1", "Read", { file_path: approved }),
	]);
	let prompts = 0;
	const first = await run(cwd, {
		pick: () => {
			prompts++;
			return "Allow and add path to project whitelist";
		},
	}).promise;
	assert.equal(first.exitCode, 0);
	process.env.CLAUDE_FIXTURE_REQUESTS = JSON.stringify([
		request("g2", "Read", { file_path: approved }),
	]);
	const second = await run(cwd, {
		pick: () => {
			prompts++;
			throw new Error("project grant must prevent another prompt");
		},
	}).promise;
	assert.equal(second.exitCode, 0);
	assert.equal(prompts, 1);
	assert.deepEqual(
		handoff(first.output).map((entry) => entry.behavior),
		["allow"],
	);
	assert.deepEqual(
		handoff(second.output).map((entry) => entry.behavior),
		["allow"],
	);
	assert.deepEqual(
		JSON.parse(
			fs.readFileSync(path.join(cwd, ".pi", "guardrails.json"), "utf8"),
		),
		{ whitelist: [approved] },
	);
});

test("reject denies only that request and lets the phase continue", async (t) => {
	const cwd = setup(t, [request("r1", "Bash", { command: "cat /etc/hosts" })]);
	const result = await run(cwd, { pick: () => "Reject" }).promise;
	assert.equal(result.exitCode, 0);
	assert.equal(handoff(result.output)[0].behavior, "deny");
});

test("reject and stop denies and fails the phase", async (t) => {
	const cwd = setup(
		t,
		[request("x1", "Bash", { command: "cat /etc/hosts" })],
		"hang",
	);
	const result = await run(cwd, { pick: () => "Reject and stop execution" })
		.promise;
	assert.notEqual(result.exitCode, 0);
	assert.match(result.errorMessage || "", /stop/i);
});

for (const [name, pick] of [
	["selector cancellation", () => undefined],
	["unknown choice", () => "Allow forever"],
] as const) {
	test(`${name} denies and fails the phase`, async (t) => {
		const cwd = setup(t, [
			request("c1", "Bash", { command: "cat /etc/hosts" }),
		]);
		const result = await run(cwd, { pick }).promise;
		assert.notEqual(result.exitCode, 0);
		assert.match(result.errorMessage || "", /permission/i);
	});
}

test("missing parent UI denies and fails the phase", async (t) => {
	const cwd = setup(t, [request("n1", "Bash", { command: "cat /etc/hosts" })]);
	for (const permissionContext of [
		undefined,
		{ hasUI: false, ui: { select: async () => "Allow this once" } },
	]) {
		const result = await run(
			cwd,
			permissionContext === undefined
				? undefined
				: { ...permissionContext, pick: () => "Allow this once" },
		).promise;
		assert.notEqual(result.exitCode, 0);
	}
});

test("protocol mismatch and invalid payloads are denied and fail the phase", async (t) => {
	for (const frame of [
		request("m1", "Bash", { command: "ls" }, "set_permission_mode"),
		request("m2", "", { command: "ls" }),
		request("m3", "Bash", "not-an-object"),
	]) {
		const cwd = setup(t, [frame]);
		let asked = 0;
		const result = await run(cwd, {
			pick: () => {
				asked++;
				return "Allow this once";
			},
		}).promise;
		assert.notEqual(result.exitCode, 0);
		assert.equal(asked, 0);
	}
});

test("child abort denies the pending request and aborts the phase", async (t) => {
	const cwd = setup(
		t,
		[request("b1", "Bash", { command: "cat /etc/hosts" })],
		"hang",
	);
	const run1 = run(cwd, {
		pick: (_t: string, _c: string[], opts: { signal: AbortSignal }) =>
			new Promise((resolve) =>
				opts.signal.addEventListener("abort", () => resolve(undefined)),
			),
	});
	setTimeout(() => run1.controller.abort(), 300);
	const result = await run1.promise;
	assert.notEqual(result.exitCode, 0);
	assert.match(result.errorMessage || "", /abort/i);
});

test("parallel requests are queued deterministically and answered independently", async (t) => {
	const cwd = setup(t, [
		request("q1", "Bash", { command: "cat /etc/hosts" }),
		request("q2", "Edit", { file_path: "/etc/hosts" }),
	]);
	let active = 0;
	let overlap = false;
	const picks = ["Reject", "Allow this once"];
	const { promise } = run(cwd, {
		pick: async () => {
			if (++active > 1) overlap = true;
			await new Promise((r) => setTimeout(r, 30));
			active--;
			return picks.shift();
		},
	});
	const result = await promise;
	assert.equal(overlap, false);
	assert.deepEqual(
		handoff(result.output)
			.map((r) => [r.id, r.behavior])
			.sort(),
		[
			["q1", "deny"],
			["q2", "allow"],
		],
	);
});

test("journal keeps redacted decision metadata, not raw request payloads", async (t) => {
	const cwd = setup(t, [
		request("j1", "Bash", { command: "cat /etc/hosts # SUPERSECRETVALUE" }),
	]);
	await run(cwd, { pick: () => "Allow this once" }).promise;
	const journal = fs.readFileSync(
		path.join(cwd, "claude-builder.events.jsonl"),
		"utf8",
	);
	assert.doesNotMatch(journal, /SUPERSECRETVALUE/);
	assert.match(journal, /j1/);
});
