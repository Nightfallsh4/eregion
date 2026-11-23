# Hosted Pi coding workers for the Eregion Factory — design

**Status:** Implemented and verified with disposable fake providers; live-provider acceptance requires separate operator approval.

**Date:** 2026-11-23

## Intent

The operator wants queued, isolated Eregion Factory jobs to perform real repository work with Pi-supported hosted models authenticated through Pi, including models available through their existing provider subscription. The result must retain the factory's queue, worktree, verification, review, decision, cancellation, audit, and recovery controls; it must not silently become an unrestricted remote-agent runner.

The factory currently has a dedicated Pi broker for First Mate, Project Manager, and improvement-management turns. It has a rootless Podman worker for coding work, but that worker has `--network=none` and only supports a model configured inside its pinned image. This design extends the broker path to coding phases without putting provider credentials, a Pi agent directory, the broker administration socket, or general Internet access in project-controlled containers.

## Agreed outcomes

- A disposable repository can be enrolled and receive a real hosted-Pi coding task through the ordinary factory queue.
- A task may use the allowed Pi provider/model selected by the operator for its factory role. It performs ordinary file/tool work inside its assigned worktree, then reaches the existing pinned verification and review flow.
- The operator signs into Pi separately for the factory broker. They may authenticate the same provider account they use interactively, subject to that provider's entitlement, quota, and terms, but the factory never copies or mounts interactive Pi `auth.json`, environment variables, sessions, or OAuth refresh tokens.
- Existing offline image-model workers remain supported and remain the default when no hosted worker model is explicitly enrolled.

## Non-goals

This delivery does **not** grant workers general outbound Internet access, provider API keys, arbitrary HTTP proxies, host networking, a Podman socket, package installation, source-control publishing, deployment, or access to the operator's interactive Pi files.

Public documentation browsing and network-enabled reviewer/tester phases are separate future capabilities. Their egress policy and public/private-address enforcement are not prerequisites for hosted model calls through the local broker. Trusted offline verification, integration recipes, preview serving, self-update probation, and unrelated jobs remain offline.

This delivery does not claim that every provider subscription permits unattended broker use. The dashboard must surface provider rejection, missing login, unavailable models, and quota/entitlement failures without falling back to a different model or credential.

## Trust model

### Identities and protected state

1. **Factory coordinator account** owns its private configuration, SQLite state, clone/worktree roots, and rootless Podman runtime.
2. **Factory Pi broker account** is a distinct unprivileged Linux identity. It owns a private Pi agent directory and a protected broker administration socket. The operator performs Pi's supported login as this identity, using a fresh browser/device login if necessary. Credential creation and entry occur outside the dashboard and are never pasted into factory configuration, prompts, or logs.
3. **Factory phase containers** are untrusted with respect to provider credentials and other jobs. They may read/write only their assigned worktree according to the existing workflow role policy and use only a phase-specific model bridge while that exact phase is live.
4. **Project code and agent tool output** are untrusted input. They cannot choose provider/model, change worker or broker settings, issue capabilities, invoke another phase, enumerate broker inventory, or gain egress.

A provider request necessarily transmits the phase's Pi context—prompts, permitted tool schemas, and resulting tool messages—to the selected hosted provider. This is visible in the operator documentation and is the explicit trade-off for hosted coding. Provider credentials themselves never cross the broker boundary.

### Model authority

Only authenticated operator settings choose the allowed provider/model set, per-role defaults, and a required hosted-worker budget. Before hosted admission is ready, the operator must set bounded maximum turns, phase duration, input/output tokens, concurrent turns, and a cost ceiling where the selected Pi model reports cost. Missing cost metadata never disables the other limits or creates an unlimited path. A concrete `provider/model`, budget revision, policy revision, profile revision, task, job, attempt, role, phase, expiry, and nonce are pinned before a phase begins. A task, agent, project file, dashboard chat, or model response cannot widen that binding. Existing jobs retain their pin; a changed selection applies only to a clearly displayed new attempt.

No fallback provider, model, local model, ambient API key, or `models.json` credential is permitted after an authentication, quota, refresh, or provider failure.

## Architecture

### 1. Dedicated Pi broker service

Retain and extend the existing `eregion-factory-model-broker` service. It uses the pinned Pi SDK/provider registry and Pi-native authentication APIs, not hand-written OpenAI, Anthropic, OAuth, or token-refresh clients. The service exposes redacted inventory, native Pi streaming events, cancellation, and bounded errors over its private Unix administration socket.

The broker enrollment contains only:

- a factory installation ID;
- the protected Unix socket path;
- the broker-owned Pi agent directory;
- explicit provider/model allowlist; and
- explicit Pi authentication mode for each provider.

It does not contain secrets. Inventory does not make a completion or refresh a credential. The broker preserves Pi's tool-call, signature, usage, cancellation, and stream semantics rather than reducing turns to an OpenAI-style text shim.

### 2. Coordinator-issued phase authority

The coordinator creates an immutable `PiTurnBinding` for every hosted coding phase. It asks the broker to issue a short-lived single-use internal capability and records only redacted binding/audit metadata. The capability is never written to the task checkout, worker invocation, phase environment, process arguments, standard output, activity stream, or durable job log.

The coordinator verifies the project's charter, pinned workflow, selected profile, model allowlist, current policy/profile revisions, task/job/attempt identity, and non-revoked status before issuing authority. It also enforces bounded turn duration, active-turn count, request/stream sizes, and phase-level token/usage limits. Usage and provider/model identifiers may be audited; raw prompts, responses, headers, credentials, and provider diagnostics may not be retained by default.

### 3. Per-phase model bridge and sandbox

The present job container starts multiple workflow roles as child processes. A shared container cannot establish role isolation merely by handing different processes bearer tokens. Hosted mode therefore changes the worker execution boundary:

- The coordinator schedules workflow control and each agent phase as independently identified, verifiably created phase processes/containers.
- Each hosted phase receives a fresh container with its exact role, pinned resources, tool policy, worktree binding, session/checkpoint location, and a private phase-model bridge endpoint. It never receives the broker administration socket or capability token.
- The owner-controlled bridge holds the capability in memory and forwards only validated native Pi contexts for its one binding to the broker. It accepts no inventory, settings, issue, revoke, arbitrary-destination, or cross-phase operation.
- A phase may make model turns only within its own time, request, concurrency, and usage budget. Project code may influence its own phase input, but cannot call another task/role/attempt, alter the selected model, obtain credentials, or retain access after phase exit.
- The coordinator verifies the effective Podman specification and mounts before execution. Hosted phase containers retain `--network=none`, read-only root filesystem, no added capabilities, private namespaces, no host runtime socket, and the existing bounded writable worktree/attempt mounts. The only additional mount is the narrowly scoped bridge endpoint required for that phase.

The implementation may introduce a trusted host-side phase launcher/controller protocol because an untrusted worker must not receive a Podman socket merely to start the next phase. That protocol is coordinator-owned, validates the fixed factory workflow graph, persists exact handoff/checkpoint state, and fails closed on malformed requests. It must not accept a candidate-supplied executable path, role, image, model, mount, or socket path.

Offline verification and integration recipes run without the bridge in their current offline isolation profile.

### 4. Workflow and dashboard behaviour

Hosted model selection and its required budget become operator-controlled worker-profile capabilities alongside existing management model selection. The Agent/Settings dashboard shows the effective provider/model, budget/profile/policy revisions, readiness (`ready`, `budget-required`, `not-authenticated`, `model-unavailable`, `broker-unavailable`, or `offline-image-model`), and whether a change affects only new attempts. It never displays secrets.

A missing or failed hosted provider blocks only the affected job/phase with an actionable status. It does not destroy a worktree, replay a completed phase, or consume another project’s slot. Broker restart, capability expiry, revocation, coordinator restart, cancellation, or uncertain phase exit fence the job until its process identity and checkpoint can be reconciled. Retry requires a new coordinator-issued attempt binding; it does not reuse an old capability.

Revoking a hosted worker model/profile while a phase is active revokes its broker capability, closes the bridge, requests phase termination, and leaves the slot fenced until verified exit. Queued jobs are prevented from starting under the revoked binding.

## Required verification

Implementation is test-first and uses disposable repositories, a fake Pi provider, fake protected credentials, rootless Podman, and separate temporary coordinator/broker identities. No actual provider call, Pi login, existing factory configuration, real project, or service installation is used during automated tests.

Focused tests must prove at least:

1. the broker preserves native Pi text, tool calls, signatures, usage, cancellation, and bounded failures;
2. provider credentials and broker administration paths are absent from worker mounts, environment, arguments, output, activity, task state, and logs;
3. forged, expired, replayed, cross-task, cross-role, cross-attempt, model-substituted, and post-restart capabilities are rejected before provider work;
4. a real disposable hosted worker phase performs a permitted edit/test workflow, while its builder remains unable to reach arbitrary network destinations or host/private services;
5. separate phase containers cannot use each other's bridge or authority;
6. cancellation, broker disconnect, credential rotation, operator revocation, coordinator restart, and uncertain container exit stop access and preserve exact task/worktree/checkpoint recovery semantics;
7. legacy offline workers, offline verification, review packets, dashboard origin checks, and no-project bootstrap keep their existing behaviour.

Before the feature is accepted, run the focused factory suites, rootless Podman disposable acceptance, and `bun run verify:all`. Record the pinned Pi SDK version, worker image digest, broker/service identity assumptions, test fixtures, and skipped gates.

## Operator rollout

1. Build and pass the disposable fake-provider acceptance suite.
2. Create a dedicated, private factory broker account, agent directory, enrollment, socket directory, and service configuration. Do not reuse or copy the interactive Pi directory.
3. The operator logs into Pi as the broker identity and explicitly selects an allowlisted model and hosted-worker budget in the dashboard. Review provider terms, quota, and possible billing before any call.
4. With separate explicit approval, submit one bounded disposable factory task using the selected model. Report only provider/model, applicable budget, outcome, and safe diagnostics; do not preserve credentials or raw provider payloads.
5. Keep real projects and unattended service enablement out of this first live-provider test. Enrol them only after the test and deployment profile are separately approved.

## Acceptance criteria

The feature is complete only when a hosted Pi model, authenticated through the dedicated broker identity, performs actual code work in a disposable factory repository via the normal queued task path and reaches the existing verification/review outcome; no provider secret or interactive Pi state enters a worker; attempted authority escape fails closed; revocation/restart/cancellation preserve fencing and evidence; and the factory continues to support its original offline mode.
