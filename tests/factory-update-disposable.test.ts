import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import {
	copyFileSync,
	cpSync,
	mkdirSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	createDashboardHandler,
	createFactoryDashboard,
} from "../extensions/eregion/factory/dashboard.js";
import { sendLocalCommand } from "../extensions/eregion/factory/local-control.js";
import { writePrivateControl } from "../extensions/eregion/factory/service-control.js";
import {
	FACTORY_SCHEMA,
	FactoryStore,
} from "../extensions/eregion/factory/store.js";
import { createUpdateApprovalService } from "../extensions/eregion/factory/update-approval.js";
import { createUpdateBuildService } from "../extensions/eregion/factory/update-build.js";
import {
	connectUpdateReceiver,
	startUpdateReceiver,
} from "../extensions/eregion/factory/update-channel.js";
import {
	UpdateJournal,
	type ReleaseSelection,
} from "../extensions/eregion/factory/update-journal.js";
import type { DrainStatus } from "../extensions/eregion/factory/maintenance.js";
import {
	DISPLAY_COPY_PATH,
	FIRST_MATE,
} from "../extensions/eregion/factory/quick-fix-policy.js";
import {
	createOwnerUpdateHost,
	type OwnerCoordinatorControl,
} from "../extensions/eregion/factory/update-owner-host.js";
import {
	buildPinnedUpdateSource,
	packUpdateSource,
	SOURCE_PACKAGING_RECIPE,
} from "../extensions/eregion/factory/update-package.js";
import { createPodmanUpdateProbation } from "../extensions/eregion/factory/update-probation.js";
import { FactoryUpdater } from "../extensions/eregion/factory/update-switch.js";
import { serviceFixture } from "./fixtures/factory-service.js";

const image = process.env.EREGION_FACTORY_UPDATE_TEST_IMAGE;
const uid = process.getuid?.();
const owner = { role: "operator", id: "owner" } as const;
const entry = "extensions/eregion/factory/cli.ts";
const sourceHash = (bytes: Buffer) =>
	createHash("sha256").update(bytes).digest("hex");

// All state, configuration, endpoints and releases are created by this test. Only
// the candidate's probe runs in Podman; the fixture supplies the normal worker transport.
test.skipIf(!image || !uid)(
	"exact human and delegated updates, freeze, rollback, and cumulative source in a disposable Phase 04 service",
	async () => {
		const f = serviceFixture();
		const unrelatedRepo = {
			...f.repo,
			projectId: "unrelated",
			clonePath: join(f.root, "other-clone"),
			workspaceRoot: join(f.root, "other-work"),
		};
		for (const dir of [unrelatedRepo.clonePath, unrelatedRepo.workspaceRoot])
			mkdirSync(dir, { mode: 0o700 });
		const fixtureConfig = {
			...f.config,
			repos: [...f.config.repos, unrelatedRepo],
			projects: [
				...f.config.projects,
				{ ...f.config.projects[0], id: "unrelated" },
			],
			management: {
				endpoint: "http://127.0.0.1:1/completions",
				models: { firstMate: "test", projectManager: "test" },
			},
		};
		writeFileSync(f.file, JSON.stringify(fixtureConfig));
		const ownerRoot = join(f.root, "owner"),
			journalRoot = join(f.root, "journal"),
			source = join(f.root, "source");
		for (const dir of [ownerRoot, journalRoot, source])
			mkdirSync(dir, { mode: 0o700 });
		for (const directory of ["extensions", "agents"])
			cpSync(
				fileURLToPath(new URL(`../${directory}`, import.meta.url)),
				join(source, directory),
				{ recursive: true },
			);
		const baseline = packUpdateSource(source);
		const previous: ReleaseSelection = {
			manifest: {
				releaseId: "base",
				baseReleaseId: "prior",
				coordinatorPackageDigest: sourceHash(baseline),
				localSourceCommit: "a".repeat(40),
				localSourceTree: "b".repeat(40),
				schema: { minimum: FACTORY_SCHEMA, maximum: FACTORY_SCHEMA },
				checkpointCompatibility: "v1",
				invocationCompatibility: "v1",
				workerImageIds: ["worker"],
			},
			stateId: "original",
			configId: "fixture",
		};
		mkdirSync(join(ownerRoot, "packages"), { mode: 0o700 });
		writeFileSync(
			join(
				ownerRoot,
				"packages",
				`${previous.manifest.coordinatorPackageDigest}.source`,
			),
			baseline,
			{ mode: 0o600 },
		);
		writePrivateControl(join(ownerRoot, "selected.json"), previous, true);
		let running: ReturnType<typeof f.start> | undefined;
		let runningState: string | undefined;
		const slot = new Map([
			[
				previous.stateId,
				{
					configPath: f.file,
					db: join(f.stateDir, "factory.sqlite"),
					entry: undefined as string | undefined,
				},
			],
		]);
		let operation = "none";
		const coordinator: OwnerCoordinatorControl = {
			stateDatabase: (selection) => slot.get(selection.stateId)!.db,
			async command(route, operation) {
				const [raw] = await sendLocalCommand(
					slot.get(runningState!)!.configPath,
					{ route, fields: { operation } },
				);
				return JSON.parse(raw) as DrainStatus;
			},
			async stop(selection) {
				expect(runningState).toBe(selection.stateId);
				await running!.stop();
				running = undefined;
				runningState = undefined;
			},
			async stage({ checkpoint, selection, source }) {
				const dir = join(f.root, selection.stateId);
				mkdirSync(dir, { mode: 0o700 });
				const stateDir = join(dir, "state"),
					configPath = join(dir, "config.json"),
					db = join(stateDir, "factory.sqlite");
				mkdirSync(stateDir, { mode: 0o700 });
				copyFileSync(checkpoint, db);
				writeFileSync(
					configPath,
					JSON.stringify({ ...fixtureConfig, stateDir }),
					{ mode: 0o600 },
				);
				const state = new Database(db);
				try {
					state.run(
						"UPDATE settings_revisions SET body=json_set(body,'$.config.stateDir',?)",
						[stateDir],
					);
				} finally {
					state.close();
				}
				symlinkSync(
					fileURLToPath(new URL("../node_modules", import.meta.url)),
					join(source, "node_modules"),
					"dir",
				);
				slot.set(selection.stateId, {
					configPath,
					db,
					entry: join(source, entry),
				});
			},
			async start(selection) {
				const active = slot.get(selection.stateId)!;
				if (!running) {
					runningState = selection.stateId;
					const run =
						active.entry &&
						(await import(pathToFileURL(active.entry).href)).runFactoryCli;
					running = f.start(
						true,
						undefined,
						run && { configPath: active.configPath, run },
					);
					await running.url();
				}
				expect(runningState).toBe(selection.stateId);
				return coordinator.command("maintenance-freeze", operation);
			},
		};
		const host = createOwnerUpdateHost({
			root: ownerRoot,
			coordinatorUid: uid! + 1,
			operatorId: owner.id,
			installationId: "disposable",
			coordinator,
			probation: createPodmanUpdateProbation({
				profile: { runner: "/usr/bin/podman", image: image! },
				cwd: f.root,
				bunPath: "/usr/local/bin/bun",
			}),
		});
		const errors: unknown[] = [];
		const { capture, stage, probation } = host;
		host.capture = (...args) =>
			capture(...args).catch((error) => {
				errors.push(error);
				throw error;
			});
		host.stage = (...args) =>
			stage(...args).catch((error) => {
				errors.push(error);
				throw error;
			});
		host.probation = (...args) =>
			probation(...args).catch((error) => {
				errors.push(
					error instanceof Error ? (error.cause ?? error.message) : error,
				);
				throw error;
			});
		const journal = new UpdateJournal(journalRoot);
		const updater = new FactoryUpdater(journal, host, { drainMs: 300 });
		const endpoint = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => new Response(null),
		});
		const address = {
			port: endpoint.port!,
			token: randomBytes(32).toString("hex"),
		};
		await endpoint.stop(true);
		const server = startUpdateReceiver({
			address,
			installationId: "disposable",
			updater,
			journal,
			host,
		});
		const receiver = connectUpdateReceiver(address);
		const originalSource = readFileSync(join(source, entry), "utf8");
		const open = (selection: ReleaseSelection) =>
			FactoryStore.open(dirname(coordinator.stateDatabase(selection)));
		try {
			const seed = open(previous);
			const started = Date.now();
			const verificationRecipe = {
				id: "unrelated-recipe",
				version: 1,
				digest: "8".repeat(64),
			};
			seed.submitTask(
				{
					id: "active-verification",
					projectId: "unrelated",
					title: "Unrelated active verification",
					request: "Fixture",
					source: { kind: "manual", externalId: "active" },
					state: "queued",
					version: 0,
					createdAt: started,
					charterVersion: 1,
					recipe: verificationRecipe,
				},
				started,
			);
			seed.attachRepoPlan(
				"active-verification",
				{
					jobs: [{ repoId: "repo", request: "Fixture", dependsOn: [] }],
					acceptance: { scenario: "fixture", repoIds: ["repo"] },
				},
				[
					{
						repoId: "repo",
						configFingerprint: "fixture",
						options: {
							request: "Fixture",
							qualityProfile: f.repo.qualityProfile,
						},
					},
				],
				started,
				verificationRecipe,
			);
			seed.reserveTask("active-verification", 1, started, 1);
			const unrelatedJob = seed.jobsForTask("active-verification")[0];
			const activeLease = seed.reserveJob(unrelatedJob.key, started)!;
			const unrelatedRevision = {
				repoId: "repo",
				baseSha: "9".repeat(40),
				headSha: "8".repeat(40),
			};
			seed.pinBase(activeLease, unrelatedRevision.baseSha);
			seed.reconcileJob(
				unrelatedJob.key,
				activeLease.version,
				"dead",
				{ status: "completed" },
				started,
			);
			const attempt = seed.claimVerification(
				"active-verification",
				[unrelatedRevision],
				verificationRecipe,
				2,
				started,
			)!;
			expect(attempt).toBeTruthy();
			const pending = seed.openDecision({
				kind: "clarification",
				payload: { questions: [{ id: "q", text: "Pick one" }] },
				requester: { id: "factory", role: "coordinator" },
				scope: { projectId: "project", taskId: "unrelated" },
				assignee: owner.id,
				reason: "Keep me through install",
				expiresAt: Date.now() + 120_000,
			});
			seed.close();
			runningState = previous.stateId;
			running = f.start();
			await running.url();
			async function approve(
				base: ReleaseSelection,
				id: "good" | "broken" | "copy" | "larger",
			) {
				const store = open(base);
				try {
					const now = Date.now();
					const goodSource = `${originalSource}\n// approved disposable change\n`;
					writeFileSync(
						join(source, entry),
						id === "broken"
							? `${goodSource}\nthrow new Error("Injected disposable startup failure");\n`
							: id === "larger"
								? `${goodSource}\n// second human reviewed change\n`
								: goodSource,
					);
					if (id === "copy" || id === "larger") {
						const labels = JSON.parse(
							readFileSync(join(source, DISPLAY_COPY_PATH), "utf8"),
						);
						labels.updatesHeading = "Factory update history";
						writeFileSync(
							join(source, DISPLAY_COPY_PATH),
							`${JSON.stringify(labels, null, 2)}\n`,
						);
					}
					const revision = store.settingsManifest()!.activeRevision;
					const candidate = {
						repoId: "repo",
						baseSha: base.manifest.localSourceCommit,
						headSha: { good: "c", broken: "e", copy: "f", larger: "b" }[
							id
						].repeat(40),
					};
					const delegated = id === "copy" || id === "larger";
					const evidence = {
						type: "integration-test" as const,
						result: "passed" as const,
						commands: ["fixture verification"],
						startedAt: now,
						completedAt: now,
						scenario: "fixture",
						revisions: [candidate],
						provenance: { sandboxId: "fixture", realComponents: true },
						artifactIds: [],
						exitCode: 0,
					};
					store.submitTask(
						{
							id,
							projectId: "project",
							title: `Disposable ${id}`,
							request: "Fixture",
							source: { kind: "manual", externalId: id },
							state: "queued",
							version: 0,
							createdAt: now,
							charterVersion: 1,
							selfUpdate: {
								targetInstallationId: "disposable",
								threadId: "thread",
								briefVersion: 1,
								baseReleaseId: base.manifest.releaseId,
								...(delegated
									? {
											proposalId: `proposal-${id}`,
											sponsorship: {
												policyRevision: revision,
												submissionId: `sponsor-${id}`,
											},
										}
									: {}),
							},
						},
						now,
					);
					store.attachRepoPlan(
						id,
						{
							jobs: [{ repoId: "repo", request: "Fixture", dependsOn: [] }],
							acceptance: { scenario: "fixture", repoIds: ["repo"] },
						},
						[
							{
								repoId: "repo",
								configFingerprint: "fixture",
								options: {
									request: "Fixture",
									qualityProfile: f.repo.qualityProfile,
								},
							},
						],
						now,
					);
					store.reserveTask(id, 1, now, 2);
					const job = store.jobsForTask(id)[0];
					const lease = store.reserveJob(job.key, now, undefined, 2)!;
					store.pinBase(lease, candidate.baseSha);
					store.reconcileJob(
						job.key,
						lease.version,
						"dead",
						{ status: "completed" },
						now,
					);
					store.recordVerification(id, evidence, now);
					const packet = store.saveReviewPacket({
						packetId: `packet-${id}`,
						version: 1,
						taskId: id,
						candidateSet: [candidate],
						childQualityResults: [],
						acceptance: { scenario: "fixture", repoIds: ["repo"] },
						evidence,
						linkedPrs: [],
						rolloutNotes: [],
						recoveryNotes: [],
						createdAt: now,
						recipe: { id: "verification", version: 1, digest: "1".repeat(64) },
					});
					const build = createUpdateBuildService({
						store,
						trustedBuild: buildPinnedUpdateSource,
						withSnapshot: (_, use) =>
							use({
								revision: candidate,
								changedPaths: [id === "copy" ? DISPLAY_COPY_PATH : entry],
								checkout: source,
								sourceTree: candidate.headSha,
							}),
						installations: [
							{
								installationId: "disposable",
								projectId: "project",
								repoId: "repo",
								buildRecipe: SOURCE_PACKAGING_RECIPE,
								activeRelease: base.manifest,
								approvedWorkerImageIds: ["worker"],
							},
						],
					});
					const staged = await build.stageUpdate({
						packetId: packet.packetId,
						packetVersion: packet.version,
						targetInstallationId: "disposable",
					});
					const approvals = createUpdateApprovalService({
						store,
						operatorId: owner.id,
						validateCandidate: (candidate) =>
							build.validateCandidate(candidate),
						receiver,
					});
					await approvals.deliver();
					const request = approvals.requestUpdateApproval(staged.candidateId);
					if (id === "copy") {
						const intent = await approvals.approveQuickFixInstall(FIRST_MATE, {
							candidateId: staged.candidateId,
							policyRevision: revision,
							submissionId: "approve-copy",
						});
						await approvals.deliver();
						expect(store.updateInstallIntent(intent.intentId)?.status).toBe(
							"delivered",
						);
						operation = intent.intentId;
						return staged.manifest;
					}
					if (id === "larger") {
						expect(
							(await approvals.evaluateQuickFix(staged.candidateId, revision))
								.eligible,
						).toBe(false);
						expect(store.getDecision(request.requestId)?.status).toBe(
							"pending",
						);
					}
					const origin = "http://127.0.0.1:4100";
					const dashboard = createDashboardHandler(
						createFactoryDashboard({
							secret: f.config.dashboard.secret,
							store,
							updates: approvals,
							actor: owner,
							allowsScope: () => true,
						}),
						() => origin,
					);
					const login = await dashboard(
						new Request(`${origin}/session`, {
							method: "POST",
							headers: { origin },
							body: JSON.stringify({ secret: f.config.dashboard.secret }),
						}),
					);
					const cookie = login.headers.get("set-cookie")!.split(";")[0];
					const approval = await dashboard(
						new Request(`${origin}/api/requests/${request.requestId}/resolve`, {
							method: "POST",
							headers: { origin, cookie, "content-type": "application/json" },
							body: JSON.stringify({
								version: request.version,
								decision: { action: "approve" },
							}),
						}),
					);
					expect(approval.status).toBe(200);
					await approvals.deliver();
					const intent = store.updateInstallIntentForRequest(
						request.requestId,
					)!;
					expect(intent.status).toBe("delivered");
					operation = intent.intentId;
					return staged.manifest;
				} finally {
					store.close();
				}
			}
			const exact = await approve(previous, "good");
			const deferred = await updater.tick(operation);
			expect(deferred.status).toBe("deferred");
			expect(deferred.blocker).toContain(`verification:${attempt}`);
			expect(await host.selection()).toEqual(previous);
			const unrelated = open(previous);
			try {
				unrelated.blockVerification(
					"active-verification",
					"Fixture: confirmation of failed independent verification",
					Date.now(),
					{ id: attempt, uncertain: false },
				);
			} finally {
				unrelated.close();
			}
			expect(
				(await updater.tick(operation)).status,
				JSON.stringify(errors),
			).toBe("installed");
			const selected = await host.selection();
			expect(selected.manifest).toEqual(exact);
			const api = await f.signIn(await running!.url());
			expect(
				(await (await api("/api/service/status")).json()).maintenance.mode,
			).toBe("normal");
			await approve(selected, "broken");
			expect((await updater.tick(operation)).status).toBe("rolled-back");
			expect(await host.selection()).toEqual(selected);
			const state = open(selected);
			try {
				expect(state.getDecision(pending.requestId)?.status).toBe("pending");
			} finally {
				state.close();
			}
			const recovered = await f.signIn(await running!.url());
			const enabling = await recovered("/api/settings/changes", {
				expectedRevision: 1,
				submissionId: "enable-disposable-delegation",
				patch: {
					"delegation.quickFix": {
						enabled: true,
						category: "display-copy",
						projectId: "project",
						installationId: "disposable",
						maxStarts: 3,
						maxInstalls: 2,
					},
				},
			});
			expect(enabling.status).toBe(200);
			expect((await enabling.json()).status).toBe("applied");
			await approve(selected, "copy");
			expect(
				(await updater.tick(operation)).status,
				JSON.stringify(errors),
			).toBe("installed");
			const copied = await host.selection();
			await approve(copied, "larger");
			expect(
				(await updater.tick(operation)).status,
				JSON.stringify(errors),
			).toBe("installed");
			expect((await host.selection()).manifest.baseReleaseId).toBe(
				copied.manifest.releaseId,
			);
			expect(
				readFileSync(
					join(
						ownerRoot,
						"transactions",
						operation,
						"release",
						DISPLAY_COPY_PATH,
					),
					"utf8",
				),
			).toContain("Factory update history");
			const history = await receiver.history();
			expect(history.map((row) => row.status)).toEqual([
				"installed",
				"rolled-back",
				"installed",
				"installed",
			]);
			expect(history.map((row) => row.evidence.approver.role)).toEqual([
				"operator",
				"operator",
				"first-mate",
				"operator",
			]);
		} finally {
			await server.stop(true);
			await running?.stop();
			f.cleanup();
		}
	},
	150_000,
);
