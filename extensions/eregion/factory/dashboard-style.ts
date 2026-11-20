export const DASHBOARD_STYLE = `:root {
  color-scheme: light;
  --paper: #f4f1e8;
  --surface: #fdfaf3;
  --ink: #182623;
  --muted: #52635e;
  --rule: #bdc5b6;
  --brand: #145a53;
  --brand-ink: #073b36;
  --attention: #81560b;
  --attention-surface: #fff1c9;
  --danger: #8b3428;
  --danger-surface: #f9dfd4;
  --success: #28633c;
  --focus: #005fcc;
  --masthead-focus: #efc563;
  --ease-out-quart: cubic-bezier(.25, 1, .5, 1);
  --press: 120ms;
  --status-change: 220ms;
  --decision-reveal: 180ms;
  --space-1: .25rem;
  --space-2: .5rem;
  --space-3: .75rem;
  --space-4: 1rem;
  --space-6: 1.5rem;
  --space-8: 2rem;
  --font-display: Georgia, 'Times New Roman', serif;
  --font-body: 'Gill Sans', 'Trebuchet MS', sans-serif;
  --font-mono: ui-monospace, 'SFMono-Regular', Consolas, monospace;
}
@supports (color: oklch(50% 0 0)) {
  :root {
    --paper: oklch(95.80% 0.0124 91.52);
    --surface: oklch(98.55% 0.0098 87.47);
    --ink: oklch(25.47% 0.0200 179.82);
    --muted: oklch(48.38% 0.0222 175.63);
    --rule: oklch(81.30% 0.0224 130.06);
    --brand: oklch(42.41% 0.0675 185.08);
    --brand-ink: oklch(31.87% 0.0522 185.12);
    --attention: oklch(48.85% 0.0994 73.94);
    --attention-surface: oklch(95.92% 0.0540 91.03);
    --danger: oklch(44.65% 0.1214 30.38);
    --danger-surface: oklch(92.19% 0.0325 44.36);
    --success: oklch(44.95% 0.0888 152.24);
    --focus: oklch(50.69% 0.1855 257.73);
    --masthead-focus: oklch(84.11% 0.1257 86.27);
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--paper); color: var(--ink); font: 1rem/1.5 var(--font-body); }
a { color: var(--brand-ink); text-underline-offset: .15em; }
a:hover { color: var(--brand); }
button, input, select, textarea { font: inherit; }
button, input, select { min-height: 2.75rem; }
button { background: var(--brand); border: 1px solid var(--brand); color: var(--surface); cursor: pointer; padding: var(--space-2) var(--space-4); }
button:hover { background: var(--brand-ink); }
button:disabled { cursor: not-allowed; opacity: .6; }
:focus-visible { outline: 3px solid var(--focus); outline-offset: 3px; }
.skip-link { left: var(--space-4); padding: var(--space-2); position: fixed; top: -5rem; z-index: 2; }
.skip-link:focus { background: var(--surface); top: var(--space-2); }
.masthead { background: var(--ink); color: var(--surface); padding: var(--space-3) clamp(1rem, 4vw, 4rem); }
.masthead__inner, main { margin-inline: auto; max-width: 82rem; }
.masthead__inner { align-items: center; display: flex; flex-wrap: wrap; gap: var(--space-3) var(--space-6); justify-content: space-between; }
.brand { color: inherit; font: 700 1.3rem/1 var(--font-display); text-decoration: none; }
.primary-nav { display: flex; flex-wrap: wrap; gap: var(--space-2); }
.primary-nav a { color: var(--surface); min-height: 2.75rem; padding: var(--space-2); }
.primary-nav [aria-current=page] { box-shadow: inset 0 -3px var(--masthead-focus); }
.masthead :focus-visible { outline-color: var(--masthead-focus); }
.freshness { font-size: .875rem; margin: 0; }
.freshness a { color: inherit; }
.sr-only { clip-path: inset(50%); block-size: 1px; inline-size: 1px; margin: -1px; overflow: hidden; position: absolute; white-space: nowrap; }
main { padding: clamp(1rem, 3vw, 3rem); }
h1, h2, h3 { font-family: var(--font-display); line-height: 1.1; }
h1 { font-size: clamp(2rem, 4vw, 3.5rem); margin-block: 0 var(--space-6); }
h2 { font-size: clamp(1.35rem, 2vw, 2rem); }
.workboard { display: grid; gap: var(--space-6); grid-template-columns: minmax(0, 1.65fr) minmax(18rem, .85fr); }
.workboard__work, .attention-panel, .activity { background: var(--surface); border: 1px solid var(--rule); padding: var(--space-4); }
.attention-panel { border-top: .35rem solid var(--attention); align-self: start; }
.attention-panel h2 { margin-top: 0; }
.project-group h3 { margin: var(--space-3) 0 0; }
.project-group + .project-group, .work-row + .work-row { border-top: 1px solid var(--rule); }
.work-row { display: grid; gap: var(--space-1); padding: var(--space-3) 0; }
.work-row__meta, .meta { color: var(--muted); font-size: .9rem; }
.status { display: inline-flex; font-size: .85rem; font-weight: 700; gap: var(--space-1); width: fit-content; }
.status--live { color: var(--brand); }.status--neutral { color: var(--muted); }.status--warning { color: var(--attention); }.status--danger { color: var(--danger); }.status--success { color: var(--success); }
.counts { display: flex; flex-wrap: wrap; gap: var(--space-3); list-style: none; margin: 0 0 var(--space-4); padding: 0; }
.counts a { font-weight: 700; }
.empty { color: var(--muted); padding: var(--space-6) 0; }
.alert { background: var(--danger-surface); border-inline-start: .3rem solid var(--danger); padding: var(--space-3); }
fieldset, form > p { border: 0; margin: var(--space-3) 0; padding: 0; }
label { display: grid; gap: var(--space-1); font-weight: 700; }
textarea { min-height: 8rem; width: min(100%, 48rem); }
pre, code { font-family: var(--font-mono); overflow-wrap: anywhere; white-space: pre-wrap; }
body { overflow-wrap: anywhere; }
.brand:hover { color: var(--surface); }
.primary-nav a:last-child { background: var(--surface); color: var(--ink); font-weight: 700; text-decoration: none; }
.primary-nav a:last-child:hover { background: var(--paper); text-decoration: underline; }
main { min-width: 0; }
main > section + section { margin-top: var(--space-8); }
section h2 { margin-top: 0; }
.activity { margin-top: var(--space-6); }
.activity > section + section { border-top: 1px solid var(--rule); margin-top: var(--space-4); padding-top: var(--space-4); }
.eyebrow { color: var(--muted); font-size: .85rem; font-weight: 700; letter-spacing: .12em; margin: 0 0 var(--space-2); text-transform: uppercase; }
.page-heading { align-items: start; display: flex; flex-wrap: wrap; gap: 0 var(--space-6); justify-content: space-between; margin-bottom: var(--space-4); }
.page-heading h1 { margin-bottom: var(--space-2); }
.project-filter { align-items: end; display: flex; flex-wrap: wrap; gap: var(--space-2); max-width: 100%; }
input:not([type=hidden]), select, textarea { background: var(--surface); border: 1px solid var(--muted); color: var(--ink); max-width: 100%; min-width: 0; padding: var(--space-2); }
summary { cursor: pointer; padding-block: var(--space-2); }
form details { margin-bottom: var(--space-4); }
form label { margin-bottom: var(--space-2); }
.project-filter label { margin: 0; min-width: 0; }
.sign-in, .task-intake { background: var(--surface); border: 1px solid var(--rule); border-top: .35rem solid var(--brand); max-width: 48rem; padding: clamp(1rem, 4vw, 3rem); }
.sign-in { margin: var(--space-8) auto; max-width: 34rem; }
.decision-card { background: var(--surface); border: 1px solid var(--rule); max-width: 60rem; padding: var(--space-4); }
.decision-card > p { margin-block: var(--space-3); }
.decision-card form { max-width: 42rem; }
.decision-card > p:first-of-type { margin-top: 0; }
.decision-card + .decision-card { margin-top: var(--space-3); }
.decision-card[data-state=actionable] { border-top: .25rem solid var(--attention); }
.decision-card h3 { font-size: 1.45rem; margin: var(--space-2) 0; }
.button--deny { background: var(--surface); border-color: var(--danger); color: var(--danger); }
.button--deny:hover { background: var(--danger-surface); }
.status::before { content: '–'; content: '–' / ''; }
.status--live::before { content: '●'; content: '●' / ''; }.status--warning::before { content: '◆'; content: '◆' / ''; }.status--danger::before { content: '×'; content: '×' / ''; }.status--success::before { content: '✓'; content: '✓' / ''; }
.work-row__title { align-items: baseline; display: flex; flex-wrap: wrap; gap: var(--space-1) var(--space-3); justify-content: space-between; }
.work-row__meta, .work-row > p { margin: 0; }
.job-rows { list-style: none; margin: var(--space-2) 0 0; padding: 0; }
.job-rows:empty { display: none; }
.job-rows li { border-top: 1px solid var(--rule); padding: var(--space-2) 0 0; }
[data-retained-draft] { margin-block: var(--space-3); }
button { transition: transform var(--press) var(--ease-out-quart); }
button:active:not(:disabled, [aria-disabled=true]) { transform: translateY(1px); }
button[aria-disabled=true] { cursor: not-allowed; }
[data-signal=changed] { position: relative; }
[data-signal=changed]::after { animation: status-signal var(--status-change) var(--ease-out-quart) both; background: var(--brand); content: ''; inset: var(--space-2) auto var(--space-2) -.375rem; position: absolute; width: .1875rem; pointer-events: none; }
[data-signal=completed] .status--success::before { animation: status-signal var(--status-change) var(--ease-out-quart) both; }
[data-signal=decision] { animation: decision-reveal var(--decision-reveal) var(--ease-out-quart) both; }
@keyframes status-signal { from { opacity: .25; transform: scale(.75); } to { opacity: 1; transform: none; } }
@keyframes decision-reveal { from { opacity: .75; transform: translateY(.1875rem); } to { opacity: 1; transform: none; } }
.narrow-summary { display: none; }
@media (max-width: 63.99rem) {
  .workboard { grid-template-columns: minmax(0, 1fr); }
  .narrow-summary:not(:empty) { background: var(--attention-surface); display: block; margin-bottom: var(--space-4); padding: var(--space-2) var(--space-3); }
  .narrow-summary p { margin: 0; }
}
@media (max-width: 36rem) {
  .masthead__inner { align-items: start; flex-direction: column; gap: var(--space-2); }
  .primary-nav { font-size: .9375rem; gap: var(--space-1); }
  .primary-nav a { align-content: center; padding-inline: var(--space-1); }
  .primary-nav a:last-child { padding-inline: var(--space-2); }
  .counts { font-size: .9375rem; gap: var(--space-1) var(--space-3); }
}
@media (forced-colors: active) { .status, .decision-card { border-color: CanvasText; } .primary-nav [aria-current=page] { text-decoration-line: underline; text-decoration-style: double; } }
@media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation: none !important; transition: none !important; } button:active:not(:disabled, [aria-disabled=true]) { transform: none; } }
`;
