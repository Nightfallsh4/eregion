import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	cpSync,
	existsSync,
	readFileSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, Context } from "@mariozechner/pi-ai";
import {
	connectPiBroker,
	servePiBroker,
} from "../extensions/eregion/factory/pi-broker-transport.js";
import type {
	PiProviderBackend,
	PiTurnBinding,
} from "../extensions/eregion/factory/pi-broker-protocol.js";

const context: Context = {
	messages: [{ role: "user", content: "Use a tool", timestamp: 1 }],
};
const binding = (phaseId = "phase-a"): PiTurnBinding => ({
	installationId: "installation",
	provider: "fixture",
	model: "model",
	attempt: 2,
	policyRevision: 1,
	profileRevision: 1,
	jobId: "job-fixture",
	taskId: "task-fixture",
	agentId: "reviewer",
	expiresAt: Date.now() + 20_000,
	nonce: randomUUID(),
	phaseId,
});
const collect = async <T>(iterable: AsyncIterable<T>) => {
	const rows: T[] = [];
	for await (const row of iterable) rows.push(row);
	return rows;
};
async function fixture(reportsCost?: true) {
	const dir = mkdtempSync(join(tmpdir(), "pi-broker-"));
	const path = join(dir, "broker.sock");
	const observed: string[] = [];
	const secret = "provider-diagnostic-secret";
	let cancel!: () => void;
	const cancelled = new Promise<void>((resolve) => {
		cancel = resolve;
	});
	const backend: PiProviderBackend = {
		async listFactoryPiModels() {
			return [
				{ provider: "fixture", id: "model", available: true, reportsCost },
			];
		},
		async *stream(turn, _context, options) {
			observed.push(turn.phaseId);
			const toolCall = {
				type: "toolCall" as const,
				id: "call_1",
				name: "read",
				arguments: { path: "docs.md" },
			};
			const message: AssistantMessage = {
				role: "assistant",
				api: "fixture",
				provider: turn.provider,
				model: turn.model,
				timestamp: 1,
				usage: {
					input: turn.phaseId === "input-overrun" ? 50_000 : 3,
					output: 5,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: turn.phaseId === "missing-usage" ? 0 : 8,
					cost: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						total: turn.phaseId === "costly" ? 2 : 0,
					},
				},
				content: [toolCall],
				stopReason: "toolUse",
			};
			yield { type: "start", partial: { ...message, content: [] } };
			if (turn.phaseId === "slow") {
				await new Promise<void>((resolve) => {
					const halt = () => {
						cancel();
						resolve();
					};
					if (options?.signal?.aborted) halt();
					else options?.signal?.addEventListener("abort", halt, { once: true });
				});
				return;
			}
			if (turn.phaseId === "failed") throw new Error(secret);
			yield {
				type: "toolcall_end",
				contentIndex: 0,
				toolCall,
				partial: message,
			};
			yield { type: "done", reason: "toolUse", message };
		},
	};
	const start = () =>
		servePiBroker({
			socketPath: path,
			installationId: "installation",
			allowedModels: ["fixture/model"],
			backend,
		});
	let server = await start();
	return {
		observed,
		path,
		secret,
		cancelled,
		client: connectPiBroker(path),
		async restart() {
			await server.stop();
			server = await start();
		},
		async close() {
			await server.stop();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

test("the broker independently rejects hosted issuance without a required cost ceiling", async () => {
	const f = await fixture(true);
	try {
		await expect(
			f.client.issueHostedPhase(
				{ ...binding(), budgetRevision: 1 },
				{
					maxTurns: 1,
					maxPhaseMs: 30_000,
					maxInputTokens: 1000,
					maxOutputTokens: 100,
					maxConcurrentTurns: 1,
				},
			),
		).rejects.toThrow("budget-required");
		expect(f.observed).toEqual([]);
	} finally {
		await f.close();
	}
});

test("hosted phase duration can exceed the individual turn deadline", async () => {
	const f = await fixture();
	try {
		const turn = {
			...binding(),
			expiresAt: Date.now() + 180_000,
			budgetRevision: 1,
		};
		const cap = await f.client.issueHostedPhase(turn, {
			maxTurns: 1,
			maxPhaseMs: 200_000,
			maxInputTokens: 1000,
			maxOutputTokens: 100,
			maxConcurrentTurns: 1,
		});
		expect(
			(await collect(f.client.openHostedPhase(cap, turn, context))).at(-1)
				?.type,
		).toBe("done");
	} finally {
		await f.close();
	}
});

test("hosted phase authority caps total turns and remains bound to its identity", async () => {
	const f = await fixture();
	try {
		const turn = { ...binding(), budgetRevision: 1, profileRevision: 2 };
		const limits = {
			maxTurns: 1,
			maxPhaseMs: 30_000,
			maxInputTokens: 100,
			maxOutputTokens: 100,
			maxConcurrentTurns: 1,
		};
		const cap = await f.client.issueHostedPhase(turn, limits);
		await expect(
			collect(
				f.client.openHostedPhase(cap, { ...turn, agentId: "builder" }, context),
			),
		).rejects.toThrow("capability-denied");
		await expect(
			collect(
				f.client.openHostedPhase(cap, { ...turn, profileRevision: 3 }, context),
			),
		).rejects.toThrow("capability-denied");
		await collect(f.client.openHostedPhase(cap, turn, context));
		await expect(
			collect(f.client.openHostedPhase(cap, turn, context)),
		).rejects.toThrow();
		expect(f.observed).toEqual(["phase-a"]);
	} finally {
		await f.close();
	}
});

test("hosted phase serializes turns so concurrent streams cannot overspend a shared output budget", async () => {
	const f = await fixture();
	try {
		const turn = { ...binding("slow"), budgetRevision: 1 };
		const cap = await f.client.issueHostedPhase(turn, {
			maxTurns: 3,
			maxPhaseMs: 30_000,
			maxInputTokens: 10_000,
			maxOutputTokens: 10,
			maxConcurrentTurns: 2,
		});
		const stream = f.client
			.openHostedPhase(cap, turn, context)
			[Symbol.asyncIterator]();
		await stream.next();
		await expect(
			collect(f.client.openHostedPhase(cap, turn, context)),
		).rejects.toThrow("capability-denied");
		await stream.return?.();
		await f.cancelled;
		await expect(
			collect(f.client.openHostedPhase(cap, turn, context)),
		).rejects.toThrow("capability-denied");
		expect(f.observed).toEqual(["slow"]);
	} finally {
		await f.close();
	}
});

test("hosted phase revocation aborts its active turn and broker restart invalidates a fresh capability", async () => {
	const f = await fixture();
	try {
		const limits = {
			maxTurns: 3,
			maxPhaseMs: 30_000,
			maxInputTokens: 10_000,
			maxOutputTokens: 100,
			maxConcurrentTurns: 1,
		};
		const turn = { ...binding("slow"), budgetRevision: 1 };
		const cap = await f.client.issueHostedPhase(turn, limits);
		const stream = f.client
			.openHostedPhase(cap, turn, context)
			[Symbol.asyncIterator]();
		await stream.next();
		await f.client.revoke(turn);
		await f.cancelled;
		await expect(stream.next()).rejects.toThrow("capability-denied");
		await expect(
			collect(f.client.openHostedPhase(cap, turn, context)),
		).rejects.toThrow("capability-denied");
		const fresh = { ...binding("fresh"), budgetRevision: 1 };
		const old = await f.client.issueHostedPhase(fresh, limits);
		await f.restart();
		await expect(
			collect(f.client.openHostedPhase(old, fresh, context)),
		).rejects.toThrow("capability-denied");
	} finally {
		await f.close();
	}
});

test("hosted phase denies oversized contexts and fences exhausted output and reported cost", async () => {
	const f = await fixture();
	try {
		const base = {
			maxTurns: 2,
			maxPhaseMs: 30_000,
			maxInputTokens: 10_000,
			maxOutputTokens: 100,
			maxConcurrentTurns: 1,
		};
		const large = { ...binding("large"), budgetRevision: 1 };
		const restricted = await f.client.issueHostedPhase(large, {
			...base,
			maxInputTokens: 1,
		});
		await expect(
			collect(f.client.openHostedPhase(restricted, large, context)),
		).rejects.toThrow("capability-denied");
		const image = { ...binding("image"), budgetRevision: 1 };
		const imageCap = await f.client.issueHostedPhase(image, base);
		await expect(
			collect(
				f.client.openHostedPhase(imageCap, image, {
					messages: [
						{
							role: "user",
							timestamp: 1,
							content: [{ type: "image", mimeType: "image/png", data: "AAAA" }],
						},
					],
				}),
			),
		).rejects.toThrow("invalid-request");
		const costly = { ...binding("costly"), budgetRevision: 1 };
		const costlyCap = await f.client.issueHostedPhase(costly, {
			...base,
			maxReportedCost: 1,
		});
		await expect(
			collect(f.client.openHostedPhase(costlyCap, costly, context)),
		).rejects.toThrow("capability-denied");
		await expect(
			collect(f.client.openHostedPhase(costlyCap, costly, context)),
		).rejects.toThrow("capability-denied");
		const inputOverrun = { ...binding("input-overrun"), budgetRevision: 1 };
		const inputCap = await f.client.issueHostedPhase(inputOverrun, base);
		await expect(
			collect(f.client.openHostedPhase(inputCap, inputOverrun, context)),
		).rejects.toThrow("capability-denied");
		await expect(
			collect(f.client.openHostedPhase(inputCap, inputOverrun, context)),
		).rejects.toThrow("capability-denied");
		const output = { ...binding("output"), budgetRevision: 1 };
		const outputCap = await f.client.issueHostedPhase(output, {
			...base,
			maxOutputTokens: 4,
		});
		await expect(
			collect(f.client.openHostedPhase(outputCap, output, context)),
		).rejects.toThrow("capability-denied");
		await expect(
			collect(f.client.openHostedPhase(outputCap, output, context)),
		).rejects.toThrow("capability-denied");
		const noUsage = { ...binding("missing-usage"), budgetRevision: 1 };
		const noUsageCap = await f.client.issueHostedPhase(noUsage, base);
		await expect(
			collect(f.client.openHostedPhase(noUsageCap, noUsage, context)),
		).rejects.toThrow("provider-rejected");
		await expect(
			collect(f.client.openHostedPhase(noUsageCap, noUsage, context)),
		).rejects.toThrow("capability-denied");
		expect(f.observed).toEqual([
			"costly",
			"input-overrun",
			"output",
			"missing-usage",
		]);
	} finally {
		await f.close();
	}
});

test("protected local transport preserves native tool calls, exact phase and usage", async () => {
	const f = await fixture();
	try {
		expect(statSync(f.path).mode & 0o007).toBe(0);
		const [a, b] = await Promise.all([
			collect(f.client.open(binding("alpha"), context)),
			collect(f.client.open(binding("beta"), context)),
		]);
		for (const events of [a, b]) {
			expect(events.map((e) => e.type)).toEqual([
				"start",
				"toolcall_end",
				"done",
			]);
			expect(events[2]).toMatchObject({
				reason: "toolUse",
				message: {
					usage: { totalTokens: 8 },
					content: [{ name: "read", arguments: { path: "docs.md" } }],
				},
			});
		}
		expect(f.observed.sort()).toEqual(["alpha", "beta"]);
	} finally {
		await f.close();
	}
});

test("altered scope, duplicate nonces, model override and expiry cannot start another turn", async () => {
	const f = await fixture();
	try {
		const turn = binding();
		const cap = await f.client.issue(turn);
		for (const change of [
			{ taskId: "unrelated" },
			{ agentId: "tester" },
			{ phaseId: "phase-b" },
			{ model: "other" },
			{ attempt: 3 },
		]) {
			await expect(
				collect(f.client.openWith(cap, { ...turn, ...change }, context)),
			).rejects.toThrow("capability-denied");
		}
		await expect(
			collect(f.client.openWith("a".repeat(64), turn, context)),
		).rejects.toThrow("capability-denied");
		await expect(
			f.client.issue({ ...binding(), model: "other" }),
		).rejects.toThrow("capability-denied");
		await expect(
			f.client.issue({ ...binding(), expiresAt: Date.now() - 1 }),
		).rejects.toThrow("capability-denied");
		await collect(f.client.openWith(cap, turn, context));
		await expect(f.client.issue(turn)).rejects.toThrow("capability-denied");
		await expect(
			collect(f.client.openWith(cap, turn, context)),
		).rejects.toThrow("capability-denied");
		expect(f.observed).toEqual(["phase-a"]);
	} finally {
		await f.close();
	}
});

test("bad messages and oversize requests fail before provider work; raw diagnostics are withheld", async () => {
	const f = await fixture();
	try {
		await expect(
			collect(
				f.client.open(binding(), {
					messages: [{ role: "system", content: "x" }],
				} as unknown as Context),
			),
		).rejects.toThrow("invalid-request");
		await expect(
			collect(
				f.client.open(binding(), {
					messages: [
						{ role: "user", content: "x".repeat(600_000), timestamp: 1 },
					],
				}),
			),
		).rejects.toThrow("invalid-request");
		try {
			await collect(f.client.open(binding("failed"), context));
			throw new Error("turn should fail");
		} catch (error) {
			expect(String(error)).toContain("provider-rejected");
			expect(String(error)).not.toContain(f.secret);
		}
		expect(f.observed).toEqual(["failed"]);
	} finally {
		await f.close();
	}
});

test("revocation aborts an active stream and broker restart invalidates previously issued capabilities", async () => {
	const f = await fixture();
	try {
		const turn = binding("slow");
		const stream = f.client.open(turn, context)[Symbol.asyncIterator]();
		await expect(stream.next()).resolves.toMatchObject({
			value: { type: "start" },
		});
		await f.client.revoke(turn);
		await f.cancelled;
		await expect(stream.next()).rejects.toThrow("capability-denied");
		await expect(f.client.issue(turn)).rejects.toThrow("capability-denied");
		const old = binding();
		const cap = await f.client.issue(old);
		await f.restart();
		await expect(collect(f.client.openWith(cap, old, context))).rejects.toThrow(
			"capability-denied",
		);
	} finally {
		await f.close();
	}
});

test("leaving the client stream cancels the upstream provider", async () => {
	const f = await fixture();
	try {
		for await (const event of f.client.open(binding("slow"), context)) {
			expect(event.type).toBe("start");
			break;
		}
		await f.cancelled;
	} finally {
		await f.close();
	}
});

test.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
	"standalone broker uses the factory Pi store, supports restart after credential rotation and keeps request auth off the wire",
	async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-service-"));
		const distinct = process.env.EREGION_TEST_DISTINCT_BROKER_UID === "1";
		const release = distinct ? join(dir, "release") : process.cwd();
		const socketDir = distinct ? join(dir, "control") : dir;
		const loginDir = distinct ? join(dir, "private") : dir;
		const path = join(socketDir, "broker.sock");
		const agentDir = join(loginDir, "broker-agent");
		const config = join(loginDir, "config.json");
		const runtime = distinct ? join(release, "bun") : process.execPath;
		const run = (...argv: string[]) =>
			execFileSync("podman", ["unshare", ...argv], {
				cwd: dir,
				timeout: 10000,
			});
		const brokerIdentity = [
			"setpriv",
			"--reuid=1",
			"--regid=0",
			"--clear-groups",
			"--no-new-privs",
		];
		const pidPath = join(socketDir, "broker.pid");
		const brokerCommand = distinct
			? [
					"podman",
					"unshare",
					...brokerIdentity,
					"sh",
					"-c",
					'umask 027; printf "%s" "$$" >"$1"; shift; exec "$@"',
					"sh",
					pidPath,
					runtime,
				]
			: [runtime];
		if (distinct) {
			chmodSync(dir, 0o755);
			for (const [path, mode] of [
				[release, 0o755],
				[socketDir, 0o750],
				[loginDir, 0o700],
			] as const)
				mkdirSync(path, { mode });
			for (const entry of [
				"node_modules",
				"extensions",
				"scripts",
				"package.json",
			])
				cpSync(join(process.cwd(), entry), join(release, entry), {
					recursive: true,
					verbatimSymlinks: true,
				});
			cpSync(process.execPath, runtime);
			chmodSync(runtime, 0o755);
		}
		const receivedAuth: (string | null)[] = [];
		const fake = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req) {
				await req.json();
				receivedAuth.push(req.headers.get("authorization"));
				const chunk = (delta: object, reason: string | null) =>
					JSON.stringify({
						id: "fixture-1",
						object: "chat.completion.chunk",
						created: 1,
						model: "model",
						choices: [{ index: 0, delta, finish_reason: reason }],
					});
				const usage = JSON.stringify({
					id: "fixture-1",
					model: "model",
					object: "chat.completion.chunk",
					created: 1,
					choices: [],
					usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
				});
				return new Response(
					`data: ${chunk({ role: "assistant", content: '{"ok":true}' }, null)}\n\ndata: ${chunk({}, "stop")}\n\ndata: ${usage}\n\ndata: [DONE]\n\n`,
					{ headers: { "content-type": "text/event-stream" } },
				);
			},
		});
		mkdirSync(agentDir, { mode: 0o700 });
		const write = (filename: string, value: unknown) =>
			writeFileSync(filename, JSON.stringify(value), { mode: 0o600 });
		write(config, {
			version: 1,
			installationId: "installation",
			socketPath: path,
			agentDir,
			allowedModels: ["fixture/model"],
		});
		write(join(agentDir, "models.json"), {
			providers: {
				fixture: {
					api: "openai-completions",
					apiKey: "fixture-unused-default",
					baseUrl: `http://127.0.0.1:${fake.port}/v1`,
					models: [{ id: "model", name: "Fixture model" }],
				},
			},
		});
		try {
			if (distinct) run("chown", "-R", "1:0", loginDir, socketDir);
			for (const value of ["first-fixture-key", "rotated-fixture-key", null]) {
				const login = value ? { fixture: { type: "api_key", key: value } } : {};
				const authPath = join(agentDir, "auth.json");
				if (distinct) {
					run(...brokerIdentity, "rm", "-f", pidPath);
					execFileSync(
						"podman",
						[
							"unshare",
							...brokerIdentity,
							"sh",
							"-c",
							'umask 077; exec tee "$1" >/dev/null',
							"sh",
							authPath,
						],
						{ cwd: dir, input: JSON.stringify(login), timeout: 10000 },
					);
					expect(() => readFileSync(authPath, "utf8")).toThrow(/EACCES/);
				} else write(authPath, login);
				const processFixture = Bun.spawn(
					[
						...brokerCommand,
						join(release, "scripts/factory/eregion-factory-model-broker.ts"),
						"--config",
						config,
					],
					{
						cwd: distinct ? dir : release,
						env: {
							PATH: process.env.PATH,
							HOME: loginDir,
							XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
						},
						stdout: "pipe",
						stderr: "pipe",
					},
				);
				try {
					const client = connectPiBroker(path);
					let inventory:
						| Awaited<ReturnType<typeof client.inventory>>
						| undefined;
					for (
						let i = 0;
						i < 100 && !inventory && processFixture.exitCode === null;
						i++
					) {
						inventory = await client.inventory().catch(() => undefined);
						if (!inventory) await Bun.sleep(20);
					}
					if (!value) {
						expect(
							inventory?.models.find((m) => m.provider === "fixture"),
						).toEqual({
							provider: "fixture",
							id: "model",
							available: false,
							reason: "not-authenticated",
						});
						await expect(
							collect(client.open(binding(), context)),
						).rejects.toThrow("not-authenticated");
						continue;
					}
					expect(
						inventory?.models.find((m) => m.provider === "fixture"),
					).toEqual({ provider: "fixture", id: "model", available: true });
					if (distinct) expect(statSync(path).uid).not.toBe(process.getuid?.());
					const turn = { ...binding(), budgetRevision: 1 };
					const events = distinct
						? await collect(
								client.openHostedPhase(
									await client.issueHostedPhase(turn, {
										maxTurns: 1,
										maxPhaseMs: 30_000,
										maxInputTokens: 1000,
										maxOutputTokens: 100,
										maxConcurrentTurns: 1,
									}),
									turn,
									context,
								),
							)
						: await collect(client.open(binding(), context));
					expect(events.at(-1)).toMatchObject({
						type: "done",
						message: { content: [{ type: "text", text: '{"ok":true}' }] },
					});
					expect(JSON.stringify({ events, inventory })).not.toContain(value);
				} finally {
					const pid =
						distinct && existsSync(pidPath)
							? readFileSync(pidPath, "utf8")
							: "";
					if (/^[1-9]\d{1,8}$/.test(pid) && processFixture.exitCode === null)
						run(...brokerIdentity, "kill", "-TERM", pid);
					else processFixture.kill("SIGTERM");
					await processFixture.exited;
					const stderr = await new Response(processFixture.stderr).text();
					if (value) expect(stderr).not.toContain(value);
					expect(stderr).not.toContain("fixture-unused-default");
				}
			}
			expect(receivedAuth).toEqual([
				"Bearer first-fixture-key",
				"Bearer rotated-fixture-key",
			]);
		} finally {
			fake.stop(true);
			if (distinct) run("chown", "-R", "0:0", loginDir, socketDir);
			rmSync(dir, { recursive: true, force: true });
		}
	},
	60_000,
);
