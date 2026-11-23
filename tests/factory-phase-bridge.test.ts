import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import {
	connectPiBroker,
	servePiBroker,
} from "../extensions/eregion/factory/pi-broker-transport.js";
import {
	connectPhaseModelBridge,
	startPhaseModelBridge,
} from "../extensions/eregion/factory/phase-model-bridge.js";
import type {
	PiProviderBackend,
	PiTurnBinding,
} from "../extensions/eregion/factory/pi-broker-protocol.js";

const collect = async <T>(events: AsyncIterable<T>) => {
	const result: T[] = [];
	for await (const event of events) result.push(event);
	return result;
};

test("phase bridge relays native events while withholding broker administration and capabilities", async () => {
	const root = mkdtempSync(join(tmpdir(), "phase-bridge-"));
	let calls = 0;
	const backend: PiProviderBackend = {
		async listFactoryPiModels() {
			return [{ provider: "fixture", id: "model", available: true }];
		},
		async *stream(binding) {
			calls++;
			const message = {
				role: "assistant" as const,
				api: "fixture",
				provider: binding.provider,
				model: binding.model,
				timestamp: 1,
				usage: {
					input: 2,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 3,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				content: [
					{ type: "text" as const, text: "done", textSignature: "signed" },
				],
				stopReason: "stop" as const,
			};
			yield { type: "done", reason: "stop", message };
		},
	};
	const binding: PiTurnBinding = {
		installationId: "install",
		taskId: "task",
		jobId: "job",
		attempt: 1,
		agentId: "builder",
		phaseId: "phase",
		provider: "fixture",
		model: "model",
		policyRevision: 1,
		profileRevision: 1,
		budgetRevision: 1,
		expiresAt: Date.now() + 20_000,
		nonce: randomUUID(),
	};
	const limits = {
		maxTurns: 1,
		maxPhaseMs: 30_000,
		maxInputTokens: 1000,
		maxOutputTokens: 100,
		maxConcurrentTurns: 1,
	};
	const broker = await servePiBroker({
		socketPath: join(root, "broker.sock"),
		installationId: "install",
		allowedModels: ["fixture/model"],
		backend,
	});
	const client = connectPiBroker(join(root, "broker.sock"));
	let bridge: Awaited<ReturnType<typeof startPhaseModelBridge>> | undefined;
	try {
		const capability = await client.issueHostedPhase(binding, limits);
		expect(() => JSON.stringify(capability)).toThrow();
		bridge = await startPhaseModelBridge({
			socketPath: join(root, "phase.sock"),
			binding,
			capability,
			limits,
			broker: client,
		});
		for (const path of ["/inventory", "/issue", "/revoke", "/issue-hosted"]) {
			const status = await new Promise<number | undefined>(
				(resolve, reject) => {
					const req = request(
						{ socketPath: join(root, "phase.sock"), path, method: "POST" },
						(res) => {
							res.resume();
							resolve(res.statusCode);
						},
					);
					req.on("error", reject);
					req.end("{}");
				},
			);
			expect(status).not.toBe(200);
		}
		expect(calls).toBe(0);
		const events = await collect(
			connectPhaseModelBridge(join(root, "phase.sock")).open({
				messages: [{ role: "user", content: "hi", timestamp: 1 }],
			}),
		);
		expect(events).toMatchObject([
			{
				type: "done",
				message: {
					content: [{ text: "done", textSignature: "signed" }],
					usage: { totalTokens: 3 },
				},
			},
		]);
		expect(calls).toBe(1);
		await bridge.stop("revoked");
		expect(bridge.audit().stopped).toBe(true);
		await expect(
			collect(
				connectPhaseModelBridge(join(root, "phase.sock")).open({
					messages: [{ role: "user", content: "hi", timestamp: 1 }],
				}),
			),
		).rejects.toThrow();
	} finally {
		await bridge?.stop("finished");
		await broker.stop();
		rmSync(root, { recursive: true, force: true });
	}
});
