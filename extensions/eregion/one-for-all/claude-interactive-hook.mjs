#!/usr/bin/env node
import fs from "node:fs";
import net from "node:net";

const metadataPath = process.argv[2];
const deny = (message, interrupt = false) => {
	process.stdout.write(
		`${JSON.stringify({
			hookSpecificOutput: {
				hookEventName: "PermissionRequest",
				decision: {
					behavior: "deny",
					message,
					...(interrupt ? { interrupt: true } : {}),
				},
			},
		})}\n`,
	);
	process.exitCode = interrupt ? 2 : 0;
};
let metadata;
try {
	metadata = JSON.parse(fs.readFileSync(metadataPath, "utf8"));
} catch {
	deny("Pi permission bridge metadata is unavailable", true);
}
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	input += chunk;
});
process.stdin.on("end", () => {
	let hook;
	try {
		hook = JSON.parse(input);
	} catch {
		deny("Malformed Claude permission request", true);
		return;
	}
	const endpoint = metadata?.endpoint;
	if (
		!endpoint?.socketPath ||
		!endpoint?.token ||
		typeof hook?.tool_name !== "string"
	) {
		deny("Pi permission bridge is unavailable", true);
		return;
	}
	const socket = net.createConnection(endpoint.socketPath);
	let buffer = "";
	let settled = false;
	const finish = (decision) => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		socket.destroy();
		const allow = decision?.behavior === "allow";
		const hookDecision = allow
			? {
					behavior: "allow",
					...(decision.updatedInput
						? { updatedInput: decision.updatedInput }
						: {}),
				}
			: {
					behavior: "deny",
					message: decision?.message || "Denied by Pi guardrails",
					...(decision?.interrupt ? { interrupt: true } : {}),
				};
		process.stdout.write(
			`${JSON.stringify({
				hookSpecificOutput: {
					hookEventName: "PermissionRequest",
					decision: hookDecision,
				},
			})}\n`,
		);
	};
	const timer = setTimeout(
		() =>
			finish({
				behavior: "deny",
				message: "Pi permission bridge timed out",
				interrupt: true,
			}),
		30000,
	);
	socket.on("connect", () =>
		socket.write(
			`${JSON.stringify({
				token: endpoint.token,
				interactiveClaude: {
					toolName: hook.tool_name,
					toolInput: hook.tool_input,
					cwd: metadata.cwd,
					workflow: metadata.workflow,
					role: metadata.role,
					phase: metadata.phase,
				},
			})}\n`,
		),
	);
	socket.on("data", (chunk) => {
		buffer += chunk;
		if (!buffer.includes("\n")) return;
		try {
			finish(JSON.parse(buffer.split("\n")[0]).decision);
		} catch {
			finish();
		}
	});
	socket.on("error", () => finish());
	socket.on("close", () => finish());
});
