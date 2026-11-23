import { randomUUID } from "node:crypto";
import { mkdtempSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentResult } from "../one-for-all/types.js";
import type { HostedPhaseLease, WorktreeLease } from "./contracts.js";
import { readBoundedJson, record } from "./files.js";
import {
	HostedPhaseNotStarted,
	type HostedPhaseRequest,
} from "./phase-launcher.js";
import {
	startPhaseModelBridge,
	type PhaseModelBridge,
} from "./phase-model-bridge.js";
import {
	parsePiModel,
	PiBrokerError,
	type PiBlocker,
	type PiTurnBinding,
} from "./pi-broker-protocol.js";
import type { PiBrokerClient } from "./pi-broker-transport.js";
import {
	BoundaryRejectedError,
	type WorkerProcess,
	type WorkerSandbox,
} from "./sandbox.js";

function phaseResult(value: unknown, code: number): AgentResult {
	const result = record(value);
	const usage = record(result.usage);
	if (
		result.exitCode !== code ||
		typeof result.output !== "string" ||
		Buffer.byteLength(result.output) > 512 * 1024 ||
		result.stderr !== "" ||
		!["input", "output", "cacheRead", "cacheWrite", "cost", "turns"].every(
			(key) =>
				typeof usage[key] === "number" &&
				Number.isFinite(usage[key]) &&
				Number(usage[key]) >= 0,
		)
	)
		throw new Error("Invalid hosted phase result");
	return {
		exitCode: code,
		output: result.output,
		stderr: "",
		usage: {
			input: Number(usage.input),
			output: Number(usage.output),
			cacheRead: Number(usage.cacheRead),
			cacheWrite: Number(usage.cacheWrite),
			cost: Number(usage.cost),
			turns: Number(usage.turns),
		},
	};
}

/** Only the coordinator constructs a phase binding or sees the broker capability. */
export async function launchBrokeredPhase(options: {
	lease: HostedPhaseLease;
	request: HostedPhaseRequest;
	docsDirectory?: string;
	reviewAttempt?: number;
	workspace: WorktreeLease;
	broker: PiBrokerClient;
	installationId: string;
	sandbox: WorkerSandbox;
	signal: AbortSignal;
	blocked?: (reason: PiBlocker) => void;
	bindContainer(id: string): void;
}) {
	const { lease, request, workspace, broker, installationId, sandbox, signal } =
		options;
	const hosted = request.profile.hosted;
	signal.throwIfAborted();
	if (!hosted) {
		let child: WorkerProcess;
		try {
			child = await sandbox.launchHostedPhase(
				lease,
				request,
				undefined,
				workspace,
				(id) => {
					signal.throwIfAborted();
					options.bindContainer(id);
				},
				options.docsDirectory,
				options.reviewAttempt,
			);
		} catch (error) {
			if (error instanceof BoundaryRejectedError) {
				sandbox.discardHostedPhasePayloads(lease);
				throw new HostedPhaseNotStarted("Image phase did not start");
			}
			throw error;
		}
		const terminate = () => child.cancel();
		try {
			const identity = await child.processIdentity?.();
			const result = (async () => {
				const deadline = setTimeout(
					() => void terminate().catch(() => {}),
					15 * 60_000,
				);
				deadline.unref();
				try {
					const code = await child.wait();
					signal.throwIfAborted();
					return {
						result: phaseResult(
							readBoundedJson(
								join(sandbox.phaseAttemptDir(lease), "result.json"),
								1024 * 1024,
							),
							code,
						),
						exitVerified: true,
					};
				} finally {
					clearTimeout(deadline);
					sandbox.discardHostedPhasePayloads(lease);
				}
			})();
			void result.catch(() => {});
			return {
				process: identity ?? undefined,
				containerId: child.containerId,
				result,
				terminate,
			};
		} catch (error) {
			await terminate().catch(() => {});
			throw error;
		}
	}
	const { provider, model } = parsePiModel(hosted.model);
	try {
		const inventory = await broker.inventory(signal);
		const selected = inventory.models.find(
			(entry) => entry.provider === provider && entry.id === model,
		);
		if (!inventory.allowed.includes(hosted.model) || !selected?.available)
			throw new PiBrokerError(selected?.reason ?? "model-unavailable");
	} catch (error) {
		options.blocked?.(
			error instanceof PiBrokerError ? error.code : "broker-unavailable",
		);
		throw new HostedPhaseNotStarted("Pinned hosted model unavailable");
	}
	const binding: PiTurnBinding = {
		installationId,
		provider,
		model,
		taskId: lease.key.taskId,
		jobId: lease.key.jobId,
		attempt: lease.attempt,
		agentId: lease.role,
		phaseId: lease.phaseId,
		policyRevision: lease.policyRevision,
		budgetRevision: lease.budgetRevision,
		profileRevision: lease.profileRevision,
		expiresAt: Date.now() + hosted.budget.maxPhaseMs,
		nonce: randomUUID(),
	};
	const directory = mkdtempSync(join(tmpdir(), "eregion-phase-"));
	let bridge: PhaseModelBridge | undefined;
	let child: WorkerProcess | undefined;
	let launching = false;
	let stopping: Promise<void> | undefined;
	let deadline: ReturnType<typeof setTimeout> | undefined;
	const closeBridge = async () => {
		if (bridge) await bridge.stop("phase-ended");
		else await broker.revoke(binding).catch(() => {});
		try {
			rmdirSync(directory);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		}
	};
	const terminate = () => {
		stopping ??= (async () => {
			try {
				await closeBridge();
			} finally {
				await (child?.cancel() ?? sandbox.cancel(sandbox.phaseIdentity(lease)));
			}
		})();
		return stopping;
	};
	const cancel = () => {
		if (bridge) void bridge.stop("phase-cancelled").catch(() => {});
	};
	signal.addEventListener("abort", cancel, { once: true });
	try {
		const capability = await broker.issueHostedPhase(binding, hosted.budget);
		signal.throwIfAborted();
		bridge = await startPhaseModelBridge({
			socketPath: join(directory, "model.sock"),
			binding,
			capability,
			limits: hosted.budget,
			broker,
			blocked: options.blocked,
		});
		signal.throwIfAborted();
		launching = true;
		child = await sandbox.launchHostedPhase(
			lease,
			request,
			{ directory, binding },
			workspace,
			(id) => {
				signal.throwIfAborted();
				if (Date.now() >= binding.expiresAt)
					throw new PiBrokerError("capability-denied");
				options.bindContainer(id);
			},
			options.docsDirectory,
			options.reviewAttempt,
		);
		signal.throwIfAborted();
		const process = await child.processIdentity?.();
		if (!child.containerId)
			throw new Error("Hosted phase container identity cannot be verified");
		deadline = setTimeout(
			() => {
				void terminate().catch(() => {});
			},
			Math.max(1, binding.expiresAt - Date.now()),
		);
		deadline.unref();
		const result = (async () => {
			try {
				const code = await child?.wait();
				if (
					code === undefined ||
					signal.aborted ||
					Date.now() >= binding.expiresAt
				)
					throw new Error("Hosted phase exit requires reconciliation");
				try {
					return {
						result: phaseResult(
							readBoundedJson(
								join(sandbox.phaseAttemptDir(lease), "result.json"),
								1024 * 1024,
							),
							code,
						),
						exitVerified: true,
					};
				} finally {
					sandbox.discardHostedPhasePayloads(lease);
				}
			} finally {
				clearTimeout(deadline);
				signal.removeEventListener("abort", cancel);
				await closeBridge();
			}
		})();
		// The launcher first persists process identity and then awaits the result.
		void result.catch(() => {});
		return {
			process: process ?? undefined,
			containerId: child.containerId,
			result,
			terminate,
		};
	} catch (error) {
		clearTimeout(deadline);
		signal.removeEventListener("abort", cancel);
		if (!launching || error instanceof BoundaryRejectedError) {
			if (error instanceof PiBrokerError) options.blocked?.(error.code);
			await closeBridge().catch(() => {});
			sandbox.discardHostedPhasePayloads(lease);
			throw new HostedPhaseNotStarted("Hosted phase did not start");
		}
		await terminate().catch(() => {});
		throw error;
	}
}
