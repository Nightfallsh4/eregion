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
.primary-nav [aria-current=page] { border-bottom: 3px solid #e9bb4f; }
main { padding: clamp(1rem, 3vw, 3rem); }
h1, h2, h3 { font-family: var(--font-display); line-height: 1.1; }
h1 { font-size: clamp(2rem, 4vw, 3.5rem); margin-block: 0 var(--space-6); }
h2 { font-size: clamp(1.35rem, 2vw, 2rem); }
.workboard { display: grid; gap: var(--space-6); grid-template-columns: minmax(0, 1.65fr) minmax(18rem, .85fr); }
.workboard__work, .attention-panel, .activity { background: var(--surface); border: 1px solid var(--rule); padding: var(--space-4); }
.attention-panel { border-top: .35rem solid var(--attention); }
.project-group + .project-group, .work-row + .work-row { border-top: 1px solid var(--rule); }
.work-row { display: grid; gap: var(--space-1); padding: var(--space-3) 0; }
.work-row__meta, .meta { color: var(--muted); font-size: .9rem; }
.status { display: inline-flex; font-size: .85rem; font-weight: 700; gap: var(--space-1); width: fit-content; }
.status::before { content: '●'; }
.status--live { color: var(--brand); }.status--neutral { color: var(--muted); }.status--warning { color: var(--attention); }.status--danger { color: var(--danger); }.status--success { color: var(--success); }
.counts { display: flex; flex-wrap: wrap; gap: var(--space-3); list-style: none; margin: 0 0 var(--space-4); padding: 0; }
.counts a { font-weight: 700; }
.empty { color: var(--muted); padding: var(--space-6) 0; }
.alert { background: var(--danger-surface); border-inline-start: .3rem solid var(--danger); padding: var(--space-3); }
fieldset, form > p { border: 0; margin: var(--space-3) 0; padding: 0; }
label { display: grid; gap: var(--space-1); font-weight: 700; }
textarea { min-height: 8rem; width: min(100%, 48rem); }
pre, code { font-family: var(--font-mono); overflow-wrap: anywhere; white-space: pre-wrap; }
@media (max-width: 63.99rem) { .workboard { grid-template-columns: 1fr; } .attention-panel { order: -1; } }
@media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation-duration: .01ms !important; transition-duration: .01ms !important; } }
`;
