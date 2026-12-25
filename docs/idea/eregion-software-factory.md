# Eregion Software Factory (ESF) — standalone design

## Intent and scope

ESF is a local browser application for managing software work in a project directory that may contain several Git repositories. Its Project Manager agent owns the outcome of each task: it turns a request into repo-specific work, coordinates that work, checks the result, and gets the required changes merged. The operator should be able to follow and intervene in that process without having to drive individual Pi sessions.

The first user is the operator running ESF on their own laptop. The first release should prove the whole experience on a real multi-repo project, not just launch an existing workflow from a browser button. ESF runs on its own. Eregion HQ (EHQ) is a separate, later local browser application that will connect to ESF instances; it is not a dependency of the first release.

**Non-goals for ESF first:** building HQ or the First Mate, aggregating personal tasks or integrating Notion, deciding the schedule or calendar experience, keeping execution running while the laptop is off, or reusing the earlier Factory implementation. Do not replace the existing Eregion workflows with a new build system. Do not trade away isolation or review evidence to make the automation appear more seamless.

In this document, **requirements** record decisions from the discussion. Items labelled **recommended defaults** are design recommendations, not operator decisions. The final section identifies choices left to future planning.

## 1. Start and onboard a project

1. The operator runs `/esf-setup` in Pi from the project directory. The command sets up and starts that project's ESF, making its local browser dashboard available. The app, not the terminal, guides the operator through the rest of onboarding.
2. ESF scans the project directory for Git repositories and presents them for selection. Only repos the operator picks are candidates for enrolment. Discovery alone never authorises a repo for work.
3. ESF detects missing or invalid `.pi/quality.json` files and runs the existing `/pbt-lint-setup` in the affected repo to create or repair the quality profile. The operator can see the setup conversation in the app and respond to its decisions and approvals there. Preserve existing valid quality settings; don't regenerate them merely because another setting is missing.
4. During setup, ask the operator to choose the merge target (`dev` or `main`) for each repo and store it in that repo's `.pi/quality.json`. `/pbt-lint-setup` does not currently set a merge branch, so ESF must ensure this step happens separately or through an extension to setup. The approved profile, including the merge target, must be committed on that target branch before enrolment is complete. New worktrees then inherit the configuration.
5. If a repo's required checks fail, show the failure and its evidence, and **do not enrol that repo**. The operator can fix the problem and retry. Do not skip a failing check to make onboarding pass.

**Recommended defaults:** Make `/esf-setup` safe to rerun without resetting the instance or its selections. Let healthy repos finish onboarding independently. Limit any setup commit to the approved profile; do not include unrelated working-tree changes. If the profile cannot land under the repo's normal branch rules, explain the blocker and leave the repo unenrolled. In the normal case, setup should take only repo selection, branch choices, and a few approvals in the app; it should not require hand-editing JSON or switching to a hidden terminal session.

## 2. Assign work and route it

Chat with the Project Manager is the task intake. There is no separate task submission form. If the user's intent to assign work is clear, the Project Manager creates a tracked task and starts triage. If it cannot tell whether the user is assigning work or discussing an idea, it asks for confirmation. Task pages are for tracking and controlling the work, not a second intake step.

The Project Manager identifies the relevant repos and selects from the existing `/pbt`, `/pbr`, `/dpbt`, `/dpbr`, and `/b` workflows, plus any approved project-specific workflows. It explains which workflow it chose for each repo and why. Keep those choices and explanations visible even when no approval is required.

- **Review first:** Triage begins immediately; the Project Manager waits for approval before launching the proposed workflows.
- **Automatic:** The Project Manager can route and launch without waiting for operator input. There are no task-based exceptions to automatic routing in the initial design. This setting does not waive approvals within a workflow, grant extra repo access, or allow unapproved extensions.

**Recommended defaults:** Start each ESF in Review first and make the setting per instance. Record the original request and the requirements each repo workflow is expected to satisfy so the Project Manager and operator can evaluate the result against the task, not just the latest workflow run.

## 3. Run several tasks without crossing repo boundaries

- **Parallel work.** The Project Manager can advance more than one task at a time. It enforces separation through **Worktrunk-created worktrees**: parallel tasks working in the same repo use separate task worktrees, and a multi-repo task has a worktree in each repo it changes. When tasks overlap or contend for the same change, the Project Manager uses its judgement to sequence them. Stopping one task must not stop unrelated tasks.
- **Ordinary workflow access.** A workflow may neither read nor write another repo or worktree. Run it in its assigned directory or feature worktree. Neither the Project Manager, First Mate, nor a custom workflow can widen that workflow's scope through an approval. If a second repo needs changes, start a separate workflow in that repo.
- **Information handoffs.** If a workflow needs information from another repo, it asks the Project Manager a specific question. The Project Manager can run a summary agent in the other repo and pass a document back to the requesting workflow. The document crosses the boundary; direct access does not.
- **Decisions and guarded permissions.** The Project Manager handles decisions it can answer definitively from project context. In standalone ESF, anything it cannot settle goes to the operator, who can answer, approve, or reject it in the ESF app. With HQ connected, the normal escalation path will be Project Manager → First Mate → operator. If HQ is unavailable, the operator can still decide in the ESF. Knowing the answer to a contextual question is not itself authority to grant a guarded permission; any agent approval must stay within delegated authority and the workflow's assigned scope.

**Recommended defaults:** Enforce the boundary in tool and process execution, not just in prompts. Validate exact workspace paths; don't treat a shared parent directory as permission to read all its repos. Expose a meaningful reason when a task waits for a decision or for conflicting work. Record each decision, who made it, and what action it authorised.

## 4. Review, repair, and merge

**The Project Manager owns the task; an individual workflow owns one piece of the work.** A successful run is evidence, not a done state. A failed run is not a reason to hand the task back immediately.

| Workflow | Evidence for the Project Manager |
| --- | --- |
| `/pbr`, `/dpbr` | Detailed Reviewer handoff: what works, what was checked, which assigned requirements are met, and what remains unmet. |
| `/pbt`, `/dpbt` | The Tester's report and quality-check results provide equivalent evidence against the assigned requirements. No separate reviewer is required by default. |
| `/b` | Only for small, well-bounded changes that don't warrant a separate review pass. Its normal required quality checks still apply. |

The Project Manager reads the handoff and inspects the relevant evidence itself. If a requirement isn't met, it starts a focused fix workflow for the affected repo rather than restarting successful work everywhere. After **three fresh fix workflow attempts** fail on the same unmet requirement, escalate with the evidence and leave the task blocked; do not start a fourth automatically. Resuming an interrupted attempt does not count as a fresh attempt.

**Integration review.** When the task needs proof that changes in multiple repos work together, the Project Manager runs a one-off integration reviewer. This is a deliberately scoped exception to ordinary single-worktree access: the reviewer has access only to the repos needed for that task, can run the relevant components together, and reports evidence to the Project Manager. It cannot edit or merge the repos. Useful evidence includes screenshots, API responses, a description of what was exercised, and what passed or failed. Running work in several repos is not by itself a trigger; the need to verify their interaction is. If the combined review finds a gap, the Project Manager sends the fix back to the appropriate isolated workflow.

**Completion.** The Project Manager can decide to merge based on the review handoff and its own inspection of the evidence. The task is **done only when the required changes have landed on the configured target branch in every affected repo**. If only some merges land, the task is not done. Workflow success, a commit on a feature branch, and integration review are not substitutes for a required merge.

**Recommended defaults:** Associate review evidence with the exact revisions tested; recheck affected evidence when those revisions change, rather than rerunning unaffected work by default. Let the reviewer write evidence to a designated location without granting repo write access. Honour branch protections and required checks; report a blocked or partial merge rather than bypassing rules or silently undoing a successful merge.

## 5. Operate ESF in the browser and recover work

Each ESF has its own local dashboard and a configurable project theme so the operator can tell instances apart. The dashboard must expose the information needed to follow work across the project:

- tracked tasks and overall status, including blocked and completed work;
- the repo and workflow choices, their rationale, and the current phase of each workflow;
- active and past agent conversations, including setup conversations;
- handoffs, quality results, and review and integration evidence;
- requests the operator can answer, approve, or reject, and controls to stop or restart work.

Pi runs the agents and workflows in the background. ESF must use [`@earendil-works/pi-durable`](https://github.com/earendil-works/pi/tree/main/packages/durable) for durable execution. Work is saved when the laptop goes offline and resumes when it returns. Closing a browser tab is not a request to stop the work. An explicit manual stop must persist until the operator restarts it, and a restart resumes **only pending work**. Already completed work is preserved.

**Recommended defaults:** Persist enough information to recover tasks, run references, evidence, decisions, and intentional stops. On recovery, reconcile the saved state with actual workflow and Git state before repeating a side effect: a recorded merge intent is not proof that a merge did or did not happen. Pin a tested Pi Durable version; its upstream API is experimental. The background service should resume interrupted work without requiring the browser to be reopened.

## 6. Customise each instance

Each project can have its own theme, settings, tool configuration, extensions, skills, agents, and workflows. An operator can add project-specific capabilities. The ESF can **propose** new or changed capabilities, but cannot **enable** an agent-proposed change until the operator approves it. Extensibility must not bypass repo isolation, decision rules, or review requirements.

**Recommended default:** Ship shared Eregion defaults and store project additions and overrides with that instance. Do not make projects fork the shared ESF application just to add a local skill or specialised Reviewer. Show what an agent-proposed extension would change before asking the operator to enable it.

## 7. Keep the future HQ connection small

HQ remains a separate project with its own local browser app and Pi Durable runtime. It will aggregate task status across ESFs, start tasks in the appropriate ESF, and link directly to the relevant ESF task for detailed work and controls. ESF remains usable if HQ is unavailable. Design for stable identities and links for ESF instances and tasks; the integration protocol can be decided later.

When work spans more than one ESF, the First Mate assigns one Project Manager to own the overall task. Each contributing ESF keeps its own routing policy: an Automatic owner does not override another ESF's Review first setting. HQ will also manage personal tasks and may show work from external sources such as Notion. The only agreed initial Notion write-back is to mark a task done after ESF completion, with user approval first and an option for automatic closure later. Calendar and schedule decisions are deferred. None of these HQ capabilities is required for the ESF pilot.

## 8. Acceptance: first real project pilot

Use an existing project with several Git repos and a task whose changes genuinely need to work together. The pilot does not use HQ. It passes when the operator can:

1. Run `/esf-setup`, open the browser app, select repos, choose branches, and approve routine setup in a few clicks. Observe the setup conversation and verify that an enrolled repo has the approved `.pi/quality.json` committed on its target branch. A repo with failing required checks is reported and not enrolled.
2. Assign the multi-repo task in chat, see the repo and workflow choices and reasons, and follow task status, phases, conversations, and handoffs without opening hidden Pi sessions.
3. See the Project Manager run changes in isolated Worktrunk worktrees, request a combined review, inspect the resulting evidence, and land the changes. Confirm that the task is not called done until all required merges land.
4. Add a project-specific skill, tool, agent, and workflow without changing another ESF. Confirm that an ESF-proposed capability remains disabled until approved.

**Recommended pilot extensions:** Run a second task in parallel to verify worktree separation; manually stop and restart pending work; interrupt the host and verify recovery without duplicate launches or repeat merges. These exercise agreed operating requirements beyond the normal happy path.

## 9. Risks, dependencies, and future work

**Dependencies:** Pi and the existing Eregion workflows (including `/pbt-lint-setup`), Pi Durable, Git, Worktrunk, and whatever commands each repo lists in its quality profile. Important risks are broad filesystem or process access through custom tools, stale evidence after a revision changes, partial merges across repos, and repeating side effects during recovery. The isolation, scoped review, completion, and recovery requirements above are intended to address those risks.

**Choices left to future planning:** Select the local app packaging and service startup mechanism, the compatible Pi Durable version and persistent storage, how to attach to and recover existing headless Pi workflow runs, and how to enforce process-level isolation while allowing the integration reviewer to run the components it needs. Define the quality profile's merge-target field, the handoff evidence format, and how approved merges respect the repository's existing branch rules. Keep pushing to remote branches or deployment out of scope unless separately configured and authorised.

**Suggested future sequence:** First prove the riskiest connection: run an existing workflow under ESF, relay a decision to the browser, recover a run after a restart, and show a strict worktree boundary. Then deliver onboarding and a complete multi-repo pilot. Add HQ only after standalone ESF can own and complete a task. This is future work; the brainstorming session did not start implementation.
