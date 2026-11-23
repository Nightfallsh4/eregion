# Hosted Pi Factory Workers Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let isolated Eregion Factory jobs perform real coding work with operator-selected, Pi-authenticated hosted models without exposing credentials or general network access to project-controlled containers.

**Architecture:** Keep the dedicated Pi broker as the only provider/authentication owner. Add an operator-pinned hosted-worker profile and budget, then split factory execution into an offline controller and independently verified agent-phase containers. The controller requests an expected phase over a local host-owned launcher; the launcher creates a one-phase model bridge holding an opaque broker capability and mounts only that bridge into the phase container. Offline workers and verification retain their current paths.

**Tech Stack:** TypeScript/ESM, Bun 1.4.0, SQLite, Pi SDK/`@mariozechner/pi-ai` 0.73.1, Unix-domain sockets, rootless Podman 6.1.4, Worktrunk schema 2, existing Eregion one-for-all workflows.

**Spec:** `docs/superpowers/specs/2026-11-23-factory-hosted-pi-worker-design.md`

## Global Constraints

- Use a separate unprivileged broker identity and private Pi agent directory; never copy, mount, log, or forward interactive Pi credentials, auth storage, sessions, or environment secrets.
- The broker is the sole Pi provider/authentication layer; preserve native Pi streaming, tool calls, signatures, cancellation, usage, and errors.
- Keep hosted worker containers `--network=none`, read-only-rootfs, no added capabilities, no Podman socket, no provider credential, and no broker administration socket.
- Pin provider/model, model-budget revision, profile revision, policy revision, task/job/attempt/role/phase, nonce, and expiry before a hosted phase starts; never fall back to another model or credential.
- Hosted mode requires owner-controlled limits for turns, phase duration, input/output tokens, concurrent turns, and reported cost when a model reports cost. Missing cost metadata does not remove the other limits.
- Use only disposable repositories, fake providers, fake credentials, and temporary identities in automated tests. A real Pi login/provider call requires separate explicit operator approval after implementation.
- Preserve offline workers, offline verification/integration, review packets, loopback dashboard origin protection, and no-project bootstrap.
- Do not add general worker Internet, documentation browsing, package installation, proxying, source-control publishing, deployment, or self-update authority.

## Review Focus

- **Credential-bearing paths:** a worker image, mount, environment, process argument, activity event, stored job, or log must never contain a provider secret or broker admin socket; covered by Tasks 2, 4, and 8.
- **Authority confusion:** altered task/job/attempt/role/phase/model/budget bindings, replayed capability IDs, and stale/revoked leases must fail before any provider request; covered by Tasks 2, 3, and 6.
- **Host escape:** malformed launcher requests and Podman defaults must not create an unverified container, arbitrary mount, executable, image, or socket; covered by Tasks 3 and 4.
- **Billing/resource abuse:** a valid phase that repeatedly asks for turns, oversized contexts, oversized streams, or unreported usage must stop at the owner-pinned limits and remain fenced; covered by Task 2.
- **Recovery races:** broker/coordinator restart, cancellation, revocation, and uncertain phase exit must stop access without duplicate phase execution or a lost worktree/checkpoint; covered by Tasks 6 and 8.

---

## File structure

| Path | Responsibility |
| --- | --- |
| `extensions/eregion/factory/hosted-worker.ts` | Hosted profile/budget validation, binding construction, and readiness helpers; contains no sockets or credentials. |
| `extensions/eregion/factory/pi-broker-protocol.ts` | Versioned, bounded broker and bridge protocol types, capability binding, and safe blocker codes. |
| `extensions/eregion/factory/pi-broker-transport.ts` | Broker-issued opaque capability handling plus server-side turn-limit enforcement. |
| `extensions/eregion/factory/phase-model-bridge.ts` | Host-owned, per-phase Unix socket relay that holds an opaque broker capability and exposes only one bound native Pi stream. |
| `extensions/eregion/factory/phase-launcher.ts` | Authenticated controller-to-host phase request protocol, fixed workflow/role validation, phase leasing, and output relay. |
| `extensions/eregion/factory/sandbox.ts` | Separate controller/phase Podman creation, effective-specification verification, lifecycle and fencing. |
| `extensions/eregion/factory/phase-provider.ts` | Trusted worker-image Pi provider extension which maps the pinned model to the phase bridge without configured provider auth. |
| `extensions/eregion/factory/worker.ts` and `worker-entry.mjs` | Offline controller mode, hosted phase mode, and strict stdin envelope validation. |
| `extensions/eregion/one-for-all/subagent.ts` | Factory phase executor interface; uses the launcher instead of spawning a same-container child when hosted mode is pinned. |
| `extensions/eregion/factory/{agent-catalog,settings-registry,settings-service,dashboard-agents,doctor,cli,store}.ts` | Operator-owned worker model/budget selection, readiness, durable phase audit/leases, coordinator lifecycle, and dashboard/doctor projections. |
| `tests/factory-{hosted-worker,pi-broker,phase-bridge,phase-launcher,phase-sandbox,phase-provider,hosted-worker-acceptance}.test.ts` | Unit through real-rootless-Podman disposable acceptance coverage. |

## Task 1: Operator-owned hosted worker profile and budget

**Files:**
- Create: `extensions/eregion/factory/hosted-worker.ts`
- Modify: `extensions/eregion/factory/agent-catalog.ts`, `extensions/eregion/factory/settings-registry.ts`, `extensions/eregion/factory/settings-service.ts`, `extensions/eregion/factory/contracts.ts`, `extensions/eregion/factory/cli.ts`
- Test: `tests/factory-hosted-worker.test.ts`, `tests/factory-agent-settings.test.ts`

**Interfaces:**
- Produces `HostedWorkerBudget { maxTurns: number; maxPhaseMs: number; maxInputTokens: number; maxOutputTokens: number; maxConcurrentTurns: number; maxReportedCost?: number }`.
- Produces `HostedWorkerProfile { transport: "pi-broker"; model: string; budget: HostedWorkerBudget; budgetRevision: number }` and `parseHostedWorkerProfile(value: unknown): HostedWorkerProfile`.
- Extends `PinnedAgentProfile` with optional `hosted?: HostedWorkerProfile`; later tasks consume a frozen profile only, never mutable settings.

- [ ] **Step 1: Write failing catalogue and parser tests**

  Add tests that only the operator can select an inventory-allowlisted hosted worker model, that every budget limit is positive and bounded, that cost is optional but other limits are mandatory, and that profile/model/budget changes create a new revision without changing a pinned workflow profile.

- [ ] **Step 2: Run the focused tests to verify they fail**

  Run: `bun test tests/factory-hosted-worker.test.ts tests/factory-agent-settings.test.ts`

  Expected: FAIL because hosted worker profile/budget parsing and selection do not exist.

- [ ] **Step 3: Implement hosted profile validation and profile pinning**

  Add `hosted-worker.ts`; use `parsePiModel` for model syntax; reject credentials, blank values, unknown fields, unbounded integers, and budget-free hosted profiles. Extend the agent catalogue's Pi-backed selection path to worker roles only when a Pi broker is enrolled. Persist the model and budget as a normal versioned agent profile revision, preserve existing image-model profiles, and expose `budget-required` readiness rather than admitting an unbounded hosted job.

- [ ] **Step 4: Run focused tests to verify they pass**

  Run: `bun test tests/factory-hosted-worker.test.ts tests/factory-agent-settings.test.ts`

  Expected: PASS.

- [ ] **Step 5: Commit the independently usable profile/budget feature**

  ```bash
  git add extensions/eregion/factory/{hosted-worker,agent-catalog,settings-registry,settings-service,contracts,cli}.ts tests/factory-hosted-worker.test.ts tests/factory-agent-settings.test.ts
  git commit -m "feat(factory): pin hosted worker profiles and budgets"
  ```

## Task 2: Bound broker capabilities and per-phase bridge

**Files:**
- Create: `extensions/eregion/factory/phase-model-bridge.ts`
- Modify: `extensions/eregion/factory/pi-broker-protocol.ts`, `extensions/eregion/factory/pi-broker-validation.ts`, `extensions/eregion/factory/pi-broker-transport.ts`, `extensions/eregion/factory/pi-provider-broker.ts`
- Test: `tests/factory-pi-broker.test.ts`, `tests/factory-phase-bridge.test.ts`

**Interfaces:**
- Extends `PiTurnBinding` with `budgetRevision` and makes `PhaseTurnLimits` part of an issued binding.
- Produces `issueHostedPhase(binding: PiTurnBinding, limits: PhaseTurnLimits): Promise<BrokerCapability>` where `BrokerCapability` is opaque and never serialisable to a worker.
- Produces `startPhaseModelBridge(options: { socketPath: string; binding: PiTurnBinding; capability: BrokerCapability; limits: PhaseTurnLimits; broker: PiBrokerClient }): Promise<PhaseModelBridge>` with `stop(reason)` and `audit()`.

- [ ] **Step 1: Write failing protocol and bridge tests**

  Cover native text/tool-call/signature/usage round-tripping; invalid/oversized contexts; model substitution; duplicate nonce; expired/revoked/restarted capability; bridge inventory/issue/revoke endpoint rejection; max-turn, token, active-turn, duration, and reported-cost exhaustion; and error redaction. Assert the fake provider is never called for rejected input and no fixture secret appears in bridge/broker output.

- [ ] **Step 2: Run the broker/bridge tests to verify they fail**

  Run: `bun test tests/factory-pi-broker.test.ts tests/factory-phase-bridge.test.ts`

  Expected: FAIL because hosted limits and the private bridge do not exist.

- [ ] **Step 3: Implement binding limits, enforcement, and the host-only bridge**

  Keep broker administration on the protected socket. Issue a single opaque capability only to the coordinator/bridge, validate every request against the immutable binding, and abort the upstream Pi stream when a budget or lease is revoked. The bridge accepts only `open`/stream/cancel for its one binding, uses a private absolute Unix socket, removes it on stop, and never returns credentials, inventory, raw diagnostics, or capability material.

- [ ] **Step 4: Run the broker/bridge tests to verify they pass**

  Run: `bun test tests/factory-pi-broker.test.ts tests/factory-phase-bridge.test.ts`

  Expected: PASS.

- [ ] **Step 5: Commit broker/bridge isolation**

  ```bash
  git add extensions/eregion/factory/{pi-broker-protocol,pi-broker-validation,pi-broker-transport,pi-provider-broker,phase-model-bridge}.ts tests/factory-pi-broker.test.ts tests/factory-phase-bridge.test.ts
  git commit -m "feat(factory): add bounded hosted phase model bridge"
  ```

## Task 3: Durable phase leases and trusted controller-to-host launcher

**Files:**
- Create: `extensions/eregion/factory/phase-launcher.ts`
- Modify: `extensions/eregion/factory/contracts.ts`, `extensions/eregion/factory/store.ts`, `extensions/eregion/factory/worker.ts`
- Test: `tests/factory-phase-launcher.test.ts`, `tests/factory-store.test.ts`

**Interfaces:**
- Produces `HostedPhaseRequest { runId: string; phaseId: string; role: WorkerAgentId; agentPath: string; task: string; sessionPath: string; profile: PinnedAgentProfile }`.
- Produces `FactoryPhaseLauncher.request(request: HostedPhaseRequest, signal: AbortSignal): Promise<FactoryPhaseResult>` and `FactoryPhaseLauncher.revoke(lease: HostedPhaseLease): Promise<void>`.
- Extends the store with `reserveHostedPhase`, `startHostedPhase`, `finishHostedPhase`, and `fenceHostedPhase`; persisted rows contain redacted binding identity and process identity but never tokens, socket paths, prompts, or model payloads.

- [ ] **Step 1: Write failing store/launcher tests**

  Add migration tests for existing schema-26 state, idempotent phase request handling, a single active lease per role/phase, and restart recovery. Add protocol tests rejecting a controller-supplied image, mount, executable, provider/model, profile mismatch, duplicate phase ID, illegal workflow role, or out-of-order phase request. Assert cancellation/revocation fences the lease before an uncertain process can be replaced.

- [ ] **Step 2: Run the focused tests to verify they fail**

  Run: `bun test tests/factory-phase-launcher.test.ts tests/factory-store.test.ts`

  Expected: FAIL because hosted phase leases and launcher protocol are absent.

- [ ] **Step 3: Implement schema migration and launcher state machine**

  Bump `FACTORY_SCHEMA` once, add a transactional hosted-phase lease table, and retain a redacted audit event per issue/start/finish/fence transition. The host-owned launcher listens on a per-controller private socket, authenticates only the controller's attempt identity, validates requests against the coordinator-pinned workflow/profile graph, and has no route that accepts arbitrary host paths or Podman arguments. Make malformed input fail closed and leave no launchable lease.

- [ ] **Step 4: Run the focused tests to verify they pass**

  Run: `bun test tests/factory-phase-launcher.test.ts tests/factory-store.test.ts`

  Expected: PASS.

- [ ] **Step 5: Commit durable phase coordination**

  ```bash
  git add extensions/eregion/factory/{phase-launcher,contracts,store,worker}.ts tests/factory-phase-launcher.test.ts tests/factory-store.test.ts
  git commit -m "feat(factory): coordinate hosted phases through durable leases"
  ```

## Task 4: Separate controller and phase Podman boundaries

**Files:**
- Modify: `extensions/eregion/factory/sandbox.ts`, `extensions/eregion/factory/worktrees.ts`
- Test: `tests/factory-phase-sandbox.test.ts`, `tests/factory-worktrees.test.ts`

**Interfaces:**
- Extends `WorkerSandbox` with `launchController(workspace, invocation, lease): Promise<WorkerProcess>` and `launchHostedPhase(lease: HostedPhaseLease, request: HostedPhaseRequest, bridge: PhaseBridgeMount): Promise<WorkerProcess>`.
- Produces `verifyHostedPhaseContainer(info, expected): void`; it is called before `podman start`.

- [ ] **Step 1: Write failing effective-container-specification tests**

  Assert controller containers can access only the phase-launch socket and cannot access bridge/admin sockets. Assert a hosted phase receives only its own bridge endpoint, worktree, common Git mount, and private phase attempt mount; it has no network, privilege, capability, rbind mount, Podman socket, inherited proxy, provider credential, or other-phase socket. Cover Podman default extra mounts and inspect mismatch rejection before start.

- [ ] **Step 2: Run the sandbox tests to verify they fail**

  Run: `bun test tests/factory-phase-sandbox.test.ts tests/factory-worktrees.test.ts`

  Expected: FAIL because factory workers are currently one shared container.

- [ ] **Step 3: Implement controller/phase sandbox creation**

  Keep the existing rootless runner, image pin, user namespace, filesystem, resource, and mount checks. Split the current `launch` flow into controller and hosted-phase variants; create per-phase directories with `0700`, mount a bridge directory only into the target phase, inspect the exact resulting container before start, and ensure controller cancellation/reconciliation also stops/fences live phases.

- [ ] **Step 4: Run the sandbox tests to verify they pass**

  Run: `bun test tests/factory-phase-sandbox.test.ts tests/factory-worktrees.test.ts`

  Expected: PASS.

- [ ] **Step 5: Commit verified phase sandboxes**

  ```bash
  git add extensions/eregion/factory/{sandbox,worktrees}.ts tests/factory-phase-sandbox.test.ts tests/factory-worktrees.test.ts
  git commit -m "feat(factory): isolate hosted workflow phases"
  ```

## Task 5: Pi worker provider and workflow executor handoff

**Files:**
- Create: `extensions/eregion/factory/phase-provider.ts`
- Modify: `extensions/eregion/factory/worker-entry.mjs`, `extensions/eregion/factory/worker-extension.ts`, `extensions/eregion/factory/worker.ts`, `extensions/eregion/one-for-all/subagent.ts`, `extensions/eregion/factory/contracts.ts`
- Test: `tests/factory-phase-provider.test.ts`, `tests/factory-worker.test.ts`, `tests/factory-workflow-catalog.test.ts`

**Interfaces:**
- Produces `createFactoryPhaseProvider(connection: PhaseBridgeClient, binding: PiTurnBinding): Provider` using Pi's native provider/stream contract.
- Adds optional `factoryPhaseExecutor?: FactoryPhaseExecutor` to `SubagentOptions`; `FactoryPhaseExecutor.run(options): Promise<AgentResult>` is used only for a pinned hosted factory profile.
- Extends the trusted phase stdin envelope with `bridgeSocket`, `binding`, and `hosted: true`; reject unrecognised fields and never place a token in this envelope.

- [ ] **Step 1: Write failing provider/executor tests**

  Test a phase Pi session selecting the pinned provider/model through the bridge without configured worker auth, preserving a tool-call continuation and cancellation. Test that an offline image model still takes the existing child-process path. Test that hosted factory subagents delegate through `FactoryPhaseExecutor`, while non-factory Pi/Claude/Herdr subagents remain unchanged.

- [ ] **Step 2: Run the focused tests to verify they fail**

  Run: `bun test tests/factory-phase-provider.test.ts tests/factory-worker.test.ts tests/factory-workflow-catalog.test.ts`

  Expected: FAIL because worker sessions require image-configured authentication and no hosted executor exists.

- [ ] **Step 3: Implement the trusted bridge-backed provider and executor seam**

  Register the provider only inside the read-only worker image's trusted phase entrypoint. Feed it the one phase bridge endpoint and immutable binding, use Pi-native event conversion, and report safe `PiBrokerError` blockers. Refactor factory subagent spawning behind the executor interface so the offline controller asks the launcher for a phase and receives the existing structured progress/result stream; do not alter ordinary non-factory execution paths.

- [ ] **Step 4: Run focused tests to verify they pass**

  Run: `bun test tests/factory-phase-provider.test.ts tests/factory-worker.test.ts tests/factory-workflow-catalog.test.ts`

  Expected: PASS.

- [ ] **Step 5: Commit the hosted worker execution path**

  ```bash
  git add extensions/eregion/factory/{phase-provider,worker-entry,worker-extension,worker,contracts}.ts extensions/eregion/one-for-all/subagent.ts tests/factory-phase-provider.test.ts tests/factory-worker.test.ts tests/factory-workflow-catalog.test.ts
  git commit -m "feat(factory): run hosted Pi workflow phases through broker"
  ```

## Task 6: Coordinator lifecycle, revocation, and exact attempt pinning

**Files:**
- Modify: `extensions/eregion/factory/cli.ts`, `extensions/eregion/factory/agent-catalog.ts`, `extensions/eregion/factory/commands.ts`, `extensions/eregion/factory/decision-service.ts`, `extensions/eregion/factory/maintenance.ts`, `extensions/eregion/factory/worker-activity.ts`
- Test: `tests/factory-hosted-worker-lifecycle.test.ts`, `tests/factory-agent-settings.test.ts`, `tests/factory-maintenance.test.ts`

**Interfaces:**
- Produces `HostedWorkerCoordinator` integration that creates a launcher only for a pinned hosted profile.
- Adds `FactoryAgentCatalog.revokeHostedWorkerModel(actor, { agentId, scope, expectedRevision, submissionId }): Promise<void>`; it prevents admission, revokes active matching leases, and records a redacted event.

- [ ] **Step 1: Write failing lifecycle tests**

  Cover readiness transition from `budget-required`/`not-authenticated` to ready; worker model selection only by the operator; exact profile/budget pinning at task admission; broker restart; active revocation; cancellation; coordinator restart; paused clarification; uncertain container exit; and no fallback to image/default model. Assert an active bridge is closed and its phase is fenced before a retry gets a new binding.

- [ ] **Step 2: Run lifecycle tests to verify they fail**

  Run: `bun test tests/factory-hosted-worker-lifecycle.test.ts tests/factory-agent-settings.test.ts tests/factory-maintenance.test.ts`

  Expected: FAIL because coordinator admission and revocation only understand legacy worker models.

- [ ] **Step 3: Wire hosted profiles through coordinator admission and recovery**

  Pin the hosted profile in `PinnedPbtOptions` at task creation, create the controller/launcher only for that pin, and use store lease state to recover conservatively. Route cancellation, maintenance freeze, service stop, and model revocation through the same bridge/phase termination path. Preserve job slots when exit is uncertain and require a distinct new attempt after any policy/profile/budget change.

- [ ] **Step 4: Run lifecycle tests to verify they pass**

  Run: `bun test tests/factory-hosted-worker-lifecycle.test.ts tests/factory-agent-settings.test.ts tests/factory-maintenance.test.ts`

  Expected: PASS.

- [ ] **Step 5: Commit hosted lifecycle enforcement**

  ```bash
  git add extensions/eregion/factory/{cli,agent-catalog,commands,decision-service,maintenance,worker-activity}.ts tests/factory-hosted-worker-lifecycle.test.ts tests/factory-agent-settings.test.ts tests/factory-maintenance.test.ts
  git commit -m "feat(factory): fence and recover hosted worker attempts"
  ```

## Task 7: Dashboard and doctor visibility

**Files:**
- Modify: `extensions/eregion/factory/dashboard-agents.ts`, `extensions/eregion/factory/dashboard-settings.ts`, `extensions/eregion/factory/dashboard-decisions.ts`, `extensions/eregion/factory/doctor.ts`, `extensions/eregion/factory/display-text.ts`
- Create: `tests/factory-hosted-worker-dashboard.test.ts`
- Test: `tests/factory-pi-settings.test.ts`

**Interfaces:**
- Extends `FactoryReadiness` and dashboard projections with hosted worker status, model ID, budget revision/limits, attempt applicability, and safe blockers.
- Extends doctor output with `hostedWorkers: "ready" | "budget-required" | "not-authenticated" | "broker-unavailable" | "disabled"`.

- [ ] **Step 1: Write failing visibility tests**

  Assert a dashboard owner sees effective model/budget/profile/policy revisions and a clear offline/hosted readiness reason, while delegated actors cannot select a worker model or see credentials. Assert doctor reports readiness without issuing a capability, invoking a provider, or displaying socket/secret data. Assert revocation/blocked phase activity is visible only as redacted state.

- [ ] **Step 2: Run visibility tests to verify they fail**

  Run: `bun test tests/factory-hosted-worker-dashboard.test.ts tests/factory-pi-settings.test.ts`

  Expected: FAIL because worker hosted readiness is not projected.

- [ ] **Step 3: Implement redacted readiness and operator controls**

  Reuse the existing versioned model-selection/agent-profile UI command path. Show that settings apply to new attempts, show required budget fields, and route model revocation through the authenticated operator command. Do not add secret read-back, provider prompts, automatic login, or browser-triggered inference.

- [ ] **Step 4: Run visibility tests to verify they pass**

  Run: `bun test tests/factory-hosted-worker-dashboard.test.ts tests/factory-pi-settings.test.ts`

  Expected: PASS.

- [ ] **Step 5: Commit hosted worker observability**

  ```bash
  git add extensions/eregion/factory/{dashboard-agents,dashboard-settings,dashboard-decisions,doctor,display-text}.ts tests/factory-hosted-worker-dashboard.test.ts tests/factory-pi-settings.test.ts
  git commit -m "feat(factory): expose hosted worker readiness safely"
  ```

## Task 8: Disposable end-to-end acceptance and operator runbook

**Files:**
- Create: `tests/factory-hosted-worker-acceptance.test.ts`, `tests/fixtures/factory-hosted-worker/Containerfile`, `tests/fixtures/factory-hosted-worker/worker-entry.mjs`
- Modify: `tests/factory-pi-network-acceptance.test.ts`, `docs/factory-pi-broker.md`, `docs/factory-local-pilot.md`, `README.md`, `scripts/factory/eregion-factory-model-broker.service`

**Interfaces:**
- The acceptance fixture exposes only a fake Pi-compatible provider and a disposable broker/coordinator/worker identity arrangement.
- The documented enrollment adds a hosted worker selection/budget but keeps the worker image free of provider auth and general network access.

- [ ] **Step 1: Write the failing rootless-Podman acceptance test**

  Build a disposable worker image and fixture repository. Start the broker/coordinator, choose an allowlisted hosted worker model and budget, submit a queued task that performs an actual tracked edit and pinned verification, then inspect the resulting review packet. Add negative assertions that the worker cannot reach a private/host fixture, read the broker agent directory, use a second phase's bridge, or retain authority after revocation/restart. Keep the existing management-only acceptance test as a regression proving legacy behaviour before hosted selection.

- [ ] **Step 2: Run the acceptance test to verify it fails**

  Run: `bun test tests/factory-hosted-worker-acceptance.test.ts tests/factory-pi-network-acceptance.test.ts`

  Expected: FAIL because a queued worker cannot currently use the Pi broker.

- [ ] **Step 3: Complete integration fixes and write owner runbooks**

  Resolve only failures exposed by the disposable acceptance test. Document dedicated broker/coordinator identities, protected groups/socket paths, separate Pi `/login`, provider allowlist/model selection, mandatory budget, offline worker guarantees, safe failure/recovery, and the explicit approval required for one live provider call. State plainly that the fixture provider/image is not a production coding setup and that subscription entitlement/billing must be verified by the operator.

- [ ] **Step 4: Run acceptance and complete regression verification**

  Run:
  ```bash
  bun test tests/factory-hosted-worker-acceptance.test.ts tests/factory-pi-network-acceptance.test.ts
  bun run verify:all
  ```

  Expected: PASS. Record skipped real-provider testing explicitly; do not perform it.

- [ ] **Step 5: Commit acceptance coverage and documentation**

  ```bash
  git add tests/factory-hosted-worker-acceptance.test.ts tests/fixtures/factory-hosted-worker tests/factory-pi-network-acceptance.test.ts docs/factory-pi-broker.md docs/factory-local-pilot.md README.md scripts/factory/eregion-factory-model-broker.service
  git commit -m "test(factory): verify hosted Pi workers in isolation"
  ```

## Self-review

- **Spec coverage:** Tasks 1 and 7 cover operator model/budget authority and readiness; Tasks 2–5 cover the credential-free broker/bridge, phase isolation, native Pi provider semantics, and no general egress; Task 6 covers pinning/revocation/recovery; Task 8 covers disposable acceptance and rollout. Offline preservation is regression-tested in Tasks 4, 6, and 8.
- **Step scan:** Every task starts red, defines the produced interface, implements one boundary, reruns its focused tests, and commits the independently reviewable result.
- **Type consistency:** `HostedWorkerProfile`/`HostedWorkerBudget` are pinned in Task 1; `PiTurnBinding`/`PhaseTurnLimits` feed the bridge in Task 2; `HostedPhaseRequest`/`HostedPhaseLease` feed sandbox and executor Tasks 3–5; Task 6 consumes those pinned lifecycle types.
- **Review focus:** Each listed high-risk condition has an owning task and explicit negative test step.
- **Proportion:** The plan decides interfaces, trust boundaries, tests, and integration order without transcribing implementation bodies.
