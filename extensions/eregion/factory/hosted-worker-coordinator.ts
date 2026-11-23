import { mkdtempSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	MAX_LINT_REPAIR_ATTEMPTS,
	RUNS_DIR,
} from "../one-for-all/constants.js";
import {
	buildGetDocsResumeTask,
	buildGetDocsTask,
	buildJustBuildLintRepairTask,
	buildJustBuildTask,
} from "../one-for-all/prompts.js";
import {
	MAX_FACTORY_DOCS_ROUNDS,
	normaliseLibraryName,
	parseGetDocsRequest,
	validateGetDocsHandoff,
} from "../one-for-all/get-docs.js";
import type { GetDocsRequest } from "../one-for-all/types.js";
import { renderQualityFailure } from "../one-for-all/quality.js";
import { parseHandoff } from "../one-for-all/handoffs.js";
import type { PiBlocker } from "./pi-broker-protocol.js";
import type { JobLease, WorkerInvocation } from "./contracts.js";
import { readBoundedJson, record } from "./files.js";
import { launchBrokeredPhase } from "./hosted-phase-runtime.js";
import { createHostedWorkflowGraph } from "./hosted-workflow-graph.js";
import {
	createFactoryPhaseLauncher,
	startFactoryPhaseLauncherSocket,
	type FactoryQualityResult,
} from "./phase-launcher.js";
import type { PiBrokerClient } from "./pi-broker-transport.js";
import {
	BoundaryRejectedError,
	type WorkerProcess,
	type WorkerSandbox,
} from "./sandbox.js";
import type { FactoryStore } from "./store.js";

export interface HostedWorkerController {
	start(): Promise<WorkerProcess>;
	stop(): Promise<void>;
	verified(): boolean;
	blocker(): PiBlocker | undefined;
}

/** The host keeps the graph in memory and never reconstructs a launch from checkout-owned state. */
export async function prepareHostedWorkerController(options: {
	store: FactoryStore;
	job: JobLease;
	input: WorkerInvocation;
	sandbox: WorkerSandbox;
	broker: PiBrokerClient;
	installationId: string;
	authorised(): boolean;
}): Promise<HostedWorkerController> {
	const { store, job, input, sandbox, broker, installationId } = options;
	const pinned = input.options.agentProfiles;
	const builder = pinned?.profiles.builder;
	const profile = builder?.hosted
		? builder
		: Object.values(pinned?.profiles ?? {}).find((profile) => profile.hosted);
	const budget = profile?.hosted;
	if (
		!pinned ||
		pinned.workflow !== input.options.workflow ||
		!profile ||
		!budget
	)
		throw new Error(
			"Hosted workflow is not supported by the isolated controller",
		);
	const graph =
		pinned.workflow === "b" ? undefined : createHostedWorkflowGraph(input);
	const docsProfile = pinned.profiles["get-docs"];
	const qualityRevisions = {
		profileRevision: profile.revision,
		budgetRevision: budget.budgetRevision,
		policyRevision: profile.policyVersion,
	};
	const quality = input.options.qualityProfile;
	const authority = () => {
		const row = store.getJob(job.key);
		return (
			row?.state === "running" &&
			row.version === job.version &&
			!row.cancelRequested &&
			options.authorised()
		);
	};
	let verified = false;
	let blocked: PiBlocker | undefined;
	let stage: "phase" | "quality" | "done" = "phase";
	let cycle = 0;
	let qualityIndex = 0;
	let results: FactoryQualityResult[] = [];
	let nextTask = buildJustBuildTask(input.options.request);
	let docsRound = 0;
	let pendingDocs: GetDocsRequest | undefined;
	let qualityBusy = false;
	let stopped = false;
	const expected = () => {
		if (stage !== "phase" || stopped || !authority()) return;
		const phase = cycle === 0 ? "build-1" : `build-quality-repair-${cycle}`;
		const role = pendingDocs ? "get-docs" : "builder";
		const pinnedProfile = pendingDocs ? docsProfile : builder;
		if (!pinnedProfile) return;
		return {
			runId: job.runId,
			phaseId: pendingDocs
				? `${phase}-docs-${docsRound}`
				: docsRound
					? `${phase}-after-docs-${docsRound}`
					: phase,
			role,
			agentPath: `/opt/eregion/agents/${role}.md`,
			sessionPath: join(
				input.workspace.path,
				RUNS_DIR,
				job.runId,
				pendingDocs ? "get-docs.jsonl" : "build.jsonl",
			),
			profile: pinnedProfile,
		} as const;
	};
	const launcher = createFactoryPhaseLauncher({
		store,
		job,
		isolatedImagePhases: true,
		leasePhaseId: graph?.phaseId,
		expected: (request) =>
			graph
				? !stopped &&
					!blocked &&
					!qualityBusy &&
					qualityIndex === 0 &&
					authority()
					? graph.expected(request)
					: undefined
				: expected(),
		expectedTask: graph?.expectedTask ?? (() => nextTask),
		finished: (result, request) => {
			if (graph) {
				graph.finished(result, request);
				return;
			}
			if (blocked || !authority() || result.exitCode !== 0) {
				stage = "done";
				return;
			}
			if (pendingDocs) {
				const handoff = parseHandoff(result.output, "get-docs", 1);
				if (!handoff) throw new Error("Missing hosted Get-Docs handoff");
				validateGetDocsHandoff(handoff, pendingDocs);
				nextTask = buildGetDocsResumeTask(pendingDocs, handoff);
				pendingDocs = undefined;
				return;
			}
			const docs = parseGetDocsRequest(result.output, "build");
			if (docs) {
				if (
					!docsProfile ||
					docsRound >= MAX_FACTORY_DOCS_ROUNDS ||
					normaliseLibraryName(docs.library).length > 120
				) {
					stage = "done";
					throw new Error(
						"Hosted Get-Docs request is not enrolled or exceeds its limits",
					);
				}
				pendingDocs = docs;
				docsRound++;
				nextTask = buildGetDocsTask(docs, true);
				return;
			}
			stage = parseHandoff(result.output, "build", 1) ? "quality" : "done";
		},
		async launch(lease, task, signal, request) {
			const phase = graph ? graph.expected(request) : expected();
			if (!phase) throw new Error("Hosted phase authority changed");
			return launchBrokeredPhase({
				lease,
				request: { ...phase, phaseId: lease.phaseId, task },
				docsDirectory:
					phase.role === "get-docs"
						? (graph?.docsDirectory() ??
							(pendingDocs &&
								`docs/${normaliseLibraryName(pendingDocs.library)}`))
						: undefined,
				reviewAttempt: phase.role === "reviewer" ? job.version : undefined,
				signal,
				workspace: input.workspace,
				broker,
				installationId,
				sandbox,
				bindContainer: (id) => {
					if (!authority() || stopped)
						throw new Error("Hosted phase authority changed");
					store.bindHostedPhaseContainer(lease.id, id);
				},
				blocked: (reason) => {
					blocked = reason;
				},
			});
		},
	});
	async function runQuality(
		name: string,
		signal: AbortSignal,
	): Promise<FactoryQualityResult> {
		if (
			stopped ||
			!authority() ||
			signal.aborted ||
			qualityBusy ||
			(graph ? !graph.canRunQuality() || cycle >= 256 : stage !== "quality") ||
			quality.required[qualityIndex] !== name ||
			!Object.hasOwn(quality.commands, name)
		)
			throw new Error("Quality request is not next in the pinned workflow");
		const lease = store.reserveHostedPhase(
			{
				key: job.key,
				runId: job.runId,
				attempt: job.version,
				phaseId: `quality-${cycle}-${qualityIndex}`,
				role: "quality",
				...qualityRevisions,
			},
			{ requireNew: true },
		);
		qualityBusy = true;
		let spawned: WorkerProcess | undefined;
		const fence = () => {
			const phase = store.hostedPhase(lease.id);
			if (phase && phase.state !== "finished") store.fenceHostedPhase(lease.id);
			if (spawned) void spawned.cancel().catch(() => {});
		};
		signal.addEventListener("abort", fence, { once: true });
		try {
			spawned = await sandbox.launchHostedQuality(
				lease,
				input.workspace,
				{
					name,
					command: quality.commands[name],
					timeoutMs: quality.timeoutMs,
				},
				(id) => {
					if (signal.aborted || stopped || !authority())
						throw new Error("Quality authority changed");
					store.bindHostedPhaseContainer(lease.id, id);
				},
			);
			if (signal.aborted || !authority())
				throw new Error("Quality authority changed");
			store.startHostedPhase(
				lease.id,
				(await spawned.processIdentity?.()) ?? undefined,
				spawned.containerId,
			);
			const exitCode = await spawned.wait();
			if (signal.aborted || !authority())
				throw new Error("Quality authority changed");
			const output = record(
				readBoundedJson(
					join(sandbox.phaseAttemptDir(lease), "result.json"),
					512 * 1024,
				),
			);
			if (
				output.exitCode !== exitCode ||
				output.name !== name ||
				output.command !== quality.commands[name] ||
				typeof output.stderr !== "string" ||
				typeof output.stdout !== "string"
			)
				throw new Error("Invalid pinned quality result");
			const result = {
				exitCode,
				name,
				command: quality.commands[name],
				stdout: output.stdout,
				stderr: output.stderr,
			};
			store.finishHostedPhase(lease.id, true);
			sandbox.discardHostedPhasePayloads(lease);
			results.push(result);
			if (++qualityIndex === quality.required.length) {
				const failed = results.filter((result) => result.exitCode !== 0);
				verified = failed.length === 0;
				if (graph) {
					graph.qualityFinished(verified);
					cycle++;
					qualityIndex = 0;
					results = [];
				} else if (verified || cycle >= MAX_LINT_REPAIR_ATTEMPTS)
					stage = "done";
				else {
					stage = "phase";
					docsRound = 0;
					qualityIndex = 0;
					results = [];
					nextTask = buildJustBuildLintRepairTask(
						failed.map(renderQualityFailure).join("\n\n"),
						++cycle,
					);
				}
			}
			return result;
		} catch (error) {
			fence();
			await spawned?.cancel().catch(() => {});
			if (error instanceof BoundaryRejectedError) {
				store.finishHostedPhase(lease.id, true);
				sandbox.discardHostedPhasePayloads(lease);
			}
			throw error;
		} finally {
			qualityBusy = false;
			signal.removeEventListener("abort", fence);
		}
	}
	const directory = mkdtempSync(join(tmpdir(), "eregion-launch-"));
	try {
		const server = await startFactoryPhaseLauncherSocket({
			socketPath: join(directory, "launcher.sock"),
			launcher,
			quality: runQuality,
		});
		return {
			start: () =>
				sandbox.launchController(input.workspace, input, job, directory),
			verified: () => (graph ? graph.verified() : verified),
			blocker: () => blocked,
			async stop() {
				if (stopped) return;
				stopped = true;
				const fenced = store.unsettledHostedPhases(job.key.jobId);
				for (const phase of fenced) store.fenceHostedPhase(phase.id);
				await Promise.allSettled([
					server.stop(),
					...fenced.map((phase) => launcher.revoke(phase)),
				]);
				await Promise.allSettled(
					fenced
						.filter((phase) => phase.role === "quality")
						.map((phase) =>
							sandbox.cancel(sandbox.phaseIdentity(phase), phase.containerId),
						),
				);
				rmdirSync(directory);
			},
		};
	} catch (error) {
		rmdirSync(directory);
		throw error;
	}
}
