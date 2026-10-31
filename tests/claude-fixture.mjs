#!/usr/bin/env node
import { randomUUID } from "node:crypto";

const args = process.argv.slice(2);
if (args.includes("--version")) {
	console.log("2.1.310-fixture");
	process.exit(0);
}
const value = (flag) => {
	const index = args.indexOf(flag);
	return index >= 0 ? args[index + 1] : undefined;
};
const sessionId = value("--resume") || value("--session-id") || randomUUID();
const scenario = process.env.CLAUDE_FIXTURE_SCENARIO || "basic";
const send = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);
const _permission = (id, tool_name, input, subtype = "can_use_tool") => ({
	type: "control_request",
	request_id: id,
	request: { subtype, tool_name, input, tool_use_id: `tool-${id}` },
});
const responses = new Map();
let expected = 0;
let started = false;
let buffer = "";

function finish() {
	const summary = JSON.stringify(
		[...responses.entries()].map(([id, response]) => ({ id, ...response })),
	);
	send({
		type: "result",
		subtype: "success",
		session_id: sessionId,
		result: summary,
		structured_output: { phase: "build", summary },
		is_error: false,
	});
}

function start() {
	send({ type: "system", subtype: "init", session_id: sessionId });
	if (scenario === "basic") {
		send({
			type: "assistant",
			session_id: sessionId,
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: "Working" },
					{
						type: "tool_use",
						id: "fixture-read",
						name: "Read",
						input: { path: "README.md" },
					},
				],
			},
		});
		send({
			type: "user",
			session_id: sessionId,
			message: {
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "fixture-read",
						content: "README",
					},
				],
			},
		});
		send({
			type: "result",
			subtype: "success",
			session_id: sessionId,
			result: '{"phase":"build","summary":"fixture handoff"}',
			structured_output: { phase: "build", summary: "fixture handoff" },
			is_error: false,
		});
		return;
	}
	const frames = JSON.parse(process.env.CLAUDE_FIXTURE_REQUESTS || "[]");
	expected = frames.filter((frame) => frame.request_id).length;
	for (const frame of frames) send(frame);
	if (scenario === "hang") setInterval(() => {}, 1000);
}

function handle(line) {
	if (!line.trim()) return;
	const frame = JSON.parse(line);
	if (frame.type === "user" && !started) {
		started = true;
		start();
		return;
	}
	if (frame.type !== "control_response") return;
	const body = frame.response || {};
	responses.set(body.request_id, {
		subtype: body.subtype,
		behavior: body.response?.behavior,
		message: body.response?.message,
		hasUpdatedInput: body.response?.updatedInput !== undefined,
		error: body.error,
	});
	if (responses.size >= expected && scenario !== "hang") finish();
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	buffer += chunk;
	const lines = buffer.split("\n");
	buffer = lines.pop() || "";
	for (const line of lines) handle(line);
});
process.stdin.on("end", () => {
	if (!started) process.exitCode = 2;
});
