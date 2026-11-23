# Run a local Eregion Factory pilot

Use the stock coordinator: no custom service glue, GitHub clients, remote credentials, or publishing. This guide assumes Bun 1.4.0, Worktrunk with schema-2 JSON output, and rootless Podman on Linux. Use a dedicated unprivileged owner. Follow the [worker image contract](../README.md#register-a-fixture-or-project) and the checklist below before enrolling real repos.

## 1. Prepare a private pilot

- Make three separate factory clones: a frontend and backend in `pilot`, and Eregion in `eregion`. Each needs an existing local `refs/heads/main` and its own empty workspace root. Do not use the operator checkout. Keep the canonical absolute paths distinct and owner-only (`0700`); keep `config.json` (`0600`) outside those roots and the separate state directory. Git and Worktrunk hooks are disabled for jobs.
- Build or load a trusted worker image explicitly and pin its full local image ID. It contains the in-container Pi model setup, project toolchains, and owner-controlled test executables. For this example, install `verify` and `check-pair` under `/opt/eregion/factory-agent/bin/`. The latter must exercise the actual frontend/backend contract using the two candidate paths in `EREGION_CANDIDATES` and exit nonzero if the contract fails. It may start services on loopback **inside** its container; there is no outside network.
- Start an owner-operated host model server with JSON chat-completions support. Configure the full URL on **literal `127.0.0.1`** (HTTP or HTTPS), without URL credentials or query. Manager/review turns have no tools or proxy, and their inputs and output are bounded. Model IDs here are examples, not downloads. The coordinator cannot use the worker's model configuration, nor can the isolated worker call the host endpoint.
- Before enabling `localResources`, the enrolled Eregion base must already track `prompts/factory-planner-guidance.md` as a regular non-executable UTF-8 Markdown file (16 KiB max). This repository includes a starter. Leave `localResources` out if you only want proposal review.

Save this JSON, substituting paths, the dashboard secret (generate at least 32 random characters), model IDs, executable paths, and the local `sha256:` image ID:

```json
{
  "operatorId": "owner",
  "stateDir": "/home/factory/state",
  "dashboard": {"secret": "replace-with-a-long-random-operator-secret", "port": 4318},
  "sandbox": {
    "runner": "/usr/bin/podman",
    "image": "sha256:0000000000000000000000000000000000000000000000000000000000000000"
  },
  "model": "offline/worker",
  "management": {
    "endpoint": "http://127.0.0.1:8080/v1/chat/completions",
    "models": {"firstMate": "first-mate-local", "projectManager": "project-manager-local", "improvement": "review-local"},
    "timeoutMs": 30000
  },
  "repos": [
    {"projectId": "pilot", "repoId": "front", "clonePath": "/home/factory/front", "workspaceRoot": "/home/factory/front-work", "baseRef": "refs/heads/main", "worktrunkPolicy": "hooks-disabled", "qualityProfile": {"required": ["verify"], "commands": {"verify": "/opt/eregion/factory-agent/bin/verify"}, "timeoutMs": 60000}},
    {"projectId": "pilot", "repoId": "back", "clonePath": "/home/factory/back", "workspaceRoot": "/home/factory/back-work", "baseRef": "refs/heads/main", "worktrunkPolicy": "hooks-disabled", "qualityProfile": {"required": ["verify"], "commands": {"verify": "/opt/eregion/factory-agent/bin/verify"}, "timeoutMs": 60000}},
    {"projectId": "eregion", "repoId": "eregion", "clonePath": "/home/factory/eregion", "workspaceRoot": "/home/factory/eregion-work", "baseRef": "refs/heads/main", "worktrunkPolicy": "hooks-disabled", "qualityProfile": {"required": ["verify"], "commands": {"verify": "/opt/eregion/factory-agent/bin/verify"}, "timeoutMs": 60000}}
  ],
  "projects": [
    {
      "id": "pilot", "version": 1, "productContext": "Disposable frontend and backend", "goals": ["Preserve the client/server contract"],
      "repos": [{"id": "front"}, {"id": "back"}], "workflows": ["pbt-simple", "pbt-interactive"], "actions": ["create-branch", "add_one_retry"], "retryCeiling": 1,
      "integrationRecipes": [{"id": "pair", "version": 1, "scenario": "Frontend accepts the backend response", "repoIds": ["front", "back"], "executable": "/opt/eregion/factory-agent/bin/check-pair", "args": [], "timeoutMs": 15000}]
    },
    {
      "id": "eregion", "version": 1, "productContext": "Local Eregion improvement clone", "goals": ["Improve planner guidance under supervision"],
      "repos": [{"id": "eregion"}], "workflows": ["pbt-simple"], "actions": ["create-branch"]
    }
  ],
  "intent": {"version": 1, "standingPreferences": ["Ask before choosing a materially different delivery"], "priorities": {"pilot": 1, "eregion": 1}},
  "improvement": {
    "resources": {"eregion": ["prompts/factory-planner-guidance.md"]},
    "localResources": [{"ownerProjectId": "eregion", "resourceId": "prompts/factory-planner-guidance.md", "targetProjectId": "pilot", "minimumSample": 10}]
  }
}
```

## 2. Preflight, run and inspect

```bash
export EREGION_FACTORY_CONFIG="$HOME/.config/eregion-factory/config.json"
bun run factory -- doctor --config "$EREGION_FACTORY_CONFIG"
bun run factory -- serve --config "$EREGION_FACTORY_CONFIG"
```

`doctor` reports local image presence, rootless status, Worktrunk schema, capabilities, resource checks, and whether the enrolled endpoint responds. It reads the SQLite header for the schema and opens existing managed settings read-only to report active and staged revisions. If `walPending` is true, managed settings are read from the live WAL only when private SQLite sidecars already exist; repeat after an orderly stop if the snapshot is unavailable. It does not test model IDs, perform inference, migrate state, pull an image, or create any work. Check the reported prerequisites, not just the exit status. `serve` creates or migrates state. Expect **model-backed** management and improvement, and **disabled** ingress and release. If management is omitted, a chartered portfolio uses **legacy rule-based** triage; an unchartered legacy repo has management **disabled**.

1. Open the printed `http://127.0.0.1:…` URL and sign in. **Overview** puts **Operator attention** first when a decision is owed. **Review decision** opens the earliest-expiring request. The **Production line** groups current work by project, with a queue preview and a recent Activity rail. Its checkpoint labels come from stored state: a reserved job is **Starting**, and `1 / 2 repo jobs complete` does not mean the task is half done. Verification, a decision, or another blocker can still hold the outcome. An active sweep stops when observations are 60 seconds old, the tab is hidden, or the dashboard is reconnecting; check **Last recorded** rather than treating silence as a failure. Use the **Project** filter to narrow the board; the navigation count stays portfolio-wide. In **New task** select `pilot`, enter `front,back` under **Advanced options**, and describe a change with a cross-repo acceptance scenario. Submit a second task to `eregion`. A task with no workflow hint lets the manager propose an enrolled workflow. The coordinator enforces the charter, selected repos, dependencies, pinned recipe, at most two running jobs across the portfolio and at most one active task per project.
2. Open a task to see its status, due decisions and production line before repository jobs, evidence, and activity history. Worktree branches and hashes are under **Repository refs**. Use **Ask First Mate** and **Ask Project Manager** for task questions; they do not pause or resume work. Open **Decisions** or the task’s **Needs your decision** section for routed clarifications and permissions. **From** and **Via** identify the requester and routing path. Answer the exact checkpoint questions, and reopen a stale decision before submitting it again. Requests still with a manager do not count as yours. An approved retry applies to that request's task, scope and version once; it is not general tool permission. Deny a request rather than editing its scope.
3. When a linked pair passes, open **Integration output** from the task's packet to inspect the output, recipe version, exit status, and exact head/base revisions. The runner mounts scratch snapshots read-only; the worktrees and their Git history are not mounted. Use **Accept exact packet** or **Needs work**. Moving candidate files, base or recipe invalidates approval; a failed required integration produces a blocker, not an acceptable packet. Local review does not commit, merge, push, or release anything.
4. Under **Operations → Improvement review**, inspect review cadence and proposals. Operations also contains capabilities, external-source pause controls when enabled, canaries, and planner resources. A weekly review uses redacted summaries from the past 30 days. Approving a proposal enqueues a linked task; it does not change any planner. After owner-pinned checks and verification of the exact allowed Markdown change, a separate canary activation can appear once comparable baseline data are available. Only factory PBT on the named target project receives the pinned Markdown; other project prompts and already-started jobs do not change. A cohort below the minimum is **inconclusive**. Review required-gate pass rate, median duration, and escalations separately. Regression stops new affected PBT admissions; approve a separate restoration to the displayed known-good revision, or separately promote a measured non-regressing revision. All other resources are **Manual-only (not locally activatable)**. No candidate code, hooks, or policy are loaded as part of overlay activation.
5. Stop the coordinator with Ctrl-C (or send `SIGTERM` to the coordinator). Restart `serve` with the same config and state to see saved decisions and slots. Reopen the printed URL and sign in again. Stop is not cancellation. To request cancellation use `bun run factory -- cancel --task TASK_ID --config "$EREGION_FACTORY_CONFIG"`; an unverified exit retains the slot. The coordinator does not remove worktrees.

Stock local review uses the passing automated recipe, not screenshots or manual observations. Candidate snapshots currently require SHA-1 Git repositories and ordinary tracked files; symlinks, submodules, hardlinks, oversized trees and unsafe paths block the snapshot. New candidate content requires new verification.

Logs for successful closed runs normally expire after 14 days, failures/cancellations after 30 days, with a 512 MiB cap on tracked raw files. Holds and pending evidence take precedence. Compact outcomes use a separate 180-day telemetry policy. Download needed integration evidence via the authenticated packet link while retained; source, branches and worktrees are outside this sweep.

## Optional Pi-backed management, hosted just-build workers and idle setup

See [Factory Pi broker](factory-pi-broker.md) for a zero-project configuration, separately owned broker service, Pi login, allowlist, hosted `b` Builder and Get-Docs budgets, and recovery. Opening the dashboard never invokes a provider. The broker is optional: existing loopback management and offline worker images still work. Broker enrollment does not enable Internet access for project code, reviewers, testers or verification, and no provider credentials are mounted into workers. Approve provider data disclosure and billing before a disposable live task.

## Supervised coordinator service (Phase 04)

Run the factory under a dedicated, unprivileged Linux account. Do not install the unit into an interactive Pi account, run it as root, or point it at a shared state root. The coordinator retains the existing foreground `serve` command for diagnosis and deliberate manual operation **only after the service is stopped**.

1. Install the Eregion checkout under the dedicated account at `$HOME/.local/share/eregion`, create `$HOME/.config/eregion-factory/config.json` with mode `0600`, and create all configured state, clone, and workspace roots with mode `0700`. Keep the selected state root and installation private to that account.
2. Install Bun at `$HOME/.bun/bin/bun` and make Worktrunk available on the unit's `PATH`. As the dedicated account, run `bun run factory -- doctor --config "$EREGION_FACTORY_CONFIG"`. Check the rootless runner and pinned local image before enabling. The service neither pulls images nor depends on an interactive Pi session.
3. Copy `scripts/factory/eregion-factory.service` to `$HOME/.config/systemd/user/eregion-factory.service`. Adjust the fixed executable and checkout paths during OS-owner bootstrap if needed. Do not add shell snippets, arbitrary unit arguments, or credentials. As the dedicated account run `systemctl --user daemon-reload` and `systemctl --user enable --now eregion-factory.service`. To start at boot without login, have the OS owner run `loginctl enable-linger FACTORY_USER`.
4. Inspect `systemctl --user status eregion-factory.service`, `journalctl --user-unit eregion-factory.service`, or `bun run factory -- service-status --config "$EREGION_FACTORY_CONFIG"`. Service status reports ownership, health, last start, maintenance blockers and active/staged revisions separately from browser connectivity. Loading Pi or opening the dashboard never starts the daemon; closing the browser never stops it.

Both `serve` and `serve-supervised` take private Linux locks on the installation and selected state root before opening SQLite. A second writer is rejected; online CLI submit, cancel and resolve use authenticated loopback control. Kernel locks release on exit, but uncertain worker or broker operations remain fenced until positively reconciled. Never delete a lock merely because the browser disconnected.

### Apply staged settings or pause admissions

Review the staged settings, then select **Schedules → Drain and apply staged revision**, or use `bun run factory -- service-apply --revision ACTIVE --staged STAGED --config "$EREGION_FACTORY_CONFIG"`. Supervised mode drains admitted operations, leaves queued work and parked decisions in place, and tries the candidate while frozen. A failed bind or startup returns to the known-good revision; inspect Settings and `service-status` before retrying. For a successful secret or port change, sign in again with the new details. Keep the protected CLI available independently of the dashboard.

For a deliberate checkpoint use `maintenance-drain --operation ID`, then `maintenance-freeze --operation ID`, with the same `--config`. Check the status until blockers settle. `maintenance-resume --operation ID` takes the same ID and will not clear another operation's fence. Withheld HTTP writes may be retried after resume. After a crash during apply, check the active revision and operation ID before resuming or explicitly retrying; the coordinator does not silently clear an interrupted freeze. Do not remove an unresolved container or provider receipt to force a freeze. If exit or external effects cannot be confirmed, preserve the state and use owner-led recovery.

State-root changes require a new private root. The service copies the checkpointed SQLite state, verifies the copy and recorded worktrees/checkpoints, then publishes a private `<config>.state-root.json` selection only if the candidate starts. The prior database stays frozen for recovery. Relocation rejects unknown processes, existing destinations and state-root-bound files or artifacts; it does not rewrite or discard evidence. Keep the selection file with the original config in backups, preserve both roots after an interruption, and do not run against a retired root by editing the config or removing the selection.

### Recurring tasks

Open **Schedules** to create or edit a task brief and preview its next UTC dates. Use five numeric cron fields (minute, hour, day of month, month, day of week; `0` or `7` is Sunday). For example, `0 9 * * 1-5` means 09:00 UTC on weekdays. Choose an enrolled project and one repo; the workflow hint is optional. First Mate can also manage schedules in chat for explicitly delegated projects. Inspect the resulting schedule before relying on it.

Missed minutes are skipped, not replayed. A prior task waiting on a decision or review is still nonterminal and blocks another start from the same schedule. The schedule shows the next UTC run, last start, skip reason, and links to task timelines. Pause or archive stops future starts without cancelling existing work. Edits and resumes do not replay old minutes. Scheduling does not grant a tool permission, waive review, or authorize a release.

## Self-updates (disposable acceptance only by default)

The first start of a Phase 05 coordinator upgrades a Phase 04 database from schema 23 to 26 even when self-updates are not enrolled. Before restarting a Phase 04 installation on Phase 05, stop the coordinator and preserve a verified SQLite backup and the matching configuration. Phase 04 will not open the migrated database. A Git rollback alone is not a database rollback; do not restore the backup over a database that has accepted new work without first reconciling that work.

Ordinary Eregion work does not carry installation authority. With an enrolled updater and one matching Eregion verification recipe, **Start self-update from this brief** targets a named installation and its currently selected local source commit. The exact verified commit is archived as inert regular files; the factory does not run candidate build hooks, fetch packages, push refs, or swap worker images. The owner pins Bun and the local dependencies for both probation and the running release. Changes to the packaging/dependency contract, worker protocol, database schema, or updater trust root require a separate owner upgrade in this implementation.

The **Updates** page shows whether installation is available. Approve the exact versioned decision once; closing the browser does not cancel it. The updater rechecks scope, package digest, and base, then waits for protected work to settle. Queued work and pending decisions do not block a drain. An operator can withdraw an operation while it is queued or safely deferred. An independently retained history shows the approving identity, evidence, and disposition.

The optional owner updater entry point is `scripts/factory/eregion-factory-updater.ts`. It is **not** started by the stock Phase 04 unit. The owner enrollment (held outside coordinator or worktree write authority) supplies one installation, an owner-owned private journal and versioned storage, a pinned rootless Podman probation image with Bun and its pre-staged dependencies, and an `OwnerCoordinatorControl` adapter for the host service manager. The adapter must prove a stopped writer, map each immutable release/state/config selection, preserve old artifact and checkpoint paths, and start the selected writer with the fence still in force. It is not safe to point the updater at a service that the enrolled adapter cannot independently control. The updater and normal coordinator require separate service identities; the host must supply the privileged file/service handoff without making their private roots writable to one another. Do not install the updater or its enrollment from a proposed worktree.

Probation runs in a sealed container: no network, production configuration, host credentials, journal, or recovery copy. It starts the exact coordinator against a disposable SQLite copy with settings credentials removed, checks that its external HTTP mutation path is fenced, then exits. The owner checks the schema, integrity, and preserved work identities and promotes a separate pristine checkpoint copy. A probation failure leaves the previous release and state selected.

### Recovery when neither writer starts

Stop both writers and the updater through the owner service manager. Preserve the selection file, journal, package cache, every referenced checkpoint, and the current state directory before any manual recovery. Inspect the journal operation status and compare its `previous` and `selection` to the actual owner-controlled pointer. For an interrupted uncommitted switch, verify the checkpoint digest and select the previous exact release/config/state while offline, then start it fenced and resume only that operation. If the journal records an installed release that may have accepted work, do **not** restore an earlier database over it; recover forward, or reconcile the newer state first. If pointer, journal or work identity is ambiguous, keep admissions closed. Do not delete locks or evidence to force a restart.

### Optional First Mate display copy

`delegation.quickFix` is off by default. Only after proving human install and rollback in a disposable instance, the operator may set one project and installation with `category: "display-copy"` and bounded `maxStarts`/`maxInstalls` in Settings. The policy is versioned; a changed active settings revision invalidates pending delegated authority. First Mate cannot edit the setting. The independent updater compares every packaged path and executable bit; the sole eligible change is a plain-text value edit in `extensions/eregion/factory/dashboard-display-copy.json`. Changes to markup, links, keys, other files, policy or executable content require operator attention. Delegated success requires no second approval and remains visible in history.

For the disposable test, build a local, network-disabled image from an already-present base with the pinned Bun executable at `/usr/local/bin/bun` and the locally installed runtime dependencies at `/node_modules`. Set `EREGION_FACTORY_UPDATE_TEST_IMAGE` to the full `sha256:` image ID and run `bun test tests/factory-update-disposable.test.ts`. The test creates its own SQLite state, control endpoints and releases; it does not use the operator's factory. Its worker transport and accepted review evidence are fixtures; the admission fence, dashboard approval, exact package, local handoff, SQLite copy, rootless Podman probation and rollback are exercised for real.

## First Mate chat and exact local review

Open **First Mate chat** on the dashboard and create a topic for each change. Describe the request there; First Mate can hand the topic to its Project Manager without making you repeat the brief. Discussion alone never queues work. Review the current brief's project, exact repository IDs, request, acceptance criteria, and optional workflow. Correct the scope with **Draft or edit brief** if necessary, then select **Start task from brief**. Superseded briefs cannot start work. Ordinary starts do not ask for another approval; clarifications, permissions, and opted-in design sign-off still do.

Enroll exactly one trusted, versioned `integrationRecipes` entry for each exact repository set you intend to start from chat. A one-repo recipe uses the same schema as the `pair` recipe above, with a single `repoIds` entry and an executable that checks that candidate. Start is blocked if there is no unique matching recipe. Correct the enrollment before first import, or stage a reviewed correction in Settings for supervised application. Once it is active, save a new brief version before retrying. Chat plans run the selected repository jobs independently; use the existing PM-led task intake for custom repository dependencies. If model-backed management or local review is unavailable, continue to use **New task** or the CLI.

Open **Task activity** from a topic to see scoped roles, workflow stages and redacted excerpts. The activity view can be narrowed to one repo or paged from the beginning. It marks output that was truncated or expired; it never substitutes that output for review evidence. After closing and reopening the browser, sign in and return to your topics. The conversation retains its decision links and links to the exact review packet. A passing recipe means the configured check passed for those candidate revisions; inspect the actual changes and test evidence against the brief's product criteria before approving. Reviews still do not merge, publish, or deploy.

## Managed projects and private runnable previews

To opt in, create a new, empty private directory (for example `install -d -m 0700 "$HOME/factory/managed"`). Use its canonical absolute path. It must be separate from existing clones, workspace roots, state, and configuration. For a new installation, add this to the private configuration before first import. For an existing installation, stage the corresponding entries in Settings:

```json
"localProjects": {
  "managedRoot": "/home/factory/managed",
  "previewPort": 4321,
  "previewProjects": []
}
```

- `managedRoot` enables **Create project and start** with the single supported recipe, `static-web-v1`. Omit it for previews of existing projects only. `previewProjects` is an opt-in list of existing project IDs; each must have a single compatible repository and passing exact-candidate verification. Managed projects enable the preview automatically. `previewPort` defaults to `4321`; `0` picks an available port.
- Install the owner-reviewed `check-static-web` executable at `/opt/eregion/factory-agent/bin/check-static-web` in the worker/toolchain image and update the pinned local image ID. [The reference implementation](../tests/fixtures/factory-local/check-static-web.mjs) defines the protocol: `--scaffold` emits the fixed seed manifest with no mounts; no arguments checks the local worker checkout (or exact candidate provided in `EREGION_CANDIDATES`); `--preview-bundle` emits the bounded asset bundle from the sole read-only candidate. Keep its runtime installed in the pinned image. Never use the deterministic fixture worker as a production worker. The coordinator does not download a toolchain or execute project scripts on the host.
- In a new chat topic, ask First Mate to draft a **new static web app**, or use **Draft a new project**. Check the goals and product criteria, choose `static-web-v1`, enter a new slug, then select **Create project and start**. The coordinator reserves that slug, scaffolds and verifies the local base, enrolls it, and starts a normal task. The topic records progress and links to the task. Existing directories and project IDs are never adopted. A blocked request shows its reason; correct the configuration or choose an unused slug in a new topic instead of removing an existing directory.
- Put `index.html` and local assets in `public/`. The recipe allows HTML, CSS, external JavaScript files, raster images and WOFF2 fonts, up to 128 KiB total. No server, npm install, CDN, remote fetch, inline script or form submission. The review packet must pass its required checks before the preview can be prepared, even while the browser is closed. A passing check does not certify the product criteria.
- From the exact packet select **Open preview**. It opens a separate tab at `http://p-<preview-id>.localhost:<previewPort>` on the factory host. Use a local browser with `*.localhost` loopback resolution, not a remote dashboard tunnel or proxy. The one-use launch grant lasts 60 seconds and is exchanged for a preview-only cookie. Dashboard credentials and administration remain on `127.0.0.1`. Preview tabs have no opener; the preview cannot embed or call the dashboard. Passive design previews remain separate.
- At most two previews can be open. A preview stops after 30 minutes without asset requests by default, after a two-hour maximum session, when explicitly stopped, or when the coordinator stops. **Reopen preview** reuses retained bytes only while the exact packet and evidence remain current. A changed candidate, missing evidence or changed pinned toolchain requires a current packet and eligible artifact. The preview is not verification, and neither opening nor accepting it merges, pushes or deploys.

### Effective settings and agent profiles

- Sign in to the loopback dashboard and open **Settings**. Each entry shows its scope, effective value, source, and apply mode. Structured settings such as charters, repo enrollments, and recipes are edited as JSON. Use **Edit an atomic settings batch** for coupled values (for example, when enrolling a management endpoint and its models together). A stale form cannot overwrite a newer revision; review the current value before resubmitting. A second staged edit must explicitly replace the displayed pending stage.
- Live preview limits take effect in the foreground instance; retention applies to subsequent sweeps. The worker model setting applies to new jobs. Host bindings, identity, listeners, managed roots, and secret replacement are staged, not applied, by foreground `serve`. The pending operation records which active revision it was based on. Consequential changes wait for a supervisor and an independent recovery path. Do not restart or edit the legacy JSON expecting a staged operation to activate.
- The dashboard secret and signing secrets are write/rotate only. Release credentials remain in a private owner-managed file outside state and worker roots; Settings can stage a replacement **reference**, not reveal tokens. Grouped source settings show public routing only. The secret vault and the SQLite backup that contains it must stay private. Do not paste credentials into prompts, chat, or general configuration values.
- Open **Agents** and choose the portfolio or an enrolled project. The catalogue shows the system guidance, ordered packaged skills, model, tool policy, scopes, and revisions for each role. First Mate can edit an enrolled PM profile within its project delegation; a PM can edit workflow profiles in its own project. `delegation.firstMateProjects` can narrow First Mate's default portfolio scope for settings and grant requests. Worker/profile changes affect new jobs; resumed jobs retain their original pins.
- For worker customisation, enroll an owner-reviewed image that contains the invocation-v1 worker entry, worker extension, agent resources, and selected packaged skills under `/opt/eregion`. Set `org.eregion.factory-profile-protocol=1` **only** on images implementing that contract, and pin the full local image ID. Legacy images remain runnable; their catalogue entries are read-only. The coordinator can show the release's expected defaults for a legacy image, but cannot attest to custom resources baked into it. An enabled packaged skill whose installed digest differs makes that phase fail closed.
- Ask First Mate in chat to prepare a scoped worker tool grant, or use **Request grant** on the agent card. Inspect the exact requester, project, profile, tool and before/after policy in **Decisions**; only **Confirm exact grant** in the authenticated inbox authorises it. Chat approval, CLI `resolve`, an ordinary JSON decision, and stale or expired forms do not grant anything. **Revoke** denies new uses at admission and cancels affected pinned jobs; in-flight revocation is reported as fencing until worker exit is verified. A shell-capable role is not read-only just because file-editing tools are absent; the container and brokers remain the side-effect boundary.

### Upgrading or recovering an existing pilot

1. Stop the coordinator cleanly, verify workers are accounted for, and take a private backup of the whole state directory (including SQLite, retained artifacts and enrollment records) and the installation config. Keep that backup with the previous coordinator and worker image revisions. Do not move enrolled checkouts or worktree roots as part of the upgrade.
2. Run `doctor` before `serve`. It inspects the supported schema and, once imported, the active and staged settings metadata without migrating. The first writable open upgrades earlier state to schema 21. The first settings import is idempotent: it records the last known-good import as a recovery revision, keeps the existing enrolled project/worker IDs, and does not resubmit tasks or regenerate preview evidence.
3. The owner-selected `--config` (or `EREGION_FACTORY_CONFIG`) and state root are bootstrap inputs. After import, the active revision supplies runtime settings and package defaults fill unset fields. Conflicting legacy values are reported, not silently applied. Foreground `serve` keeps using active identity, listener, and state even after a pending service change is saved.
4. If you need emergency offline rollback, first stop the coordinator and verify its workers are stopped or fenced. Preserve the current state for diagnosis, restore the private state/config backup at its original paths, and use the matching coordinator and pinned image. An older coordinator cannot open upgraded SQLite state. Run `doctor` and confirm access before restarting ordinary work. Installation, file ownership, backups, and offline relocation remain OS-owner operations.

## Disposable smoke (no Git remote)

Use an already-present Node 22.19+ image (shell, Git and curl available), then run from the Eregion checkout:

```bash
base=$(podman image inspect --format '{{.Id}}' LOCAL_NODE_IMAGE)
podman build --pull=never --network=none --build-arg NODE_IMAGE="$base" \
  --iidfile /tmp/eregion-local-smoke.iid \
  --file tests/fixtures/factory-local/Containerfile tests/fixtures/factory-local
id=$(< /tmp/eregion-local-smoke.iid)
EREGION_FACTORY_SMOKE_IMAGE="sha256:${id#sha256:}" bun test tests/factory-turnkey-serve.test.ts
```

To also exercise First Mate chat in a disposable headless Firefox profile, export `EREGION_FACTORY_SMOKE_BROWSER=/usr/bin/firefox` before running the same test command. The chat smoke covers a one-repo recipe and a linked recipe, parallel progress behind an explicit fixture barrier, closing and reopening the browser before review, and restarting the coordinator with a pending clarification. Without the browser variable, the chat smoke uses the authenticated HTTP API and does not verify browser behavior.

For the managed-project and interactive-preview smoke, run:

```bash
EREGION_FACTORY_SMOKE_IMAGE="sha256:${id#sha256:}" \
EREGION_FACTORY_SMOKE_BROWSER=/usr/bin/firefox \
  bun test tests/factory-phase-02-smoke.test.ts
```

This verifies live enrollment beside an already running job, browser closure before automated review and artifact preparation, exact static JavaScript interaction, preview restart and stale-candidate rejection. It uses `static-web-v1` and a separate single-repo `contract` recipe; both are pinned in the local fixture image.

For the Phase 03 migration check, add `EREGION_FACTORY_PHASE03_BASELINE_CLI=/absolute/path/to/phase-02-checkout/extensions/eregion/factory/cli.ts` to the managed-project smoke command. The baseline must be the Phase 02 coordinator with its dependencies installed. The test captures schema 18 state before opening it with Phase 03, then exercises the Settings and Decisions forms in Firefox, checks the new PM prompt sent to the fixture model, and verifies the pinned grant and worker fencing in rootless Podman. Set `EREGION_FACTORY_KEEP_UPGRADE_FIXTURE=1` to retain the private disposable state and pre-migration snapshot at the printed path.

The test starts the documented stock CLI and drives the same authenticated form endpoints as the browser. It provisions disposable local Git repos and uses real Worktrunk and Podman. The labelled image substitutes a deterministic worker; the test hosts a fixture chat-completions server and seeds only disposable baseline measurements. Do not deploy this fixture image as a production worker.

### Dashboard review scenes

```bash
bun tests/fixtures/factory-dashboard-ui/preview.ts busy
```

Sign in with the printed **fixture-only secret**. Open **First Mate chat → Invoice exports** to inspect the fixture handoff, versioned brief, and start control. Restart with `working` (no decisions owed), `waiting`, `idle` (completed history and a backlog), `fresh`, `disconnected`, or `stale` instead of `busy` to replay those states. The fixture uses loopback and in-memory data; it never opens your factory state directory or calls a forge.

To replay live changes, set `origin` and `secret` to the two printed values and run one command at a time while the browser is open:

```bash
cue() { curl -fsS -X POST -H "Origin: $origin" -H "X-Fixture-Secret: $secret" "$origin/fixture/$1"; }
cue milestone   # reserved → worker started on Atlas / api
cue decision    # new export-rounding decision
cue complete    # Harbour's repository job and task complete
cue expire      # invoice request expires; an open draft is retained but cannot submit
cue offline     # keep the last rendered snapshot and pause activity motion
cue recover     # resynchronise without replaying missed motion
```

### Verification record

Verified with Bun 1.4.0, Worktrunk 0.80.0 (schema 2), and rootless Podman 6.1.4. The command above passed all four tests. The JSON example also passed stock `doctor` with disposable paths, a local image ID, and a fixture endpoint; preflight left the state directory absent.

| Check | Observed result |
| --- | --- |
| Manager routing and restart | Both manager models answered. An ambiguous job reached the operator through both managers while the other project completed. Restart preserved the checkpoint and exact run; the repeated answer was idempotent. One scoped retry launched a fresh attempt; the denied retry did not. |
| Exact local review | Separate Worktrunk worktrees produced a passing frontend/backend packet with readable integration output. A broken pair was blocked, and a moved candidate's old approval returned a conflict. No Git remote was configured. |
| Supervised improvement | The improvement model produced one inbox proposal; repeated approval produced one linked task and no activation. Separate activation changed the pilot input only. One sample was inconclusive; nine passes and one failure against a ten-pass baseline stopped further canary admissions. A separate rollback approval restored the known-good input and unblocked the waiting job. |
| Browser | A separate headless Firefox check confirmed sign-in, HTML submission and detail navigation, live manager replies, and a clarification answered through the form before the job resumed. |

This evidence exercises the stock coordinator, real browser controls, and real local isolation with fixtures. It does not attest to the quality of a production model or image.

**Chat-to-review verification (schema 16):** The Worktrunk implementation based on `a3e3fb8` passed the real-runtime smoke separately from `bun run verify:all`. The six smoke tests used Bun 1.4.0, Worktrunk 0.80.0 (schema 2), rootless Podman 6.1.4, headless Firefox 154.0.1, and disposable single-repo and linked-repo `contract` recipes v1. The browser saw both projects' live stages before the fixture barrier opened, then recovered both exact packet links on reopening. Another task ran while review was pending; restarting `serve` with a pending clarification preserved the decision and work run. Non-chat intake and exact approval still worked, with no merge or publication. No production model, repo, or service was used.

**Managed projects and preview verification (schema 18):** The `static-web-v1` smoke used an offline-built fixture image (`sha256:56efb179c0fdd198060a2168bef6711623a66fdf4a7dd982fea415623f4e520a`), Bun 1.4.0, Worktrunk 0.80.0, rootless Podman 6.1.4 and Firefox 154.0.1. First Mate drafted a brief without starting work; the operator submitted the browser form. A new project and an unrelated existing project both ran, and the coordinator produced the verified bundle after the chat tab closed. The review form opened a no-opener preview tab, its local button worked, and CSP blocked a credentialed fetch to the dashboard. Reopening after coordinator restart served the same candidate; moving the worktree invalidated the packet. No remote, publication, deployment, or host fallback was involved.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Worker model missing | Check the **in-image** `/opt/eregion/factory-agent/models.json`, `model` ID, and if needed the packaged in-container loopback model launcher. A reachable coordinator endpoint does not help this worker. Do not pass through host credentials or the runner socket. |
| Invalid coordinator endpoint or manager unavailable | Use the full HTTP(S) URL on literal `127.0.0.1`. Check `doctor`, timeout, allowed model IDs, and JSON reply shape. Do not configure a redirect or proxy. |
| Integration blocked | Check the enrolled repository set, dependencies and exact scenario/recipe binding. Check the task's blocker. A failed run has no packet; the owner can inspect retained `integration.log` files under the private `stateDir/verification/` directory. Repair the change or submit a new task with the correct enrolled recipe; a failing gate cannot be waived by accepting an old packet. |
| Worker fenced | Inspect the recorded container with the same unprivileged runner owner (`podman container inspect …`). Do not remove it or the worktree before finalisation; prove the worker exited before expecting the slot to reopen. |
| Decision denied or stale | Reload and check the assignee, expiry, task/job scope, and current version. For exact review or resource approval, verify the candidate, base and recipe/revision still match. A denied decision is not an error to bypass; request new authorisation only for new work or evidence. |
