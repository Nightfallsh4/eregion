# Eregion Software Factory — pilot runbook

## Phase 6: standalone Factory Floor

From the Eregion checkout:

```sh
bun install --frozen-lockfile
(cd apps/esf && bun install --frozen-lockfile && bun run build)
```

From a disposable multi-repo project in Pi, run `/esf-setup` and open the printed pairing link. Enrol the web and API repos on clean local targets using the Phase 4 profile and integration scenario below. Keep **Review first** enabled for the first pass.

If this project already runs ESF from a different Eregion checkout or an old Node installation, let active work settle, then run `/esf-setup --reconfigure` once from Pi with the new checkout's extension loaded. It stops and replaces the generated user service (saving its old file as `.service.previous`) without changing the project registration, address, or task history. Plain `/esf-setup` thereafter reuses the installed runtime; launching Pi from a different checkout does not silently switch the service. ESF does not overwrite hand-edited unit files.

1. Assign one cross-repo change through **Project Manager**. On **Overview → Waiting for you**, open **See other requests** and act on a later request first. Check the parent task links on the launch queue and Workflows page. Approve any necessary scoped permission and the required checks separately.
2. Watch both runs, inspect the pinned integration verdict, and open and restart the preview. Verify both local target revisions before relying on **Done**. Reopen the completion summary from its task link. Repeat with a project-local workflow as described in Phase 5. Restart the user unit while a decision is pending and confirm the same run and decision remain available.
3. Drag the Project Manager drawer from its left edge. Test keyboard resizing (Left/Right; Shift for larger steps; Home/End for bounds), **Reset width**, and Escape. Navigate while drafting and verify the draft stays put while the context changes. Enable your system's reduced-motion preference and confirm that approval feedback remains readable without movement. In **Settings**, choose a project title, a dark preset or accessible custom palette, and Quiet, Focused, or Verbose chat updates.
4. Cancel another disposable task with work in progress. Cancellation is permanent: already-landed changes remain, no new landings start, and the unmerged checkout is retained. A manually removed checkout is shown as missing rather than recreated. ESF removes eligible clean merged Worktrunk checkouts without forcing removal or deleting branch refs; it retains private working copies for inspection. It never cleans an operator target checkout.
5. On a Linux desktop with `notify-send` (libnotify), a running notification daemon, and `xdg-open`, leave a workflow approval pending for three minutes. Confirm one notification; if desktop actions are supported, **Open ESF** opens its approval in a paired browser. Repeat with an unopened completion summary, and confirm that opening the summary before three minutes suppresses its reminder. Notifications are independent of the browser and chat mode; a missing desktop daemon does not block work or cause repeat attempts.

Captured diagnostic output and pinned preview material expire after 14 days; run and task details expire after three UTC calendar months, measured from Done or Cancelled. Active, stopped, and paused work are not aged out. Expired details are labelled; the task title, terminal date and outcome, review verdict and tested revisions, and any local landing revisions remain. This is application-level retention, not secure erasure of backups or SQLite free pages. The next background maintenance pass reconciles expired artifacts and retained checkout presence.

```sh
(cd apps/esf && bun run verify:phase 6)
bun run verify:workflow-regression
```

The Phase 6 gate passed 95 Node tests and 13 browser tests; the root workflow regression passed 77 tests.

**Phase 6 sign-off: pending operator pilot.** The automated suites use real disposable Git/Worktrunk checkouts, isolated Pi workers, and local app/API services with a deterministic model. They are not a substitute for normal Pi sign-in, `/esf-setup` under the user's systemd session, native desktop notifications, or a keyboard and reduced-motion pass on the actual laptop. Record the tested commit, project/scenario, issues, and operator feedback here. HQ, remote operations, and extra infrastructure orchestration remain out of scope.

## Phase 5: project capabilities and custom sequences

Build and enrol a disposable project using the `/esf-setup` steps below. Keep **Review first** on so the routing row can accept a one-run specialist before launch. Use a second ESF instance if you want to verify that capabilities, role defaults and access grants are independent.

1. In **Settings → Agents and skills**, create Markdown guidance or place a Markdown file under `<project>/.esf/imports/` and choose **Preview local import**. A folder import reads its `SKILL.md` or `AGENT.md` only. Check the preview, then import those exact contents. Links, paths outside the import directory, Git URLs, executable extensions and automatic dependency installation are not supported. **Copy to this project** makes a new definition, not a replacement for the global agent. Attach an enabled skill to a project agent as a dependency to include its guidance at launch.
2. Ask Project Manager chat to propose a tool (for example, a Builder-only `GET` against the exact origin of a local status endpoint). Inspect the declared interface in chat or **Settings → Project tools** and enable it from either place. Attach the enabled tool to a Builder specialist as a dependency. The registered interface refuses a different role, origin or HTTP method, and an in-scope call still needs a separate permission grant. No executable code is loaded from a proposal.
3. Ask the Project Manager to propose a custom workflow. For example: “Propose a `status-sequence` workflow with two independent read-only phases (`review-a`, `review-b`) to inspect the label and file format; join them in a `fix` writer; then run a read-only `verify` phase. Allow one repair round from `verify` back to `fix`, then repeat `verify`.” Enable it in chat or Settings after checking the phase graph. Ask the PM to use that workflow for a small repo change with a clear acceptance criterion.
4. Set project defaults in **Settings → Workflows and roles**, or use **Choose a one-run specialist** on the task's routing row. Approve and open the run. The run shows pinned specialists, the workflow revision, the parallel inputs to the writer, linked handoffs, and each repair round. Findings from read-only inspections upstream of a writer are handed to that writer without spending a repair round. Set `gate: true` on an upstream read phase only when its findings must stop the run. Keep reusable phase instructions focused on what each phase does; the routing assignment supplies the actual edit and acceptance criteria. Only the designated verification suffix can request a bounded return to the repair writer. If it still reports unmet requirements at the limit, inspect the findings in the task and Project Manager chat; no new round is started automatically.
5. Approve the pinned required checks when prompted. Inspect the exact resulting revision and confirm the task is only Done after the usual Project Manager review and local landing. The target should stay unchanged when you reject the checks. Revisions and role defaults are pinned for the run; safe recovery preserves completed phase results and does not replay a writer or check with uncertain effects.

```sh
(cd apps/esf && bun run verify:phase 5)
```

When chat shows **Replying to**, sending an answer clears that same question from **Overview → Waiting for you**. To answer an earlier question, use **Reply to this question** on the message, or answer from Overview. To continue on a different topic, choose **Send a new message instead**.

The automated browser pilot uses a deterministic model, real Pi workers, separately mounted read-only reviewer sandboxes, a local HTTP fixture, and local Git landing. It exercises the shared proposal decision, tool scope refusal and a separately approved request, parallel readers, bounded repair, Stop/Restart at the check checkpoint, and a second ESF with independent settings. `verify:phase 5` passed (85 Node tests, 10 browser tests); `bun run verify:workflow-regression` passed (77 tests).

**Phase 5 sign-off: pending.** Custom phases use the Builder and Reviewer roles, report handoffs rather than interactive per-agent transcripts, and share one capacity slot for the whole workflow. The release checkpoint is a signed-in `/esf-setup` pilot on the operator's project and feedback on creation, assignment, and repair. Record the pilot commit/build, scenario, and feedback here before advancing to Phase 6.

## Phase 4: integrated app/API pilot

Build with `bun install --frozen-lockfile` at the Eregion root and `(cd apps/esf && bun install --frozen-lockfile && bun run build)`. Use the Phase 2 `/esf-setup` and pairing steps below from a **disposable project containing separate app and API Git checkouts**. Enrol both on clean local `dev` or `main` targets. Use apps that can run directly from committed source with the sandbox's local executables; dependencies are not downloaded or copied from ignored host directories.

Before enrolment, commit each repo's offline quality profile on its target. For example, the web repo can use:

```json
{
  "commands": { "unit": "node check.cjs", "start": "node server.cjs" },
  "required": ["unit"],
  "mergeTarget": "dev",
  "reviewService": {
    "startCommand": "start",
    "portEnv": "PORT",
    "ready": { "kind": "http", "path": "/ready", "timeoutMs": 10000 },
    "peerUrls": { "API_URL": "api" }
  }
}
```

Give `api` its own profile, without the web-to-API `peerUrls` entry. Each service must listen on the injected port inside the review namespace. The startup command must be a separate named command, not a required quality check. Declare TCP readiness with `{"kind":"tcp"}` if the service has no health endpoint. The web service uses the injected API URL server-side; the browser sees only the web entry point, so browser-side API calls should use a same-origin project proxy.

For a service with npm dependencies, set `"offlineNpm": true` and populate the operator's npm cache from the target lockfile (for example, `npm ci --ignore-scripts` in a disposable checkout). ESF installs the pinned dependencies offline without lifecycle scripts; the service cannot change its manifest or lockfile in the candidate. Use `"scratchDirs": ["data"]` for writable local state such as SQLite. Scratch directories must be new top-level directories and are empty on each launch; the rest of the checkout remains read-only.

Default integration checks match text in raw HTTP GET responses. For stateful or client-rendered workflows, declare a separate `reviewService.integrationCommand` by name in the target quality profile. An operator can supply a replacement `scenario` on the paired `merge.retry` action for an unlanded, blocked multi-repo task. A check with `kind: 'command'`, `repo`, `path: '/'`, and `requirement` selects that repo's pinned command, not arbitrary shell input. It runs after readiness in the same isolated namespace, with the service's loopback port and declared peer URLs. Readiness alone never counts as integration evidence.

1. Ask the Project Manager to change both repos and state the combined scenario explicitly, for example: “Change both status labels and verify that the web home page renders the new label returned by the API, not hardcoded text. Expected response: `web=Available, API=Available`. Open `/` in the web preview.” Inspect the scenario on the task page and approve each repo and its workflow checks separately.
2. Watch **Integration review** on the task. If the review is still running after readiness, **Open live preview** shows the real app at a separate loopback origin (`127.0.0.2`). The live preview closes at review end. A completed attempt retains its exact tested revisions, scenario, verdict and bounded HTTP evidence. A failing startup/readiness check prevents all target updates; an attributable functional mismatch can queue a focused repair while preserving the other repo's work.
3. On the finished attempt choose **Start preview**, then **Open preview**. It starts the same pinned sources and declared services afresh, not a database snapshot. Inspect the behaviour, use **Stop preview**, and start it again. Reopening does not rerun the review or change the task's status. An operator-restarted preview also shuts down after 30 minutes or on service exit.
4. Verify **Done** only after both targets contain the reviewed revisions. Confirm each `git rev-parse dev` (or `main`) against the displayed result. A changed candidate invalidates the old combined result. If a partially landed target has itself advanced past the verified revision, ESF blocks rather than landing the other repo against a stale tuple or rolling back the first.

**Recovering a blocked workflow.** Open the task to see which recovery actions are available:

- **Re-review saved feature** names the repository and retained commit. It reuses that exact published feature without running the Builder. Candidate checks and any required integration review still apply; choosing this action does not approve landing.
- **Resume from …** restores a verified checkpoint into a new run without replaying earlier agents or copying incomplete edits. PBR supports resuming from Build or Review; PBT supports Build or Test verification after both the Builder and test author have finished. A completed workflow may also offer **Resume from required checks** if those checks did not start. Outstanding checks require a new approval. A moved target or a missing or altered checkpoint is rejected, not silently replaced with a fresh run.
- **Start fresh** starts from the current repository target and retains the earlier run and checkout for inspection. Older runs without a recorded checkpoint cannot resume. This does not copy unverified edits or bypass check approval.

A dependent assignment names the repository whose verified handoff it needs; a failed prerequisite does not consume the dependent's execution slot. Reviewers can inspect status, whitespace and patch together with `esf_inspect_changes` without needing compound shell commands.

**Permissions.** Builders and Testers can request `esf_http` (`GET`/`HEAD`, exact origin, no redirects), `esf_connect` (reachability of one host and port; no payload or socket), and `esf_env_check` (an exact pinned quality command). Existing grants resolve first; otherwise **Tool permissions** shows the request. Choose **Allow for this task**, **Remember for project** after reviewing the exact lasting scope, or **Reject access** with an optional note. Revoke grants in **Settings → Tool permissions**. Credentials may come from the exact enrolled checkout's `.env.test` or `.env`, or from `esf:<name>.env` in the instance state's private `secrets/` directory. Supply only named test variables. A check can receive those variables in its command environment or a projected read-only file at `ESF_DOTENV_FILE`; it reports only pass/fail. Use an optional pinned probe for checks needing credentials; ordinary required landing checks still run without credentials. Direct agent secret reads, credential-bearing review services, package-download tunnels, external infrastructure orchestration and retention are not part of this pilot. The preview strips cookies and authentication headers and does not support WebSockets or cross-origin services.

```sh
(cd apps/esf && bun run verify:phase 4)
bun run verify:workflow-regression
```

The browser pilot uses a deterministic model but real Pi workflows, Git, Worktrunk, Bubblewrap and two HTTP services. It exercises an approved request to a local endpoint, a failed combined check that leaves both targets unchanged, a focused repair, live preview shutdown, two preview restarts, and local landing. The separate signed-in `/esf-setup` run on the operator's app/API project and operator feedback are the sign-off checkpoint. The operator confirmed Phase 4 sign-off before Phase 5 implementation began.

## Phase 3: independent multi-repo pilot

From the Eregion checkout, run `bun install --frozen-lockfile`, then `(cd apps/esf && bun install --frozen-lockfile && bun run build)`. Use `/esf-setup` from Pi in a **disposable project containing two primary Git checkouts**. Use the prerequisites and pairing steps below. In **Settings → Repository setup**, enrol `api` and `web` independently on their existing `dev` or `main` targets. If a repo has no quality profile, ESF proposes one using the sandbox’s available tools. Setup shows when it is preparing a snapshot, drafting or revising a profile, checking it, or applying the approved setup. It verifies the generated checks before asking for approval and revises the proposal once if a command is missing. An existing valid profile is not rewritten to bypass a failed check. Review any limitations (for example, syntax-only validation without project dependencies), then give each repo a different small change to make. New enrolments can produce a draft under **Settings → Project brief**; reviewing or approving that draft does not interrupt active runs.

On the supported Linux layout, the offline sandbox exposes the system npm distribution and an installed Bun executable when available. It does not expose the host package caches, user configuration, or existing project `node_modules`. Scripts that do not require missing dependencies can use npm or Bun; reproducing a full dependency tree is not part of this runtime support.

1. Ask the Project Manager for the two independent changes in one message. In **Waiting for you**, select **See other requests** to approve either repo first; the other row keeps its own approval. Use **Ask for changes** to revise one pending row. Older approvals cannot act on the replacement revision.
2. Open **Workflows** and follow the link from each run to its parent task. An approved row can wait for a handoff or capacity; **Move to front** changes priority, not eligibility. **Settings → Execution** sets the project limit (default three) and routing mode. Automatic skips only routing approval for new assignments, not guarded checks.
3. Try `/pbr` in one repo and `/b` in the other. From the `/pbr` run, open **reviewer conversation** and select **Pause agent**. **Pause requested** means the current action is still settling. Once paused, send an instruction; it remains queued until you select **Resume** and a slot is available. The other repo can continue. For npm-based quality checks, ESF can install dependencies into a disposable checkout using a tracked npm v2/v3 `package-lock.json` and matching SHA-512 tarballs already in the service account’s default npm cache. It stages only verified public-registry artifacts; the sandbox remains offline, runs no install lifecycle scripts, and never mounts your live npm cache or `node_modules`. Bun-only lockfiles, workspace links, private registries, and dependencies requiring install scripts are not supported by this path.

For a blocked single-repo task with a saved feature, **Approve & run npm test** runs the repository test script on the exact candidate in addition to its pinned quality checks, then asks the Project Manager to review with that evidence. It does not replay the Builder or change the repo’s quality policy. A passing review and a safe local landing are still required for **Done**.

Agent conversations open in the main pane. New runs show agent replies, prompts given, and recorded handoffs sent and received. Prompt, handoff, and tool details expand in place, including failed tool calls. The Project Manager drawer still resizes from its left edge. Enter sends, Shift+Enter inserts a newline, and the transcript follows new messages unless you scroll up. **Clear conversation** hides older messages in that browser only; **Restore history** brings the view back, and neither action changes the task or run record. `/pbt` and `/dpbt` report Tester evidence; `/pbr` and `/dpbr` report Reviewer evidence. The design workflows also ask for separate approval of the mockup before building.
4. From **Overview → Waiting for you**, read the commands and deadline and approve or reject each required-check request without opening the run. Design approvals are available in the same queue. The approval covers those pinned commands for that run, including internal retries, not landing. If the deadline passes without approval, no required checks run and the workflow is blocked. A feature revision is not a landed revision. To exercise the batch guard, leave an unrelated edit in the second repo's target checkout before approving the final run. Verify neither `dev` (or `main`) moves. Restore only your test edit, choose **Retry merge**, and compare both reported landing revisions to the local Git refs. If an update is interrupted between repos, a partial landing is not **Done**; ESF reconciles its recorded intentions without rolling back an already-landed revision.

```sh
(cd apps/esf && bun run verify:phase 3)
bun run verify:workflow-regression
```

A specific unmet requirement identified in feature review can trigger a focused repair, using the last verified feature for that repo as its base. Other repos keep their successful work. After three fresh failed fixes for the same requirement, ESF blocks and shows the finding and earlier runs. Internal workflow rounds and resuming an existing run do not count as fresh fixes. A lost worker is not automatically replayed from an uncertain checkpoint; only `/b` supports relaunch from a confirmed pre-check checkpoint in this pilot.

The default suites use a deterministic provider with real isolated Pi workflows, Worktrunk, and Git. To run the signed-in browser smoke against two disposable fixtures using Pi’s default provider and model:

```sh
(cd apps/esf && ESF_SIGNED_IN_SMOKE=1 bun run test:browser tests/browser/phase3.spec.ts)
```

`ESF_SMOKE_MODEL=provider/model` overrides the model. This smoke starts the loopback service directly, not via `/esf-setup` or systemd. It prints the disposable fixture path and retains it for inspection. The signed-in smoke passed on retry: the dirty second target blocked both ref updates, then both clean targets matched their landing receipts. The first attempt blocked before publishing a feature; its cause was not captured.

**Sign-off:** gather operator feedback on routing, status, and repair clarity before advancing. Tasks requiring combined integration proof still block. General network and credential grants, executable previews, retention, and notifications are outside this phase.

## Phase 2: Single-repository daily-use pilot

From the Eregion checkout, install and build the app as described below. Make sure Pi loads the Eregion extension from that checkout. In Pi, **from the project directory**, run `/esf-setup`. It registers an instance, enables its systemd **user** unit at sign-in, and prints a stable loopback address and a short-lived, one-use pairing link. Open the link yourself. Run the command again to recover the address or pair another browser; the instance and port do not change. No root, systemd linger, or new provider login is required.

Choose a disposable project first. It can be a Git repo itself or a folder containing one primary checkout. Use an existing local `dev` or `main` with a clean target and checks that can run offline using sandbox-available tools. For the simplest pilot, use `node check.mjs` or `sh check.sh` with a committed check script. ESF does not import ignored dependencies from the operator checkout, download packages, run host Git hooks, or grant the worker the operator's home directory.

1. In **Setup**, select a repo and local target. Review the setup conversation and required check results. Approve the exact setup delta before enrolling. A valid existing quality profile is preserved; setup does not start any declared review service.
2. Open **Project Manager** and send a small, unambiguous assignment such as `Change the Ready status label to Available in status.txt, keeping the trailing newline.` Open the resulting task and check the routing reason before selecting **Approve & start**. Only `/b` is offered. The optional brief under **Settings** does not block work. `Remember this for the project: <instruction>` saves guidance for future runs.
3. At **Run the required checks?**, record the Run ID. Select **Stop**, wait for **Stopped**, and close the browser. Restart the corresponding user unit with `systemctl --user restart 'eregion-esf@<instance-id>.service'`. Reopen the stable URL, verify that the task is still stopped, and select **Restart**. Confirm the Run ID is unchanged before approving the checks.
4. To exercise a blocked merge, make an unrelated tracked edit in the disposable target before approving the workflow checks. **Merge blocked** means ESF did not overwrite that edit. Save or undo your test edit yourself; ESF will not retry until you select **Retry merge**.
5. **Done** requires a completion summary with the exact verified local revision. Compare it to `git rev-parse dev` (or `main`) in the enrolled repo. Workflow checks passing or the presence of an `esf/*` branch alone does not count.

Inspect a failing service with `journalctl --user -u 'eregion-esf@<instance-id>.service'` and stop the disposable pilot with `systemctl --user disable --now 'eregion-esf@<instance-id>.service'`. The portable selection and approved brief are in `<project>/.esf/`; live state and pairing material are under `$XDG_STATE_HOME/eregion/esf/` (default `~/.local/state/eregion/esf/`). Copying a project does not resume the old instance or enrol its repo automatically.

Phase 2 is limited to one enrolled primary checkout, `/b`, Review first, and local landing. The quality setup bridge uses the normal `/pbt-lint-setup` instructions with a bounded repo-guidance snapshot and explicit proposed file changes; unusual setups may need preparation in Pi before enrolment. If a worker disappears without a confirmed checkpoint before a guarded check, ESF blocks instead of replaying an uncertain action. No multi-repo work, integration runs, previews, general network grants, shell or credential access, remote Git operations, automatic retention, or notifications. The full Factory Floor and resizable drawer are later phases.

### Phase 2 verification and feedback

```sh
bun run --cwd apps/esf verify:phase 2
bun run verify:workflow-regression
bun run verify:unit
```

The automated browser pilot uses a deterministic model with real Pi `/b`, Git, Worktrunk and Bubblewrap. It enrols a disposable repo, stops and recovers the same pending run, preserves a dirty checkout until explicit retry, then verifies and lands the exact revision. The signed-in `/esf-setup` pilot through the user's systemd session and operator feedback are still required for release sign-off. Do not start Phase 3 until that checkpoint.

## Phase 1: Fixture-only proof

This proof runs **one** known `/b` task in a disposable Git fixture. It publishes a feature commit, not a merge: the final state is **Feature ready**, not **Done**. Do not point the launcher at a real repository.

## Prerequisites and launch

Use an unprivileged Linux account on the supported merged-`/usr` Arch/EndeavourOS layout, with Git, Worktrunk (`wt`), and unprivileged Bubblewrap namespaces. Use Node 22.19 or later, Bun for development commands, and Pi **1.5.0** with a normal provider sign-in. Pi Durable and the Pi worker packages are pinned to **1.5.0**. The pilot was exercised with Node 26.8.0, Bun 1.4.0, Worktrunk 0.80.0, and Bubblewrap 0.12.0. Missing or incompatible sandbox prerequisites block the workflow; there is no unisolated mode.

From the Eregion checkout:

```sh
(cd apps/esf && bun install --frozen-lockfile)
bun run --cwd apps/esf build
bun run --cwd apps/esf demo
```

The launcher uses Pi's configured default model. To select another signed-in model for this fixture, use `bun run --cwd apps/esf demo --model <provider/model>`. The broker runs on the trusted host and uses the existing Pi sign-in. The model worker has no provider credential files, home mount, or direct network access. Open the printed one-time pairing link locally; do not share or log it. The browser is not launched automatically.

## Try the run and recover a decision

1. In **Project Manager**, send `Change the demo status label from Ready to Available`.
2. Confirm the proposed `/b` assignment with **Approve & start**. This begins the real Builder workflow in the fixture's private Git view.
3. Wait for **Run the fixture check?** and note the Run ID. Close the browser tab without choosing an answer. Stop the dashboard with Ctrl+C; the isolated worker remains waiting. Neither closing the tab nor stopping the dashboard approves anything.
4. Within ten minutes of the request, run `bun run --cwd apps/esf demo --resume <demo-id>` using the printed ID. Reopen the same dashboard address in the paired browser. Verify the Run ID is unchanged and the decision is still pending.
5. Choose **Approve check**. Inspect **Feature ready**, the passing `./check-status` result, the diff, and the commit. To exercise denial, use a fresh demo and choose **Reject check**; the check does not run and the feature stays at the base revision.

Using `<fixture>` as the printed disposable fixture path:

```sh
git -C '<fixture>/repo' diff dev..esf-demo -- status.txt
git -C '<fixture>/repo' show --stat esf-demo
git -C '<fixture>/repo' rev-parse dev
```

Only `status.txt` changes from `Ready` to `Available`. `dev` stays at its starting revision. The Worktrunk checkout stays detached at that base; inspect the feature ref as above, not the detached checkout. Ctrl+C stops the dashboard. After a terminal result, close any paired tabs and remove the specific disposable **demo directory** when you no longer need its evidence. No operator repo is involved.

## Verification and limits

```sh
(cd apps/esf && bunx playwright install chromium)
bun run --cwd apps/esf verify:phase 1
bun run verify:workflow-regression
bun run verify:unit
```

The automated suites use a deterministic model response over the broker but run the actual Pi CLI, Eregion `/b` workflow, Bubblewrap, Worktrunk, and Git publication. The signed-in smoke runs the same code with the operator's model instead. A lost launch acknowledgment is reconciled, never retried as a second launch. A lost worker, expired wait, or uncertain side effect can block the pilot; Phase 1 proves dashboard restart during a live decision, not reboot/login recovery or relaunch of a dead worker.

The Phase 1 fixture launcher still has no real-repo onboarding, general chat routing, target landing, or task Stop/Restart controls. Use the separate Phase 2 launch above for those capabilities.

## Phase 1 sign-off

- Gate: `bun run --cwd apps/esf verify:phase 1` and root unit/workflow regressions.
- Signed-in smoke (workflow build `27f30c0`, `openai/gpt-5.6-terra`): approved the route, closed Chromium, restarted the dashboard process, recovered run `836372dd-0cc6-412d-bf34-c90b157359ea`, and approved the check. The feature commit was `fc84e4a306b38ed986170d219c838a8cca7b18f5`; `dev` stayed at `16702c74376e4bccfdcd567c819bc5b9c6a7f002`.
- Operator checkpoint: does the route-to-check flow feel useful, and is it clear what is waiting and what recovered after the restart? Feedback and agreement to proceed are pending.
