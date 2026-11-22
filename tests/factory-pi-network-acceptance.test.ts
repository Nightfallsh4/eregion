import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@mariozechner/pi-ai";
import { runFactoryCli } from "../extensions/eregion/factory/cli.js";
import type { WorkerInvocation } from "../extensions/eregion/factory/contracts.js";
import type { PiTurnBinding } from "../extensions/eregion/factory/pi-broker-protocol.js";
import { servePiBroker } from "../extensions/eregion/factory/pi-broker-transport.js";

// Coordinator integration, not the isolated-worker release gate. Fake model and runner;
// the coordinator, SQLite, Unix transport and authenticated local dashboard are real.
test("stock coordinator pins selected management model to the task without brokering the legacy worker", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-coordinator-"));
	const path = join(root, "config.json");
	const socketPath = join(root, "broker.sock");
	const clonePath = join(root, "clone");
	const workspaceRoot = join(root, "workspaces");
	const secret = "dashboard-credential-fixture";
	const bindings: PiTurnBinding[] = [];
	const invocations: WorkerInvocation[] = [];
	const controller = new AbortController();
	let service: Promise<void> | undefined;
	const listener = await servePiBroker({
		socketPath,
		installationId: "coordinator-fixture",
		allowedModels: ["fixture/manager"],
		backend: {
			async listFactoryPiModels() {
				return [{ provider: "fixture", id: "manager", available: true }];
			},
			async *stream(binding, context) {
				bindings.push(binding);
				expect(JSON.stringify(context)).not.toContain(secret);
				const message: AssistantMessage = {
					role: "assistant",
					provider: binding.provider,
					model: binding.model,
					api: "fixture",
					timestamp: 1,
					stopReason: "stop",
					content: [
						{ type: "text", text: '{"kind":"dispatch","workflow":"pbt"}' },
					],
					usage: {
						input: 1,
						output: 2,
						totalTokens: 3,
						cacheRead: 0,
						cacheWrite: 0,
						cost: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							total: 0,
						},
					},
				};
				yield { type: "done", reason: "stop", message };
			},
		},
	});
	try {
		mkdirSync(clonePath, { mode: 0o700 });
		mkdirSync(workspaceRoot, { mode: 0o700 });
		writeFileSync(
			path,
			JSON.stringify({
				stateDir: join(root, "state"),
				operatorId: "owner",
				piBroker: { installationId: "coordinator-fixture", socketPath },
				dashboard: { port: 0, secret },
				model: "offline/local",
				sandbox: {
					runner: "/usr/bin/podman",
					image: `sha256:${"a".repeat(64)}`,
				},
				repo: {
					projectId: "fixture",
					repoId: "app",
					clonePath,
					workspaceRoot,
					baseRef: "refs/heads/main",
					qualityProfile: {
						required: ["unit"],
						commands: { unit: "true" },
						timeoutMs: 1000,
					},
					worktrunkPolicy: "hooks-disabled",
				},
				projects: [
					{
						id: "fixture",
						version: 1,
						productContext: "Disposable fixture",
						goals: ["test"],
						repos: [{ id: "app" }],
						workflows: ["pbt"],
						actions: ["create-branch"],
					},
				],
				intent: { version: 1, standingPreferences: [], priorities: {} },
			}),
			{ mode: 0o600 },
		);
		let ready!: (origin: string) => void;
		const started = new Promise<string>((resolve) => {
			ready = resolve;
		});
		service = runFactoryCli(
			["serve", "--config", path],
			(line) => {
				const origin = line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
				if (origin) ready(origin);
			},
			{
				signal: controller.signal,
				worktrees: {
					validate: async () => "unused",
					resolveBase: async () => "a".repeat(40),
					ensureWorktree: async (key, repo, baseSha) => ({
						path: join(repo.workspaceRoot, key.jobId),
						branch: `factory/${key.jobId}`,
						baseSha,
					}),
				},
				createSandbox: () => ({
					identity: (lease) => lease.key.jobId,
					verify: async () => {},
					liveness: async () => "live",
					exitCode: async () => undefined,
					cancel: async () => {},
					launch: async (_workspace, invocation) => {
						invocations.push(invocation);
						return {
							identity: invocation.key.jobId,
							wait: async () => 0,
							cancel: async () => {},
						};
					},
				}),
			},
		);
		const origin = await Promise.race([
			started,
			service.then(() => {
				throw new Error("Disposable coordinator did not start");
			}),
		]);
		const signIn = await fetch(`${origin}/session`, {
			method: "POST",
			headers: { origin },
			redirect: "manual",
			body: JSON.stringify({ secret }),
		});
		const cookie = signIn.headers.get("set-cookie")?.split(";")[0] ?? "";
		const request = {
			action: "model.select",
			nonce: "select-manager",
			agentId: "project-manager",
			scope: "fixture",
			expectedRevision: 1,
			provider: "fixture",
			model: "manager",
		};
		expect(
			(
				await fetch(`${origin}/api/agents/changes`, {
					method: "POST",
					headers: { cookie, origin, "content-type": "application/json" },
					body: JSON.stringify(request),
				})
			).status,
		).toBe(200);
		await runFactoryCli(
			[
				"submit",
				"--config",
				path,
				"--project",
				"fixture",
				"--title",
				"Disposable",
				"--request",
				"Use fixture",
			],
			() => {},
		);
		for (let n = 0; n < 50 && !invocations.length; n++) await Bun.sleep(40);
		expect(invocations[0]?.options).toMatchObject({
			model: "offline/local",
			workflow: "pbt-interactive",
		});
		expect(invocations[0]?.key.taskId).toBeString();
		expect(bindings).toEqual([
			expect.objectContaining({
				installationId: "coordinator-fixture",
				taskId: invocations[0]?.key.taskId,
				agentId: "project-manager",
				phaseId: "task-triage",
				provider: "fixture",
				model: "manager",
				policyRevision: 1,
			}),
		]);
		expect(JSON.stringify(invocations)).not.toContain(socketPath);
		expect(JSON.stringify(invocations)).not.toContain(secret);
	} finally {
		controller.abort();
		await service?.catch(() => {});
		await listener.stop();
		rmSync(root, { recursive: true, force: true });
	}
}, 10_000);
