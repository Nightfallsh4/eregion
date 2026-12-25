# Eregion Software Factory — UI design plan

Companion documents: [ESF product design](eregion-software-factory.md) · [ESF technical and architectural plan](eregion-esf-technical-plan.md)

## 1. Intent and scope

ESF is the operator's local project control room. At a glance it must answer **what needs me, what is happening now, and what landed**. The Project Manager is reachable from every page. Detailed transcripts and evidence are available when needed without replacing the operational view with a wall of logs.

The approved visual direction is the **dark Factory Floor** mockup (`esf-factory-floor-v4.html`): dark steel, enamel-like labels, amber decision signals, a production-line summary, restrained motion, and gently rounded corners. This document records the screens and interactions independently of that temporary HTML file. Implement the product UI in React, TypeScript, and Vite, served by the local ESF service. No account creation, HQ screens, remote access, calendar, or task submission form in v1.

## 2. Shell, layout, appearance, and motion

### Application shell

- Sticky navbar: ESF title/mark, **Overview**, **Workflows**, **Evidence**, **Settings**, and the **Project Manager** toggle on the right. The current area has a visible underline and accessible current-page state. Use the project title first in the browser tab, followed by the current page. Use stable project/task/run links and standard browser Back/Forward.
- Recommended routes: `/` (Overview), `/setup`, `/workflows`, `/tasks/:id`, `/runs/:id`, `/runs/:id/agents/:agentId`, `/approvals/:id`, `/evidence`, `/reviews/:id`, and `/settings/:section`. Deep links land on the requested resource and maintain a parent-task breadcrumb. Setup is reachable from Settings and from the first-launch screen; existing work is not hidden because setup remains unfinished for another repo.
- Use a centred main content area with grouped rows and strong separators. Overview has an asymmetric split: decisions first and project capacity second. Use cards for actionable groups or evidence, not for every statistic. As the main pane narrows, stack sections and reflow rows without dropping task ownership, phase, or approval controls.

### Foundry design tokens

| Role | Default |
| --- | --- |
| Canvas / raised surface / inset | `#161819` / `#1e2122` / `#272c2d` |
| Primary ink / secondary ink / divider | `#edefe8` / `#bac0b8` / `#414847` |
| Decision accent / active signal / completion / failure | `#efb660` / `#a0cec1` / `#a6c995` / `#faa798` |
| Large surfaces / controls / small labels | 11 px / 7 px / 5 px corner radii |

Use a sturdy sans-serif for headings/content and monospace for IDs, paths, station labels, revisions, and counts. Suggested stacks match the mockup's locally available Noto Sans and system monospace; no remote font dependency. Use amber sparingly for attention, mint for activity, green for verified completion, and muted red for failure. A short hazard stripe can mark the decision rail; avoid glowing chrome or decoration that looks like a status. Pair colours with visible labels or icons. Meet WCAG AA contrast, including custom themes; constrain unsafe contrast combinations or choose a readable foreground rather than making controls unreadable.

The app defaults to **Foundry** (dark). Provide dark presets (including cooler Yarrow and warmer Oxide) and a custom colour control with live preview. Title and theme are project-specific, set during setup or changed later in **Settings → Appearance**. Semantic statuses remain consistent across themes. The implementation names and palette above describe the approved presentation, not settings every project is forced to use.

### Motion and feedback

| Trigger | Behaviour |
| --- | --- |
| Project Manager open / close | Slide in from the right with opacity, about **340 ms** ease-out; slide out in about **230 ms** ease-in. Opening does not navigate; closing returns focus to the navbar toggle. Keep the panel present for the exit animation but non-interactive. |
| Sidebar resize | Follow the pointer continuously; no spring or delayed width transition while dragging. Keep the transcript and draft mounted. |
| Workflow advances / completes | Animate the affected phase or production station and its task row once, then settle. A short strip sweep (roughly **740 ms**) plus a **400 ms** status settle is the mockup reference. A soft, limited active indicator can show running work; no constant flicker or fake progress. |
| Approval, rejection, or decision | Acknowledge on the affected row and in a short, accessible confirmation. Green for accepted, amber for pending/changed, red for rejected or failed. Don't animate unrelated rows or steal focus when a new request arrives. |
| Chat updates and tool output | Brief message entrance; no automatic expansion for failed output. Preserve reading position if the operator has scrolled away from the latest message. |

Status changes come from confirmed ESF events, not animation timers. Reserve “queued”, “saving”, or “pause requested” for accepted but unfinished actions. Respect `prefers-reduced-motion`: remove slides, repeated pulses, and sweeping movement while preserving plain status updates and confirmations. When reconnecting, catch up without replaying old attention animations or desktop reminders. No sound by default.

## 3. Overview — Factory Floor

```text
▣ Storefront ESF   Overview  Workflows  Evidence  Settings     [Project Manager]
Factory floor                                     [Review first routing]
[01 Awaiting decision] → [02 Active workflows] → [03 Integration review] → [04 Tasks landed]

WAITING FOR YOU · 2                       PROJECT EXECUTION
Task #42 · Fix checkout totals            Running: 2 / 3  [Change project limit]
api /pbr · Review tax rules [Approve]     Launch queue: #48, #51  [Move to front]
web /pbt · Verify display   [Approve]
[Review routing plan] [See other requests]

TASKS                           [All] [Needs approval] [Running] [Done]
#41 Add order tracking          Running                 api Review · web Build
#40 Fix invoice rounding        Done                    api → dev · web → main
```

- The four production stations summarise pending decision groups, active project execution, integration reviews, and landed tasks. They aren't a claim that every task follows a linear route. Use the task list and run phases for details. Do not ship the mockup's “Advance demo event” control or sample data.
- **Waiting for you** puts the oldest unresolved request or routing-plan group first. Later requests remain actionable immediately via **See other requests**. A late arrival never displaces a request mid-read. Resolving a later request does not reorder older ones. Background approvals already handled by an authorised agent don't enter this queue. A pending brief draft is a separate non-blocking notice.
- **Tasks** shows task number, title, repos, overall status, and meaningful activity. Distinguish **Needs approval**, **Approved · waiting for handoff**, **Waiting for capacity**, **Running**, **Stopped**, **Blocked**, **Done**, and **Cancelled**. Mixed states are explicit (e.g. **Running · 1 approval pending**). A project task remains listed when its approval clears. The Done list does not mark a result reviewed.
- **Workflow capacity** shows usage and the project limit (default three), plus the launch queue with parent task names and repo labels. **Move to front** changes ready-work priority; it can't bypass approval, capacity, or dependency gates. Provide the link to **Settings → Execution**. Do not show a device-wide cap in ESF v1.

## 4. Project Manager sidebar

The navbar toggle opens **one project-wide conversation** without leaving the page. Show the active context immediately above the composer, e.g. `Viewing: Task #41 · Add order tracking` or `Viewing: API workflow · Reviewer conversation`. Attach that context at **send time**. A later navigation never changes what a previously sent “this” refers to. Keep the task link in a response that reports the task it created. A clear assignment creates a task and starts triage; ambiguous intent prompts confirmation in chat. No separate task form.

**Drag-to-resize is the primary sizing interaction.** Put a visible grip on the **left edge** of the right drawer. Drag left to widen, right to narrow; preserve the chosen width during navigation and closing/reopening. Provide **Reset width**, double-click reset, and keyboard resizing on the focusable separator (Left/Right in 16 px steps; Shift for larger steps; Home/End for bounds). Use a roughly 342 px desktop default, with bounds that preserve usable main content; on narrower screens let it overlay the main pane and cap it to the viewport. Keep the grip reachable. Preserve the draft, page, and relevant scroll position in both sizes. Escape closes the sidebar; the right-hand Project Manager conversation is never mistaken for an agent's transcript in the main pane.

New project-wide chat messages default to **Focused**: requests for operator input, important scope/outcome changes, and a concise completion summary, not routine phase chatter. Per-project Settings also offers **Quiet** (only requests/blockers that need the operator) and **Verbose** (including workflow, handoff, and phase updates). These settings do not change audit history or desktop notification rules.

## 5. Tasks, routing, and decisions

### Task detail and routing plan

Lead with task number/title, overall status, what is blocking progress, and relevant actions. Show one row per repo with proposed/selected workflow, reason, and state; provide links to runs, handoffs, and evidence. Show mixed states rather than replacing an entire running task's status with **Paused** or **Needs approval** when just one part is affected.

| State or action | UI behaviour |
| --- | --- |
| Review first: pending repo row | Show repo, workflow, why, and any one-run agent substitution. **Approve & start** affects only that row. Keep other rows untouched; if a dependency or limit prevents starting, show the exact wait. |
| Ask for changes | Inline feedback to the Project Manager about that repo; do not make the operator choose a replacement workflow. Show what changed and why on the revised row; require fresh approval for the revised proposal. |
| Scope grows | Add a row for the new repo without interrupting already-approved independent work. In Automatic show the same reasoning without a routing prompt. |
| Workflow decision or permission | Show task, repo, workflow phase, requester, operation/scope, and why it needs the operator. Offer the applicable **Answer**, **Allow for this task**, or **Remember for project** options. Preview the exact lasting grant before confirmation. |
| Reject | Support optional reason or alternative instructions, never required. The action stays blocked; the agent receives the result and note. The task may continue if there is an allowed alternative. |
| Stop / Restart | Stop preserves work and suppresses automatic restart; Restart resumes only pending work. Show the actual state during a requested stop. |
| Cancel task | Confirm separately from Stop; describe already-landed merges and retained unmerged worktrees. No implicit undo or deletion. Show if a worktree the user removed is no longer present. |

In the pre-merge view, distinguish **checks passed** from **merged** and list each affected repo and local target. Do not show a repo as landed before verification. When a dirty target blocks merging, identify it, state that user files were untouched, and offer **Retry merge**. Becoming clean doesn't restart it automatically. A partial merge shows exactly which repos landed and which remain pending. The completion summary shows outcome, local branches/revisions, verified work, and evidence links; opening it counts as review without an extra click.

### Notifications

Send one Linux desktop notification if an approval or decision is still waiting for the operator after **three minutes**. Send a completion reminder only if the task's completion summary is still unopened three minutes after completion. Clicking the notification should link to the request or completion summary where the desktop supports actions. Do not notify on a decision resolved within the window, or treat opening Overview or a chat message as completion review. These reminders never gate completion.

## 6. Workflows, agent conversations, and evidence

### Workflow list and detail

The **Workflows** page uses a dedicated **Parent task** column with a visible task number and clickable title on every current row, followed by **Repo · Workflow**, **Current phase**, and **Open run**. For task #41, `api /pbr` and `web /pbt` are separate rows, both linked to `#41 · Add order tracking`. The launch queue and run detail also link to the parent task. On narrow panes keep the parent task first even if columns stack.

The run detail shows current phase, finished and pending phases, and **Happening now** before agent conversations. Use actual reported activity and a timestamp. When stale, say **Last reported** rather than guessing or inventing a percent complete. Render custom workflow branches and joins as phases with dependencies; show a repair round on the phase and link the finding to its fix. A blocked phase should say what it waits on and, when actionable, link to the decision.

The agent list shows each role, active state, and links to its conversation and handoff if available. Opening a conversation loads that transcript in the main pane. Messages and tool calls interleave; **all tool output stays collapsed by default**, even on failure. The collapsed row shows a useful command label, result, and duration. Keep secret values out of displayed and captured outputs.

**Pause agent** waits at a safe boundary and says **Pause requested** until reached. Once paused, accept instructions with **Send instruction** and keep **Resume** separate. Saving an instruction must not resume the agent. Show the instruction and the operator's intervention in the run history. Other independent agents keep going; only dependants wait. A fully idle workflow can release its slot; a queued resumption reads **Resume requested · waiting for capacity** rather than pretending it has started.

### Integration review and live preview

```text
Task #41 / Integration review                           Changes needed
Tested together: api @ 78be40 + web @ a12c9f

Requirement                      Outcome    Evidence
Shipped order shows tracking     Passed     [Screenshot] [API response]
No link without tracking         Failed     [Screenshot] [Reviewer handoff]

Browser preview: stopped when review finished            [Start preview]
Scenario: Open TEST-104, then check for a tracking link.
Expected: no link. Observed: link visible.
Project Manager: web fix started; API work preserved.    [View fix run]
```

- Show verdict, exact tested revisions, per-requirement findings, screenshots/API responses, and relevant handoffs. Link directly to the reviewer conversation and any fix. Keep review attempts separate; passing a later review does not erase the prior finding or silently replace its revision links.
- If services are available, **Open preview** opens a new tab on its own local origin. The preview stops when the review ends. Later **Start preview** re-creates the documented scenario from the reviewed revisions, with readiness and failure states; no exact database snapshot is required. Opening it doesn't rerun review, modify its verdict, or reopen its task. Provide **Stop preview** for an operator-restarted preview.
- Show artifact expiry dates where relevant. Large artifacts and preview material expire after two weeks; other artifacts after three months, from completion or cancellation. Say **Screenshot expired**, **Log expired**, or **Preview no longer available**, not a dead link. Preserve the minimal task summary with outcome, date, and merge revisions.

## 7. Setup and project settings

### Onboarding

`/esf-setup` prints the local address; the operator chooses when to open it. In the app:

1. Scan and list Git repos with selection controls, known quality-profile state, and a `dev`/`main` merge-target selector. No implicit enrolment. The normal path should require only selection, simple branch choices, and a few approvals.
2. **Review & set up selected repos** starts the needed quality setup. Show per-repo progress and the setup conversation. Preserve valid checks. If adding a profile or supporting files, show a plain-language change summary and an explicit **Approve, commit to `<branch>` & enrol**; no diff or redundant approval is required. The summary states whether required checks passed and that review-service startup will be validated during integration review.
3. For a repo that fails its checks, show **Not enrolled**, the failing check, its output, and **Retry**. A healthy repo can finish independently. Never enable routing for a repo whose approved profile hasn't landed.
4. Let the operator select title/theme and preview the appearance. Show the Project Manager's initial brief draft for approval without blocking task intake. After setup it remains reachable as a project setting. Explicit “remember this for the project” updates the approved brief and returns the saved wording; inferred changes show a proposal. Changes apply to future launches, not active workflows.

### Settings sections

| Section | Controls |
| --- | --- |
| Appearance | Title, theme presets, custom colours, live sample statuses. |
| Execution and repos | Project concurrency limit, Review first/Automatic, enrolled repos and targets, link to onboarding. No laptop-wide limit. |
| Project Manager | Quiet/Focused/Verbose, brief draft and approved revision, conversation-based updates. |
| Agents and skills | List global and project-local entries. Create directly or import local files/folders with a preview; no Git URL or silent dependency installation. **Copy to this project** creates an independent copy, not a replacement. |
| Workflows | List global/local definitions, review Project Manager proposals, show phase order/parallelism/repair rules, and explicitly assign enabled agents to project workflow roles. Changing a default affects future runs, not a running one. |
| Tools and permissions | Show definition, source, intended access, and approval state. New project tools are proposed by the Project Manager only. Tool approval enables the definition, not access. Show task/project grants and revocation; show selected `.env` sources and variable names, never values. |

Global entries are read-only. An operator may ask the Project Manager to add project-local agents, skills, workflows, or tools. A proposal visible in chat and Settings is the same pending decision: approving one view updates the other. Show unmet dependencies clearly. A one-run specialist selection appears in the routing row and doesn't modify defaults.

## 8. Verification before handoff to a pilot

Future acceptance checks, not tests run in this session:

- From the Factory Floor, approve only one repo, act on a later decision before an older one, and see both task ownership and mixed progress correctly reflected in Workflows. Validate the same flow with a narrow main pane and keyboard only.
- Navigate while the Project Manager drawer is open; resize it with pointer and keyboard, close/reopen it, and retain the draft/context. Verify RTL isn't assumed in v1; the operator-facing drawer is on the right. Verify reduced motion removes spatial animation without losing feedback.
- Pause one agent, save an instruction, verify unrelated work continues, and resume without skipping approvals. Failed tool calls must still render collapsed.
- Exercise setup success, supporting-file approval, failing repo, empty project, stale approval, service disconnected/reconnected, dirty target, partial merge, and a completion reminder that clears when the summary is opened.
- Walk from an integration verdict to a restarted browser preview and back, including expired evidence. Add local capabilities and verify project isolation, protected global definitions, and explicit assignment.

Use the v4 mockup as the visual reference, not as product code. Future implementation should prioritise the real multi-repo pilot over decorative additions. No product code or implementation plan was started in this design session.
