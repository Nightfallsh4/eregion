# ESF UI audit and redesign

**Verdict before redesign:** The Factory Floor was functional, but it relied on conventions that made it look generic: four separately framed metrics, repeated accent treatments, tracked uppercase eyebrows, striped approval decoration, and similarly weighted calls to action. The real product already supplied a better visual subject: a task moves through approval, execution, integration review, and landing.

## Design direction

- **Product:** A local workspace for assigning, approving, and verifying repository work.
- **Character:** Quiet, precise, utilitarian.
- **Material:** Graphite and fine rules, with semantic amber for operator attention.
- **Focal point:** The production sequence and the decision that needs the operator next.
- **Signature:** Numbered stations that follow work from approval to landing.

## Prioritized findings

| Priority | Before | Impact | Implementation |
| --- | --- | --- | --- |
| High · hierarchy | The Project Manager toggle, approval buttons, and secondary brief actions competed for attention; the approval panel had both an edge stripe and a hatched ornament. | A pending approval was harder to distinguish from navigation and optional work. | Quiet outline chrome, neutral filled primary actions, an amber decision count, and secondary styling for the optional brief. |
| High · keyboard and responsive | The conversation toggle opened the drawer without moving keyboard focus to it; narrow workflow views restyled the table as stacked blocks and visually hid the headers. | Keyboard users had to traverse the page to reach the supplied context; compact layouts lost visible column labels. | Add skip navigation, move focus into the drawer and restore it on close, keep visible column headers in a locally scrollable, keyboard-focusable table. |
| Medium · visual system | Two stylesheets repeated dark-palette rules with varying spacing, bold controls, tinted backgrounds, and frequent badge borders. | Similar surfaces looked unrelated across the dashboard and its detail views. | Shared surface, text, focus, and control tokens; sentence case; locally bundled IBM Plex Sans; monospaced technical metadata; custom dark palettes checked on save. |
| Medium · motion and rendering | Live count changes replayed a sweeping highlight across individual cards, with extra component state used to track those changes. | Motion competed with reading the new values. | Remove count sweeps, keep one subdued fade for updated task rows, and retain static decision feedback under reduced motion. |
| Medium · empty states | An empty task filter could show nothing, and the approval/execution regions lost their structure when idle. | An empty result could look like a broken view rather than a clear queue. | Distinguish idle approvals, no tasks, and filters with no matches; label capacity using real slots in use. |

## What to keep

The approval queue already surfaced real decisions in context, the Project Manager drawer preserved a draft across navigation, and task status already had text labels. The redesign keeps those behaviors, plus existing routes and portable theme names. It does not introduce new approval rules or simulated metrics.

## Verification and scope

Compared the Chromium fixture before and after at desktop size and inspected the responsive Factory Floor at 390 px. Browser coverage includes 320 px reflow, a light system preference, custom palette rejection, reduced motion, and conversation resizing. In the three presets, the weakest checked contrast for primary text, muted text, accent, and semantic status colours across the three surfaces is 7.81:1. This is a targeted UI audit, not a full assistive-technology or cross-browser certification.

Method: Eregion’s `audit`, `critique`, and `unslop` skills; `unslop` by [Damir Sokolovsky](https://heydamir.design/unslop).
