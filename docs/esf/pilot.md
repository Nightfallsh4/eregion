# Eregion Software Factory — Phase 1 pilot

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

Not shipped: `/esf-setup`, real-repo onboarding, general chat routing, multi-repo work, merge/landing, arbitrary network or shell grants, previews, task Stop/Restart controls, desktop notifications, automated retention, or the full Factory Floor. No Phase 2 work until operator feedback.

## Phase 1 sign-off

- Gate: `bun run --cwd apps/esf verify:phase 1` and root unit/workflow regressions.
- Signed-in smoke (workflow build `27f30c0`, `openai/gpt-5.6-terra`): approved the route, closed Chromium, restarted the dashboard process, recovered run `836372dd-0cc6-412d-bf34-c90b157359ea`, and approved the check. The feature commit was `fc84e4a306b38ed986170d219c838a8cca7b18f5`; `dev` stayed at `16702c74376e4bccfdcd567c819bc5b9c6a7f002`.
- Operator checkpoint: does the route-to-check flow feel useful, and is it clear what is waiting and what recovered after the restart? Feedback and agreement to proceed are pending.
