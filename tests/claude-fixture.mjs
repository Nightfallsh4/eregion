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
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
	if (!input.includes('"type":"user"')) process.exitCode = 2;
	const frames = [
		{ type: "system", subtype: "init", session_id: sessionId },
		{ type: "assistant", session_id: sessionId, message: { role: "assistant", content: [{ type: "text", text: "Working" }, { type: "tool_use", id: "fixture-read", name: "Read", input: { path: "README.md" } }] } },
		{ type: "user", session_id: sessionId, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "fixture-read", content: "README" }] } },
		{ type: "result", subtype: "success", session_id: sessionId, result: '{"phase":"build","summary":"fixture handoff"}', structured_output: { phase: "build", summary: "fixture handoff" }, is_error: false },
	];
	for (const frame of frames) process.stdout.write(`${JSON.stringify(frame)}\n`);
});
