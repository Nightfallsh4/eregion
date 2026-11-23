import { expect, test } from "bun:test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runFactoryCli } from "../extensions/eregion/factory/cli.js";
import { servePiBroker } from "../extensions/eregion/factory/pi-broker-transport.js";
import type { PiProviderBackend } from "../extensions/eregion/factory/pi-broker-protocol.js";
import { serveDistinctFixtureBroker } from "./fixtures/factory-hosted-worker/distinct-broker.js";
import { WorkerSandbox } from "../extensions/eregion/factory/sandbox.js";
import { FactoryStore } from "../extensions/eregion/factory/store.js";
import type { AssistantMessage } from "@mariozechner/pi-ai";

const enabled = process.env.EREGION_HOSTED_PHASE_PODMAN === "1";
const command = (cwd: string, file: string, ...args: string[]) =>
	execFileSync(file, args, { cwd, encoding: "utf8", timeout: 60_000 }).trim();

test.skipIf(!enabled)(
	"queued hosted edit reaches trusted offline quality and a review packet, then active revocation fences the next job",
	async () => {
		const root = mkdtempSync(join(tmpdir(), "hosted-phase-accept-"));
		const cwd = process.cwd();
		const imageLabel = `org.eregion.disposable-run=${root.split("/").at(-1)}`;
		const state = join(root, "state");
		const distinct = process.env.EREGION_TEST_DISTINCT_BROKER_UID === "1";
		const socketPath = distinct
			? join(root, "control", "broker.sock")
			: join(root, "broker.sock");
		const configDir = join(root, "coordinator-config");
		mkdirSync(configDir, { mode: 0o700 });
		const config = join(configDir, "config.json");
		const secret = "opaque-fake-provider-secret";
		const auth = "fixture-dashboard-secret";
		const brokerAgentDir = join(root, "broker-private-pi");
		const brokerAuth = join(brokerAgentDir, "auth.json");
		mkdirSync(brokerAgentDir, { mode: 0o700 });
		writeFileSync(
			brokerAuth,
			JSON.stringify({ fixture: { type: "api_key", key: secret } }),
			{ mode: 0o600 },
		);
		let hostRequests = 0;
		const host = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch() {
				hostRequests++;
				return new Response("host-only");
			},
		});
		const calls: string[] = [];
		const docsRequest = {
			type: "get_docs_request",
			phase: "build",
			requestId: "fixture-lookup",
			library: "Fixture API",
			topic: "Fixture file format",
			problem: "Need the format before editing",
			why: "The change must keep the format valid",
		};
		const recipe = {
			id: "fixture-check",
			version: 1,
			repoIds: ["app"],
			scenario: "Verify exact tracked fixture edit",
			executable: "/opt/eregion/factory-agent/bin/check-hosted-fixture",
			args: [],
			timeoutMs: 5000,
		};
		let paired: "pbt-interactive" | "dpbr" | undefined;
		const pairedCalls: string[] = [];
		let holdBuilder = false;
		let providerCancelled = false;
		let service: ChildProcess | undefined;
		let serviceExit: Promise<unknown> | undefined;
		const orphanSockets = new Set<string>();
		const log: string[] = [];
		async function serve() {
			const child = spawn(
				process.execPath,
				[
					join(cwd, "extensions/eregion/factory/cli.ts"),
					"serve",
					"--config",
					config,
				],
				{ cwd, stdio: ["ignore", "pipe", "pipe"] },
			);
			service = child;
			serviceExit = once(child, "exit");
			return new Promise<string>((resolve, reject) => {
				const timer = setTimeout(
					() =>
						reject(
							new Error(
								`Fixture coordinator startup timed out: ${log.join(" ")}`,
							),
						),
					10000,
				);
				let buffer = "";
				child.stdout.on("data", (chunk: Buffer) => {
					buffer += chunk.toString();
					const origin = buffer.match(/http:\/\/127\.0\.0\.1:\d+(?=\s)/)?.[0];
					if (origin) {
						clearTimeout(timer);
						resolve(origin);
					}
				});
				child.stderr.on("data", (chunk: Buffer) => log.push(chunk.toString()));
				void serviceExit?.then(() => {
					clearTimeout(timer);
					reject(new Error(`Fixture coordinator exited: ${log.join(" ")}`));
				}, reject);
			});
		}
		let store: FactoryStore | undefined;
		let image: string | undefined;
		let sandbox: WorkerSandbox | undefined;
		const backend: PiProviderBackend = {
			async listFactoryPiModels() {
				return [{ provider: "fixture", id: "model", available: true }];
			},
			async *stream(binding, context, options) {
				expect(JSON.stringify(context)).not.toContain(secret);
				if (paired) {
					const role = binding.agentId;
					pairedCalls.push(role);
					const original = context.messages.find(
						(message) => message.role === "user",
					);
					const prompt = JSON.stringify(original?.content);
					const plans = [
						...prompt.matchAll(/acache\/plans\/[a-z0-9_-]+\.md/gi),
					].map((entry) => entry[0]);
					let text: object;
					let edits: [string, string][] = [];
					let git: { id: string; command: string } | undefined;
					const transcript = JSON.stringify(context.messages);
					if (
						role === "planner-interactive" &&
						!transcript.includes("q1: blue")
					) {
						text = {
							type: "clarification_request",
							phase: "plan",
							questions: [
								{
									id: "q1",
									question: "Choose fixture colour?",
									whyItMatters: "Fixture recording",
									options: ["blue"],
									allowFreeform: false,
								},
							],
						};
					} else if (role === "planner-interactive") {
						expect(binding.attempt).toBe(2);
						if (plans.length < 2)
							throw new Error("Missing reserved plan paths");
						edits = plans
							.slice(0, 2)
							.map((path) => [
								path,
								"Fixture plan with stable scenario fixture.\n",
							]);
						text = {
							phase: "plan",
							summary: "Paired plans",
							builderPlanPath: plans[0],
							testerPlanPath: plans[1],
							artifacts: edits.map(([path]) => ({ path, action: "created" })),
						};
					} else if (role === "designer") {
						const file =
							/\/(?:[a-zA-Z0-9_.-]+\/)*design-preview(?=\s|\\n)/.exec(
								prompt,
							)?.[0];
						if (!file) throw new Error(`Missing design preview path`);
						edits = [
							[
								`${file}/index.html`,
								"<!doctype html><title>Fixture</title><p>Updated fixture</p>",
							],
						];
						text = {
							phase: "design",
							summary: "Fixture preview",
							artifacts: [{ path: `${file}/index.html`, action: "created" }],
						};
					} else if (role === "reviewer") {
						const commitTool = context.messages.find(
							(m) =>
								m.role === "toolResult" && m.toolCallId === "commit-fixture",
						);
						const readTool = context.messages.find(
							(m) => m.role === "toolResult" && m.toolCallId === "read-sha",
						);
						if (!commitTool)
							git = {
								id: "commit-fixture",
								command:
									'git add -- fixture.txt && git commit -m "review: approve change"',
							};
						else if (!readTool) {
							expect(commitTool).toMatchObject({ isError: false });
							git = { id: "read-sha", command: "git rev-parse HEAD" };
						}
						text = {
							phase: "review",
							status: "pass",
							summary: "Reviewed fixture",
							reviewedAcceptanceCriteria: ["Fixture text updated"],
							gitDiffSummary: "fixture.txt updated",
							commitSha: /[a-f0-9]{40}/.exec(
								JSON.stringify(readTool ?? ""),
							)?.[0],
							testRuns: [
								{
									name: "unit",
									command: "pinned fixture quality",
									exitCode: 0,
									status: "pass",
									output: "ok",
								},
							],
						};
					} else if (role === "builder") {
						edits = [["fixture.txt", "Updated through Pi\n"]];
						text = {
							phase: "build",
							summary: "Built paired fixture",
							artifacts: [{ path: "fixture.txt", action: "modified" }],
						};
					} else if (
						role === "tester" &&
						binding.phaseId.startsWith("test-authoring")
					) {
						edits = [["fixture.test.txt", "Fixture test specification\n"]];
						text = {
							phase: "test",
							testStage: "authoring",
							summary: "Authored test case",
							testStrategy: "Check fixture text",
							artifacts: [{ path: "fixture.test.txt", action: "created" }],
						};
					} else if (role === "tester") {
						text = {
							phase: "test",
							testStage: "verification",
							summary: "Verified fixture",
							status: "pass",
							testRuns: [
								{
									name: "fixture",
									command: "true",
									exitCode: 0,
									status: "pass",
									output: "ok",
								},
							],
							testerPlanClearance: [
								{
									id: "fixture",
									evidence: "command passed",
									status: "passed",
								},
							],
						};
					} else
						text = transcript.includes("Choose fixture colour?")
							? { kind: "answer", answers: { q1: "blue" } }
							: { kind: "dispatch", workflow: paired };
					const isTool =
						Boolean(git) ||
						(edits.length > 0 &&
							!context.messages.some((m) => m.role === "toolResult"));
					const reason = isTool ? "toolUse" : "stop";
					yield {
						type: "done",
						reason,
						message: {
							role: "assistant",
							api: "fixture",
							provider: binding.provider,
							model: binding.model,
							timestamp: Date.now(),
							stopReason: reason,
							usage: {
								input: 40,
								output: 10,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 50,
								cost: {
									input: 0,
									output: 0,
									cacheRead: 0,
									cacheWrite: 0,
									total: 0,
								},
							},
							content: git
								? [
										{
											type: "toolCall",
											id: git.id,
											name: "bash",
											arguments: { command: git.command },
										},
									]
								: isTool
									? edits.map(([path, content], index) => ({
											type: "toolCall",
											id: `write-${index}`,
											name: "write",
											arguments: { path, content },
										}))
									: [{ type: "text", text: JSON.stringify(text) }],
						},
					};
					return;
				}
				calls.push(binding.agentId);
				if (
					!distinct &&
					JSON.parse(readFileSync(brokerAuth, "utf8")).fixture.key !== secret
				)
					throw new Error("Missing fake login");
				const worker = binding.agentId === "builder";
				if (worker && holdBuilder) {
					await new Promise<void>((resolve) => {
						const stop = () => {
							providerCancelled = true;
							resolve();
						};
						if (options?.signal?.aborted) stop();
						else
							options?.signal?.addEventListener("abort", stop, {
								once: true,
							});
					});
					return;
				}
				const builderTurn = calls.filter((role) => role === "builder").length;
				const first = worker && builderTurn === 2;
				const writingDocs =
					binding.agentId === "get-docs" &&
					!context.messages.some((entry) => entry.role === "toolResult");
				if (worker) await Bun.sleep(350);
				const answer =
					binding.agentId === "get-docs"
						? {
								phase: "get-docs",
								status: "pass",
								requestId: "fixture-lookup",
								requesterPhase: "build",
								library: "Fixture API",
								topic: "Fixture file format",
								summary: "Fixture format located",
								artifacts: [
									{ path: "docs/fixture-api/format.md", action: "created" },
								],
							}
						: worker && builderTurn === 1
							? docsRequest
							: worker
								? {
										phase: "build",
										summary: "Fixture edited",
										artifacts: [{ path: "fixture.txt", action: "modified" }],
									}
								: holdBuilder
									? { kind: "dispatch", workflow: "b" }
									: {
											kind: "repo_plan",
											recipeId: recipe.id,
											plan: {
												jobs: [
													{
														repoId: "app",
														request: "Update fixture.txt",
														dependsOn: [],
														workflow: "b",
													},
												],
												acceptance: {
													scenario: recipe.scenario,
													repoIds: recipe.repoIds,
												},
											},
										};
				const message: AssistantMessage = {
					role: "assistant",
					api: "fixture",
					provider: binding.provider,
					model: binding.model,
					timestamp: Date.now(),
					stopReason: first || writingDocs ? "toolUse" : "stop",
					usage: {
						input: 30,
						output: 10,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 40,
						cost: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							total: 0,
						},
					},
					content: first
						? [
								{
									type: "toolCall",
									id: "write-one",
									name: "write",
									arguments: {
										path: "fixture.txt",
										content: "Updated through Pi\n",
									},
								},
								{
									type: "toolCall",
									id: "check-isolation",
									name: "bash",
									arguments: {
										command: `test ! -e '${brokerAgentDir}' && test ! -e /factory-launch && test "$(ls /sys/class/net)" = lo && node -e 'fetch("http://127.0.0.1:${host.port}", {signal: AbortSignal.timeout(1000)}).then(() => process.exit(1), () => console.log("host-unreachable"))'`,
									},
								},
							]
						: writingDocs
							? [
									{
										type: "toolCall",
										id: "docs-allowed",
										name: "write",
										arguments: {
											path: "docs/fixture-api/format.md",
											content: "Format: plain text.\n",
										},
									},
									{
										type: "toolCall",
										id: "docs-denied",
										name: "write",
										arguments: {
											path: "fixture.txt",
											content: "Out of bounds\n",
										},
									},
								]
							: [{ type: "text", text: JSON.stringify(answer) }],
				};
				if (worker && builderTurn === 3) {
					expect(context.messages).toContainEqual(
						expect.objectContaining({
							role: "toolResult",
							toolCallId: "write-one",
							isError: false,
						}),
					);
					expect(context.messages).toContainEqual(
						expect.objectContaining({
							role: "toolResult",
							toolCallId: "check-isolation",
							isError: false,
							content: expect.arrayContaining([
								expect.objectContaining({
									type: "text",
									text: expect.stringContaining("host-unreachable"),
								}),
							]),
						}),
					);
				}
				if (binding.agentId === "get-docs") {
					expect(binding.phaseId).toBe("build-1-docs-1");
					expect(JSON.stringify(context.messages)).toContain(
						"Fixture file format",
					);
					if (!writingDocs) {
						expect(context.messages).toContainEqual(
							expect.objectContaining({
								role: "toolResult",
								toolCallId: "docs-allowed",
								isError: false,
							}),
						);
						expect(context.messages).toContainEqual(
							expect.objectContaining({
								role: "toolResult",
								toolCallId: "docs-denied",
								isError: true,
							}),
						);
					}
				}
				if (first) {
					expect(binding.phaseId).toBe("build-1-after-docs-1");
					expect(JSON.stringify(context.messages)).toContain(
						"Fixture format located",
					);
				}
				yield {
					type: "done",
					reason: message.stopReason as "toolUse" | "stop",
					message,
				};
			},
		};
		const broker = distinct
			? await serveDistinctFixtureBroker({
					root,
					socketPath,
					authPath: brokerAuth,
					credential: secret,
					backend,
				})
			: await servePiBroker({
					socketPath,
					installationId: "fixture",
					allowedModels: ["fixture/model"],
					backend,
				});
		try {
			if (distinct)
				expect(() => readFileSync(brokerAuth, "utf8")).toThrow(/EACCES/);
			const base =
				process.env.EREGION_TEST_NODE_IMAGE ??
				"docker.io/library/node:22-bookworm";
			const baseId = command(
				cwd,
				"podman",
				"image",
				"inspect",
				base,
				"--format",
				"{{.Id}}",
			);
			const build = join(root, "image");
			mkdirSync(build, { mode: 0o700 });
			for (const name of [
				"extensions",
				"agents",
				"node_modules",
				"package.json",
			])
				cpSync(join(cwd, name), join(build, name), {
					recursive: true,
					verbatimSymlinks: true,
				});
			for (const name of [
				"Containerfile",
				"check-hosted-fixture",
				"local-model.mjs",
				"models.json",
			])
				cpSync(
					join(cwd, "tests/fixtures/factory-hosted-worker", name),
					join(build, name),
				);
			command(
				build,
				"podman",
				"build",
				"--pull=never",
				"--network=none",
				"--label",
				imageLabel,
				"--build-arg",
				`NODE_IMAGE=${baseId}`,
				"--iidfile",
				join(root, "image-id"),
				".",
			);
			image = readFileSync(join(root, "image-id"), "utf8").trim();
			console.log(`Disposable hosted fixture image ${image} (base ${baseId})`);
			const clonePath = join(root, "clone");
			const workspaceRoot = join(root, "workspaces");
			for (const dir of [clonePath, workspaceRoot, state])
				mkdirSync(dir, { mode: 0o700 });
			command(clonePath, "git", "init", "-b", "main", "--template=");
			writeFileSync(join(clonePath, "fixture.txt"), "Before\n");
			command(clonePath, "git", "add", "fixture.txt");
			command(
				clonePath,
				"git",
				"-c",
				"user.name=Fixture",
				"-c",
				"user.email=fixture@local",
				"-c",
				"core.hooksPath=/dev/null",
				"commit",
				"-m",
				"Fixture",
			);
			const repo = {
				projectId: "fixture",
				repoId: "app",
				clonePath,
				workspaceRoot,
				baseRef: "refs/heads/main",
				worktrunkPolicy: "hooks-disabled" as const,
				qualityProfile: {
					required: ["unit"],
					commands: {
						unit: "test ! -e /factory-bridge && test ! -e /factory-launch && grep -Fx 'Updated through Pi' fixture.txt",
					},
					timeoutMs: 5000,
				},
			};
			const isolation = { runner: "/usr/bin/podman", image };
			sandbox = new WorkerSandbox(isolation, repo, state);
			writeFileSync(
				config,
				JSON.stringify({
					stateDir: state,
					operatorId: "owner",
					repo,
					sandbox: isolation,
					dashboard: { port: 0, secret: auth },
					piBroker: { socketPath, installationId: "fixture" },
					projects: [
						{
							id: "fixture",
							version: 1,
							productContext: "Disposable fixture",
							goals: ["Verify hosted coding"],
							repos: [{ id: "app" }],
							workflows: ["b", "pbt-interactive", "dpbr"],
							actions: ["create-branch"],
							integrationRecipes: [recipe],
						},
					],
					intent: { version: 1, standingPreferences: [], priorities: {} },
				}),
				{ mode: 0o600 },
			);
			const origin = await serve();
			const login = await fetch(`${origin}/session`, {
				method: "POST",
				headers: { origin },
				redirect: "manual",
				body: JSON.stringify({ secret: auth }),
			});
			const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
			const select = (agentId: string) =>
				fetch(`${origin}/api/agents/changes`, {
					method: "POST",
					headers: { cookie, origin, "content-type": "application/json" },
					body: JSON.stringify({
						action: "hosted-worker.select",
						scope: "fixture",
						agentId,
						expectedRevision: 1,
						nonce: `fixture-select-${agentId}`,
						profile: {
							transport: "pi-broker",
							model: "fixture/model",
							budgetRevision: 1,
							budget: {
								maxTurns: agentId === "reviewer" ? 3 : 2,
								maxPhaseMs: 60_000,
								maxInputTokens: 50000,
								maxOutputTokens: 512,
								maxConcurrentTurns: 1,
							},
						},
					}),
				});
			for (const role of ["builder", "get-docs"])
				expect(await (await select(role)).json()).toMatchObject({
					status: "applied",
					revision: 2,
				});
			const manager = await fetch(`${origin}/api/agents/changes`, {
				method: "POST",
				headers: { cookie, origin, "content-type": "application/json" },
				body: JSON.stringify({
					action: "model.select",
					scope: "fixture",
					agentId: "project-manager",
					expectedRevision: 1,
					nonce: "fixture-manager",
					provider: "fixture",
					model: "model",
				}),
			});
			expect(await manager.json()).toMatchObject({ status: "applied" });
			const submit = (title: string, request: string, workflow = "b") =>
				runFactoryCli(
					[
						"submit",
						"--config",
						config,
						"--project",
						"fixture",
						"--workflow",
						workflow,
						"--title",
						title,
						"--request",
						request,
					],
					() => {},
				);
			await submit("Edit fixture", "Update fixture.txt");
			store = FactoryStore.readOnly(state);
			let job = store?.jobs()[0];
			for (
				let i = 0;
				i < 300 && !job?.closed && job?.state !== "blocked";
				i++
			) {
				await Bun.sleep(100);
				job = store?.jobs()[0];
			}
			if (!job?.workspace || job.state !== "completed")
				throw new Error(
					`Fixture workflow did not complete: ${JSON.stringify({ state: job?.state, calls, log, phases: job && store?.hostedPhases(job.key.jobId).map(({ phaseId, state }) => [phaseId, state]) })}`,
				);
			expect(
				readFileSync(join(job.workspace.path, "fixture.txt"), "utf8"),
			).toBe("Updated through Pi\n");
			expect(
				readFileSync(
					join(job.workspace.path, "docs/fixture-api/format.md"),
					"utf8",
				),
			).toBe("Format: plain text.\n");
			expect(command(job.workspace.path, "git", "diff", "--name-only")).toBe(
				"fixture.txt",
			);
			const taskId = job.key.taskId;
			const packetFor = () => store?.latestReviewPacket(taskId);
			for (let i = 0; i < 200 && !packetFor(); i++) await Bun.sleep(100);
			const packet = packetFor();
			expect(packet?.evidence.result).toBe("passed");
			expect(store?.getTask(taskId)?.state).toBe("review-ready");
			expect(packet?.candidateSet).toHaveLength(1);
			expect(packet?.candidateSet[0]?.headSha).not.toBe(
				packet?.candidateSet[0]?.baseSha,
			);
			const phases = store?.hostedPhases(job.key.jobId) ?? [];
			expect(
				phases.map(({ phaseId, role, state }) => [phaseId, role, state]),
			).toEqual([
				["build-1", "builder", "finished"],
				["build-1-docs-1", "get-docs", "finished"],
				["build-1-after-docs-1", "builder", "finished"],
				["quality-0-0", "quality", "finished"],
			]);
			const bridgeSources = new Set<string>();
			for (const phase of phases) {
				const inspected = command(
					root,
					"podman",
					"container",
					"inspect",
					sandbox.phaseIdentity(phase),
				);
				const [entry] = JSON.parse(inspected);
				expect(entry.HostConfig.NetworkMode).toBe("none");
				expect(
					entry.Mounts.map(
						(mount: { Destination: string }) => mount.Destination,
					),
				).not.toContain("/factory-launch");
				expect(
					entry.Mounts.some(
						(mount: { Destination: string }) =>
							mount.Destination === "/factory-bridge",
					),
				).toBe(phase.role !== "quality");
				const bridge = entry.Mounts.find(
					(mount: { Destination: string }) =>
						mount.Destination === "/factory-bridge",
				);
				if (bridge) {
					expect(bridgeSources.has(bridge.Source)).toBe(false);
					bridgeSources.add(bridge.Source);
				}
				expect(inspected).not.toContain(socketPath);
				expect(inspected).not.toContain(brokerAgentDir);
				expect(inspected).not.toContain(secret);
			}
			expect(
				calls.filter((role) => role === "builder" || role === "get-docs"),
			).toEqual(["builder", "get-docs", "get-docs", "builder", "builder"]);
			const diagnostics: string[] = [];
			await runFactoryCli(["doctor", "--config", config], (line) =>
				diagnostics.push(line),
			);
			expect(JSON.parse(diagnostics.join("\n"))).toMatchObject({
				hostedWorkers: "ready",
			});
			expect(diagnostics.join("\n")).not.toContain(socketPath);
			expect(diagnostics.join("\n")).not.toContain(secret);
			for (const role of [
				"planner-interactive",
				"tester",
				"designer",
				"reviewer",
			])
				expect(await (await select(role)).json()).toMatchObject({
					status: "applied",
				});
			paired = "pbt-interactive";
			await submit(
				"Paired fixture",
				"Verify independent plan and tests",
				paired,
			);
			const findPaired = () =>
				store?.jobs().find(({ title }) => title === "Paired fixture");
			for (
				let i = 0;
				i < 600 && !findPaired()?.closed && findPaired()?.state !== "blocked";
				i++
			)
				await Bun.sleep(100);
			const pair = findPaired();
			if (!pair || pair.state !== "completed")
				throw new Error(
					`Paired fixture did not complete: ${JSON.stringify({ state: pair?.state, pairedCalls, phases: pair && store?.hostedPhases(pair.key.jobId), log })}`,
				);
			expect(
				store?.hostedPhases(pair.key.jobId).map((phase) => phase.role),
			).toEqual([
				"planner-interactive",
				"planner-interactive",
				"builder",
				"tester",
				"quality",
				"quality",
				"tester",
				"quality",
			]);
			expect(
				readFileSync(
					join(pair.workspace?.path ?? "", "fixture.test.txt"),
					"utf8",
				),
			).toBe("Fixture test specification\n");
			expect(pair.version).toBe(2);
			paired = "dpbr";
			await submit("Design fixture", "Review the design fixture", paired);
			const findDesign = () =>
				store?.jobs().find(({ title }) => title === "Design fixture");
			for (
				let i = 0;
				i < 400 && !findDesign()?.requestId && !findDesign()?.closed;
				i++
			)
				await Bun.sleep(100);
			const design = findDesign();
			const decision =
				design?.requestId && store?.getDecision(design.requestId);
			if (
				!decision ||
				decision.kind !== "permission" ||
				design?.state !== "waiting"
			)
				throw new Error(
					`No exact design preview: ${JSON.stringify({ state: design?.state, pairedCalls, phases: design && store?.hostedPhases(design.key.jobId), log })}`,
				);
			expect(
				store?.hostedPhases(design.key.jobId).map((phase) => phase.role),
			).toEqual(["designer"]);
			const approve = await fetch(
				`${origin}/api/requests/${decision.requestId}/resolve`,
				{
					method: "POST",
					headers: { cookie, origin, "content-type": "application/json" },
					body: JSON.stringify({
						version: decision.version,
						decision: { action: "approve" },
					}),
				},
			);
			expect(approve.status).toBe(200);
			for (
				let i = 0;
				i < 600 && !findDesign()?.closed && findDesign()?.state !== "blocked";
				i++
			)
				await Bun.sleep(100);
			const reviewed = findDesign();
			if (!reviewed || reviewed.state !== "completed")
				throw new Error(
					`Design review not completed: ${JSON.stringify({ state: reviewed?.state, pairedCalls, phases: reviewed && store?.hostedPhases(reviewed.key.jobId), log })}`,
				);
			const reviewPhases = store?.hostedPhases(reviewed.key.jobId) ?? [];
			expect(reviewPhases.map((phase) => phase.role)).toEqual([
				"designer",
				"planner-simple",
				"builder",
				"reviewer",
				"quality",
			]);
			const planner = reviewPhases.find(
				(phase) => phase.role === "planner-simple",
			);
			if (!planner) throw new Error("Missing offline planner");
			expect(planner.budgetRevision).toBe(0);
			const offline = command(
				root,
				"podman",
				"container",
				"inspect",
				sandbox.phaseIdentity(planner),
			);
			expect(offline).not.toContain("/factory-bridge");
			expect(offline).not.toContain("/factory-launch");
			expect(reviewed.reviewCommitSha).toMatch(/^[a-f0-9]{40}$/);
			paired = undefined;
			holdBuilder = true;
			await submit("Revoke fixture", "Wait for operator revocation");
			const revokedJob = () =>
				store?.jobs().find(({ title }) => title === "Revoke fixture");
			for (
				let i = 0;
				i < 200 && calls.filter((role) => role === "builder").length < 4;
				i++
			)
				await Bun.sleep(100);
			expect(calls.filter((role) => role === "builder")).toHaveLength(4);
			const revoke = await fetch(`${origin}/api/agents/changes`, {
				method: "POST",
				headers: { cookie, origin, "content-type": "application/json" },
				body: JSON.stringify({
					action: "hosted-worker.revoke",
					scope: "fixture",
					agentId: "builder",
					expectedRevision: 2,
					nonce: "fixture-revoke",
				}),
			});
			expect(await revoke.json()).toMatchObject({
				status: "fencing",
				revision: 3,
				jobIds: [revokedJob()?.key.jobId],
			});
			for (let i = 0; i < 200 && !revokedJob()?.closed; i++)
				await Bun.sleep(100);
			const cancelled = revokedJob();
			expect(cancelled?.state).toBe("cancelled");
			expect(providerCancelled).toBe(true);
			expect(
				cancelled &&
					store?.hostedPhases(cancelled.key.jobId).map(({ state }) => state),
			).toEqual(["finished"]);
			expect(calls.filter((role) => role === "builder")).toHaveLength(4);
			const reenroll = await fetch(`${origin}/api/agents/changes`, {
				method: "POST",
				headers: { cookie, origin, "content-type": "application/json" },
				body: JSON.stringify({
					action: "hosted-worker.select",
					scope: "fixture",
					agentId: "builder",
					expectedRevision: 3,
					nonce: "fixture-reenroll",
					profile: {
						transport: "pi-broker",
						model: "fixture/model",
						budgetRevision: 2,
						budget: {
							maxTurns: 2,
							maxPhaseMs: 60_000,
							maxInputTokens: 50000,
							maxOutputTokens: 512,
							maxConcurrentTurns: 1,
						},
					},
				}),
			});
			expect(await reenroll.json()).toMatchObject({
				status: "applied",
				revision: 4,
			});
			providerCancelled = false;
			await submit(
				"Restart fixture",
				"Interrupt the coordinator during this turn",
			);
			const findInterrupted = () =>
				store?.jobs().find(({ title }) => title === "Restart fixture");
			for (
				let i = 0;
				i < 200 && calls.filter((role) => role === "builder").length < 5;
				i++
			)
				await Bun.sleep(100);
			const interrupted = findInterrupted();
			expect(calls.filter((role) => role === "builder")).toHaveLength(5);
			if (!interrupted?.workspace || !interrupted.workerId)
				throw new Error("Missing interrupted fixture workspace");
			const active = store?.unsettledHostedPhases(interrupted.key.jobId)[0];
			if (!active?.containerId)
				throw new Error("Missing interrupted fixture phase");
			for (const id of [interrupted.workerId, sandbox.phaseIdentity(active)]) {
				const mounts = JSON.parse(
					command(root, "podman", "container", "inspect", id),
				)[0].Mounts as { Source: string; Destination: string }[];
				for (const mount of mounts)
					if (
						mount.Destination === "/factory-bridge" ||
						mount.Destination === "/factory-launch"
					)
						orphanSockets.add(mount.Source);
			}
			service?.kill("SIGKILL");
			await serviceExit;
			await serve();
			for (let i = 0; i < 200 && findInterrupted()?.state === "running"; i++)
				await Bun.sleep(100);
			expect(["blocked", "failed"]).toContain(
				findInterrupted()?.state ?? "missing",
			);
			expect(findInterrupted()?.workspace).toEqual(interrupted.workspace);
			expect(findInterrupted()?.version).toBe(interrupted.version);
			expect(providerCancelled).toBe(true);
			expect(store?.hostedPhases(interrupted.key.jobId)).toEqual([
				expect.objectContaining({ id: active.id, state: "finished" }),
			]);
			expect(calls.filter((role) => role === "builder")).toHaveLength(5);
		} finally {
			service?.kill("SIGTERM");
			await serviceExit?.catch(() => {});
			if (sandbox && store)
				for (const job of store.jobs()) {
					for (const identity of [
						job.workerId,
						...store
							.hostedPhases(job.key.jobId)
							.map((phase) => sandbox?.phaseIdentity(phase)),
					]) {
						if (!identity) continue;
						try {
							command(root, "podman", "rm", "--force", identity);
						} catch {
							/* Fixture container may not exist. */
						}
					}
				}
			store?.close();
			try {
				if (image) {
					const containers = command(
						root,
						"podman",
						"ps",
						"-aq",
						"--filter",
						`label=${imageLabel}`,
					)
						.split(/\s+/)
						.filter(Boolean);
					if (containers.length)
						command(root, "podman", "rm", "--force", ...containers);
					command(root, "podman", "rmi", image);
				}
			} finally {
				await broker.stop();
			}
			host.stop(true);
			for (const dir of orphanSockets)
				if (/^\/tmp\/eregion-(?:launch|phase)-[A-Za-z0-9]+$/.test(dir))
					rmSync(dir, { recursive: true, force: true });
			rmSync(root, { recursive: true, force: true });
			expect(hostRequests).toBe(0);
		}
	},
	330_000,
);
