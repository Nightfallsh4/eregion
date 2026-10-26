import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { runClaudeSubagent } from "../extensions/eregion/one-for-all/claude-subagent.js";
import { applyGuardrailChoice, classifyGuardrailRequest, renderGuardrailPrompt } from "../extensions/eregion/global/guardrail-policy.js";
import { encodeClaudeControlResponse, parseClaudeControlRequest } from "../extensions/eregion/one-for-all/claude-protocol.js";

const fixture = path.join(path.dirname(new URL(import.meta.url).pathname), "claude-fixture.mjs");

// Captured once: tests that call setup() repeatedly must restore the true originals, not a prior setup's values.
const original = { bin: process.env.CLAUDE_CODE_BIN, scenario: process.env.CLAUDE_FIXTURE_SCENARIO, requests: process.env.CLAUDE_FIXTURE_REQUESTS, agentDir: process.env.PI_CODING_AGENT_DIR };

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
		for (const [key, value] of [["CLAUDE_CODE_BIN", previous.bin], ["CLAUDE_FIXTURE_SCENARIO", previous.scenario], ["CLAUDE_FIXTURE_REQUESTS", previous.requests], ["PI_CODING_AGENT_DIR", previous.agentDir]] as const) {
			if (value === undefined) delete process.env[key]; else process.env[key] = value;
		}
		fs.rmSync(cwd, { recursive: true, force: true });
	});
	return cwd;
}

const request = (id: string, tool_name: string, input: unknown, subtype = "can_use_tool") => ({ type: "control_request", request_id: id, request: { subtype, tool_name, input } });

function run(cwd: string, ctx: unknown, extra: Record<string, unknown> = {}) {
	const prompts: string[] = [];
	const controller = new AbortController();
	const events: any[] = [];
	const wrapped = ctx === undefined ? undefined : { hasUI: true, signal: controller.signal, ...(ctx as any), ui: { select: async (title: string, choices: string[], opts: unknown) => { prompts.push(title); return (ctx as any).pick(title, choices, opts); } } };
	const promise = runClaudeSubagent({
		cwd, agentPath: path.join(cwd, "agent.md"), task: "go", signal: controller.signal, agentName: "builder", phase: "build",
		activityLogPath: path.join(cwd, "activity.jsonl"), onProgress: (event) => events.push(event),
		execution: { executor: "claude", claude: { permissionMode: "manual" } },
		permissionContext: wrapped, permissionWorkflow: "PBT run", ...extra,
	} as any);
	return { promise, prompts, controller, events };
}

const handoff = (output: string): any[] => JSON.parse(JSON.parse(output).summary);

test("protocol adapter parses can_use_tool frames and encodes exact allow/deny responses", () => {
	const parsed = parseClaudeControlRequest(request("r1", "Bash", { command: "ls" }) as any);
	assert.deepEqual(parsed, { requestId: "r1", subtype: "can_use_tool", toolName: "Bash", input: { command: "ls" } });
	assert.equal(parseClaudeControlRequest({ type: "assistant" } as any), undefined);
	assert.deepEqual(JSON.parse(encodeClaudeControlResponse("r1", { behavior: "allow", updatedInput: { command: "ls" } })), { type: "control_response", response: { subtype: "success", request_id: "r1", response: { behavior: "allow", updatedInput: { command: "ls" } } } });
	assert.deepEqual(JSON.parse(encodeClaudeControlResponse("r1", { behavior: "deny", message: "no" })).response.response, { behavior: "deny", message: "no" });
});

test("shared policy classifies sensitive/outside paths and keeps choice semantics", () => {
	const cwd = fs.mkdtempSync(path.join(process.cwd(), "claude-policy-test-"));
	try {
		const sensitive = classifyGuardrailRequest({ tool: "read", path: ".env" }, cwd)!;
		assert.equal(sensitive.check?.reasonType, "sensitive");
		assert.match(renderGuardrailPrompt(sensitive), /Read file — sensitive: \.env file/);
		assert.equal(classifyGuardrailRequest({ tool: "read", path: "src/a.ts" }, cwd), null);
		assert.equal(classifyGuardrailRequest({ tool: "bash", command: "cat /etc/passwd" }, cwd)!.check?.reasonType, "outside");
		assert.deepEqual(applyGuardrailChoice("Allow this once", sensitive, cwd), { allow: true, stop: false });
		assert.equal(applyGuardrailChoice("Reject", sensitive, cwd).allow, false);
		assert.deepEqual({ ...applyGuardrailChoice("Reject and stop execution", sensitive, cwd) }.stop, true);
		assert.equal(applyGuardrailChoice(undefined, sensitive, cwd).allow, false);
	} finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});

test("allowed native request is shown with workflow context and answered by its request id", async (t) => {
	const cwd = setup(t, [request("a1", "Edit", { file_path: "src/a.ts" })]);
	const { promise, prompts } = run(cwd, { pick: () => "Allow this once" });
	const result = await promise;
	assert.equal(result.exitCode, 0);
	assert.deepEqual(handoff(result.output).map((r) => [r.id, r.behavior]), [["a1", "allow"]]);
	assert.match(prompts[0], /PBT run/);
	assert.match(prompts[0], /builder/);
	assert.match(prompts[0], /Edit/);
	assert.match(prompts[0], /src\/a\.ts/);
});

test("sensitive and outside Claude targets are classified before the parent prompt", async (t) => {
	const cwd = setup(t, [request("s1", "Read", { file_path: ".env" }), request("o1", "Bash", { command: "cat /etc/hosts" })]);
	const { promise, prompts } = run(cwd, { pick: () => "Allow this once" });
	await promise;
	assert.match(prompts[0], /sensitive: \.env file/);
	assert.match(prompts[1], /outside working directory/);
});

test("Claude prompts only offer one-shot choices and never persist grants", async (t) => {
	const cwd = setup(t, [request("p1", "Read", { file_path: ".env" })]);
	let offered: string[] = [];
	const { promise } = run(cwd, { pick: (_title: string, choices: string[]) => { offered = choices; return "Allow this once"; } });
	await promise;
	assert.deepEqual(offered, ["Allow this once", "Reject", "Reject and stop execution"]);
	assert.equal(fs.existsSync(path.join(cwd, ".pi")), false);
	assert.equal(fs.existsSync(path.join(cwd, "agent", "guardrails.json")), false);
});

test("reject denies only that request and lets the phase continue", async (t) => {
	const cwd = setup(t, [request("r1", "Bash", { command: "ls" })]);
	const result = await run(cwd, { pick: () => "Reject" }).promise;
	assert.equal(result.exitCode, 0);
	assert.equal(handoff(result.output)[0].behavior, "deny");
});

test("reject and stop denies and fails the phase", async (t) => {
	const cwd = setup(t, [request("x1", "Bash", { command: "ls" })], "hang");
	const result = await run(cwd, { pick: () => "Reject and stop execution" }).promise;
	assert.notEqual(result.exitCode, 0);
	assert.match(result.errorMessage || "", /stop/i);
});

for (const [name, pick] of [["selector cancellation", () => undefined], ["unknown choice", () => "Allow forever"]] as const) {
	test(`${name} denies and fails the phase`, async (t) => {
		const cwd = setup(t, [request("c1", "Bash", { command: "ls" })]);
		const result = await run(cwd, { pick }).promise;
		assert.notEqual(result.exitCode, 0);
		assert.match(result.errorMessage || "", /permission/i);
	});
}

test("missing parent UI denies and fails the phase", async (t) => {
	const cwd = setup(t, [request("n1", "Bash", { command: "ls" })]);
	for (const permissionContext of [undefined, { hasUI: false, ui: { select: async () => "Allow this once" } }]) {
		const result = await run(cwd, permissionContext === undefined ? undefined : { ...permissionContext, pick: () => "Allow this once" }).promise;
		assert.notEqual(result.exitCode, 0);
	}
});

test("protocol mismatch and invalid payloads are denied and fail the phase", async (t) => {
	for (const frame of [request("m1", "Bash", { command: "ls" }, "set_permission_mode"), request("m2", "", { command: "ls" }), request("m3", "Bash", "not-an-object")]) {
		const cwd = setup(t, [frame]);
		let asked = 0;
		const result = await run(cwd, { pick: () => { asked++; return "Allow this once"; } }).promise;
		assert.notEqual(result.exitCode, 0);
		assert.equal(asked, 0);
	}
});

test("child abort denies the pending request and aborts the phase", async (t) => {
	const cwd = setup(t, [request("b1", "Bash", { command: "ls" })], "hang");
	const run1 = run(cwd, { pick: (_t: string, _c: string[], opts: { signal: AbortSignal }) => new Promise((resolve) => opts.signal.addEventListener("abort", () => resolve(undefined))) });
	setTimeout(() => run1.controller.abort(), 300);
	const result = await run1.promise;
	assert.notEqual(result.exitCode, 0);
	assert.match(result.errorMessage || "", /abort/i);
});

test("parallel requests are queued deterministically and answered independently", async (t) => {
	const cwd = setup(t, [request("q1", "Bash", { command: "ls" }), request("q2", "Edit", { file_path: "b.ts" })]);
	let active = 0;
	let overlap = false;
	const picks = ["Reject", "Allow this once"];
	const { promise } = run(cwd, { pick: async () => { if (++active > 1) overlap = true; await new Promise((r) => setTimeout(r, 30)); active--; return picks.shift(); } });
	const result = await promise;
	assert.equal(overlap, false);
	assert.deepEqual(handoff(result.output).map((r) => [r.id, r.behavior]).sort(), [["q1", "deny"], ["q2", "allow"]]);
});

test("journal keeps redacted decision metadata, not raw request payloads", async (t) => {
	const cwd = setup(t, [request("j1", "Bash", { command: "echo SUPERSECRETVALUE" })]);
	await run(cwd, { pick: () => "Allow this once" }).promise;
	const journal = fs.readFileSync(path.join(cwd, "claude-builder.events.jsonl"), "utf8");
	assert.doesNotMatch(journal, /SUPERSECRETVALUE/);
	assert.match(journal, /j1/);
});
