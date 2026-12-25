import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { findVerifiedPi } from "./fixtures/auto-compact-session.js";

async function run(
	both: boolean,
	tui: "none" | "finish" | "cancel" = "none",
	primaryOnly = false,
	restore = false,
	unknownClaude = false,
) {
	const dir = mkdtempSync(join(tmpdir(), "eregion-real-model-"));
	const path = join(dir, "session.jsonl");
	const requests: { model: string; messages: unknown[] }[] = [];
	const server = createServer(async (req, res) => {
		let raw = "";
		for await (const part of req) raw += part;
		const body = JSON.parse(raw) as (typeof requests)[number];
		requests.push(body);
		const count = requests.length;
		if (count === 2) {
			res.writeHead(400, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					error: {
						message:
							"ChatGPT user has reached their Subscription Sharing usage limit",
					},
				}),
			);
			return;
		}
		if (restore && count === 3) await delay(350);
		res.setHeader("Content-Type", "text/event-stream");
		const chunk = {
			id: "fixture",
			object: "chat.completion.chunk",
			model: body.model,
			created: 1,
		};
		const delta =
			count === 1
				? {
						tool_calls: [
							{
								index: 0,
								id: "only-effect",
								type: "function",
								function: { name: "fixture_effect", arguments: "{}" },
							},
						],
					}
				: { content: "Fallback completed" };
		res.write(
			`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`,
		);
		res.end(
			`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: count === 1 ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`,
		);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	try {
		const pi = findVerifiedPi(dir);
		const address = server.address();
		if (!address || typeof address === "string")
			throw new Error("fixture failed to listen");
		writeFileSync(
			join(dir, "settings.json"),
			JSON.stringify({
				retry: { enabled: false },
				compaction: { enabled: false },
			}),
		);
		let stderr = "";
		let stdout = "";
		const code = await new Promise<number | null>((resolve, reject) => {
			const args = [
				"--agent-dir",
				dir,
				"--offline",
				"-ne",
				"-ns",
				"-np",
				"-nc",
				"-na",
				"--session",
				path,
				"--model",
				"openai/quota-primary",
				"--tools",
				"fixture_effect",
				"-e",
				fileURLToPath(
					new URL("./fixtures/model-config-pi-extension.ts", import.meta.url),
				),
			];
			const prompt = "Perform the fixture effect once.";
			const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
			const command =
				tui === "none"
					? [
							pi,
							...args,
							"--mode",
							"json",
							"-p",
							prompt,
							...(restore ? ["Now reply without tools."] : []),
						]
					: [
							"script",
							"-qefc",
							`stty cols 120 rows 30; exec ${[pi, ...args, "--tui-mode", "regular", prompt].map(quote).join(" ")}`,
							"/dev/null",
						];
			const child = spawn(command[0]!, command.slice(1), {
				cwd: dir,
				stdio: ["pipe", "pipe", "pipe"],
				env: {
					PATH: process.env.PATH,
					HOME: dir,
					TERM: "xterm-256color",
					EREGION_MODEL_FIXTURE: `http://127.0.0.1:${address.port}/v1`,
					EREGION_MODEL_BOTH: both ? "1" : "0",
					EREGION_MODEL_CANCEL: tui === "cancel" ? "1" : "0",
					EREGION_MODEL_PRIMARY_ONLY: primaryOnly ? "1" : "0",
					EREGION_MODEL_RESTORE: restore ? "1" : "0",
					EREGION_MODEL_UNKNOWN_CLAUDE: unknownClaude ? "1" : "0",
				},
				timeout: 12_000,
			});
			if (tui === "none") child.stdin.end();
			let cancelled = false;
			const watcher =
				tui === "none"
					? undefined
					: setInterval(() => {
							if (!existsSync(path)) return;
							const data = readFileSync(path, "utf8");
							if (
								tui === "cancel" &&
								!cancelled &&
								data.includes('"waiting":true')
							) {
								cancelled = true;
								child.stdin.write("\x1b");
							}
							if (
								data.includes('"customType":"eregion-subscription-settled"')
							) {
								clearInterval(watcher);
								child.stdin.write("\x04");
							}
						}, 35);
			child.stdout.on("data", (data) => {
				stdout += data;
			});
			child.stderr.on("data", (data) => {
				stderr += data;
			});
			child.once("error", reject);
			child.once("close", (code) => {
				clearInterval(watcher);
				resolve(code);
			});
		});
		if (!existsSync(path))
			throw new Error(
				`Pi did not write a session (exit ${code}): ${stderr || stdout}`,
			);
		const session = readFileSync(path, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		return { requests, code, session, stderr, stdout };
	} finally {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		rmSync(dir, { recursive: true, force: true });
	}
}

for (const both of [false, true])
	test(`real Pi ${both ? "waits for the first reset" : "switches immediately"} without replaying a completed tool`, async () => {
		const result = await run(both);
		expect(result.stderr).toBe("");
		expect(result.requests.map(({ model }) => model)).toEqual([
			"quota-primary",
			"quota-primary",
			"quota-secondary",
		]);
		expect(
			result.session.filter((entry) => entry.message?.role === "user"),
		).toHaveLength(1);
		expect(
			result.session.filter((entry) => entry.message?.role === "toolResult"),
		).toHaveLength(1);
		expect(JSON.stringify(result.requests[2]?.messages)).toContain(
			"retained-effect-result",
		);
		expect(
			result.session.filter(
				(entry) => entry.customType === "eregion-subscription-settled",
			),
		).toHaveLength(1);
		expect(
			result.session
				.filter((entry) => entry.customType === "eregion-subscription-wait")
				.map(({ data }) => data.waiting),
		).toEqual(both ? [true, false] : []);
		expect(result.stdout).toContain("Fallback completed");
		expect(result.code).toBe(0);
	}, 15_000);

test("disabling auto-switch waits for the primary instead of calling Claude", async () => {
	const result = await run(true, "none", true);
	expect(result.code).toBe(0);
	expect(result.requests.map(({ model }) => model)).toEqual([
		"quota-primary",
		"quota-primary",
		"quota-primary",
	]);
	expect(
		result.session
			.filter(({ customType }) => customType === "eregion-subscription-wait")
			.map(({ data }) => data.waiting),
	).toEqual([true, false]);
});

test("unknown Claude subscription capacity does not risk paid extra usage", async () => {
	const result = await run(false, "none", false, false, true);
	expect(result.code).toBe(0);
	expect(result.requests.map(({ model }) => model)).toEqual([
		"quota-primary",
		"quota-primary",
		"quota-primary",
	]);
}, 15_000);

test("the next real Pi prompt returns to the primary after a confirmed reset", async () => {
	const result = await run(false, "none", false, true);
	expect(result.code).toBe(0);
	expect(result.requests.map(({ model }) => model)).toEqual([
		"quota-primary",
		"quota-primary",
		"quota-secondary",
		"quota-primary",
	]);
	expect(
		result.session.filter(
			({ customType }) => customType === "eregion-subscription-settled",
		),
	).toHaveLength(2);
});

test("real Pi TUI settles once after waiting and retrying on Claude", async () => {
	const result = await run(true, "finish");
	expect(result.code).toBe(0);
	expect(result.requests.map(({ model }) => model)).toEqual([
		"quota-primary",
		"quota-primary",
		"quota-secondary",
	]);
	expect(
		result.session.filter((entry) => entry.message?.role === "toolResult"),
	).toHaveLength(1);
	expect(
		result.session.filter(
			(entry) => entry.customType === "eregion-subscription-settled",
		),
	).toHaveLength(1);
});

test("real Pi TUI Escape cancels a pending quota wait without requesting another model", async () => {
	const stopped = await run(true, "cancel");
	expect(stopped.requests.map(({ model }) => model)).toEqual([
		"quota-primary",
		"quota-primary",
	]);
	expect(
		stopped.session
			.filter(({ customType }) => customType === "eregion-subscription-wait")
			.map(({ data }) => data.waiting),
	).toEqual([true, false]);
	expect(
		stopped.session.find(
			({ customType }) => customType === "eregion-subscription-settled",
		)?.data.aborted,
	).toBe(true);
	expect(stopped.code).toBe(0);
}, 15_000);
