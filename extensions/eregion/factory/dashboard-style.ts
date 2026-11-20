export const DASHBOARD_STYLE = `:root {
  color-scheme: dark;
  --canvas: #101419;
  --shell: #182129;
  --raised: #202b34;
  --text: #e6eef1;
  --muted: #a2b2bd;
  --rule: #3c505e;
  --control-border: #778c9a;
  --link: #b8dbea;
  --active: #c6ec7d;
  --active-ink: #1a2313;
  --success: #a8d9bb;
  --attention: #ffd078;
  --attention-surface: #322a1d;
  --attention-ink: #2b2012;
  --attention-text: #dccab0;
  --blocked: #efa887;
  --danger: #ffacac;
  --danger-surface: #3b2429;
  --focus: #a9daff;
  --disabled: #bbc7ce;
  --disabled-surface: #27333d;
  --display: 'Bahnschrift', 'DejaVu Sans', 'Trebuchet MS', sans-serif;
  --body: 'Segoe UI', 'DejaVu Sans', sans-serif;
  --mono: ui-monospace, 'SFMono-Regular', Consolas, monospace;
  --out: cubic-bezier(.25, 1, .5, 1);
}
* { box-sizing: border-box; }
[hidden] { display: none !important; }
body { margin: 0; background: var(--canvas); color: var(--text); font: 1rem/1.5 var(--body); font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
a { color: var(--link); text-underline-offset: .18em; }
a:hover { color: var(--text); }
button, input, select, textarea { font: inherit; }
button, .button, input, select { min-height: 44px; }
button, .button { display: inline-block; align-content: center; background: var(--active); border: 1px solid var(--active); border-radius: 2px; color: var(--active-ink); cursor: pointer; font-weight: 700; padding: .5rem .9rem; text-decoration: none; text-align: center; max-width: 100%; }
button:hover, .button:hover { background: var(--text); border-color: var(--text); color: var(--active-ink); }
.button--secondary, .project-filter button { background: var(--raised); border-color: var(--control-border); color: var(--text); }
.button--attention { color: var(--attention-ink); background: var(--attention); border-color: var(--attention); }
.button--deny { background: var(--danger-surface); border-color: var(--danger); color: var(--danger); }
.button--deny:hover { background: var(--danger); color: var(--danger-surface); }
button:disabled, button[aria-disabled=true], button[aria-disabled=true]:hover { background: var(--disabled-surface); border-color: var(--control-border); color: var(--disabled); cursor: not-allowed; }
:focus-visible { outline: 3px solid var(--focus); outline-offset: 3px; }
.skip-link { left: 1rem; padding: .5rem; position: fixed; top: -5rem; z-index: 2; }
.skip-link:focus { background: var(--shell); top: .5rem; }
.masthead { background: var(--shell); border-bottom: 1px solid var(--rule); padding: .6rem clamp(.875rem, 3.5vw, 3.5rem); }
.masthead__inner, main { margin-inline: auto; max-width: 86rem; }
.masthead__inner { align-items: center; display: flex; flex-wrap: wrap; gap: .25rem 1.5rem; }
.brand { color: var(--text); font: 800 1.2rem/1.2 var(--display); letter-spacing: -.04em; text-decoration: none; }
.brand::before { content: '▰'; content: '▰' / ''; color: var(--active); margin-right: .5rem; }
.primary-nav { display: flex; flex-wrap: wrap; gap: .15rem .3rem; }
.primary-nav a { align-content: center; color: var(--text); min-height: 44px; padding: .25rem .55rem; font-size: .9rem; text-decoration: none; }
.primary-nav a:hover { background: var(--raised); text-decoration: underline; }
.primary-nav [aria-current=page] { box-shadow: inset 0 -2px var(--active); font-weight: 700; }
.nav-count { color: var(--attention); }
.freshness { color: var(--muted); font-size: .8rem; margin: 0 0 0 auto; }
.freshness strong { color: var(--text); }
.sr-only { clip-path: inset(50%); block-size: 1px; inline-size: 1px; margin: -1px; overflow: hidden; position: absolute; white-space: nowrap; }
main { padding: clamp(.875rem, 3vw, 2.5rem); min-width: 0; }
h1, h2, h3 { font-family: var(--display); line-height: 1.16; }
h1 { font-size: clamp(2rem, 3.9vw, 3.6rem); letter-spacing: -.05em; margin: 0 0 1rem; }
h2 { font-size: clamp(1.35rem, 2.3vw, 2rem); letter-spacing: -.035em; margin: 0 0 .65rem; }
h3 { font-size: 1.13rem; margin: 0 0 .5rem; }
p { margin-block: .5rem; }
main > section + section { margin-top: 1.75rem; }
.instrument-label, .eyebrow { color: var(--muted); font-size: .75rem; font-weight: 700; letter-spacing: .115em; margin: 0 0 .35rem; text-transform: uppercase; }
.page-heading { align-items: center; display: flex; flex-wrap: wrap; gap: .25rem 1rem; justify-content: space-between; margin-bottom: .85rem; }
.page-heading h1 { margin: 0; }
.project-filter { align-items: end; display: flex; gap: .35rem; max-width: 100%; }
.project-filter label { align-items: center; display: flex; gap: .35rem; margin: 0; min-width: 0; font-size: .85rem; }
.project-filter button { font-size: .85rem; }
#attention { margin-block: 0 .85rem; }
.attention-quiet { color: var(--muted); font-size: .85rem; margin: 0; }
.attention-band { background: var(--attention-surface); border: 1px solid #83683f; border-top: 3px solid var(--attention); display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: .45rem 1.35rem; padding: .9rem clamp(.75rem, 2vw, 1.25rem); }
.attention-band .instrument-label { color: var(--attention); display: flex; gap: .25rem .65rem; flex-wrap: wrap; letter-spacing: .1em; }
.attention-band h2 span { font-size: .73rem; text-transform: none; letter-spacing: 0; }
.attention-task { font-size: clamp(1.13rem, 2.2vw, 1.57rem); font-weight: 800; line-height: 1.18; margin-block: .45rem .25rem; }
.attention-reason, .attention-question { margin: 0; }
.attention-question { font-weight: 700; }
.attention-band .meta { color: var(--attention-text); margin-block: .3rem 0; }
.attention-expiry { display: inline; }
.blocker-link { display: inline-block; color: var(--blocked); font-size: .85rem; margin-top: .35rem; }
.workboard { display: grid; gap: clamp(.9rem, 2.2vw, 1.8rem); grid-template-columns: minmax(0, 1fr) minmax(14rem, 26%); align-items: start; }
.workboard__work { background: var(--shell); border: 1px solid var(--rule); min-width: 0; }
.production-heading { border-bottom: 1px solid var(--rule); padding: .85rem clamp(.75rem, 2vw, 1.4rem); background-color: var(--raised); background-image: linear-gradient(90deg, #66819721 1px, transparent 1px), linear-gradient(#66819721 1px, transparent 1px); background-size: 24px 24px; }
.production-heading h2 { margin: 0; }
.production-heading .meta { margin: .16rem 0 0; }
.project-group, .factory-idle, .queue-preview { padding: .75rem clamp(.75rem, 2vw, 1.4rem); }
.project-group + .project-group, .queue-preview { border-top: 1px solid var(--rule); }
.queue-more:has(> summary:empty):not(:focus-within) { display: none; }
.project-group h3 strong { color: var(--text); font-size: .88rem; }
.factory-idle .button { margin-top: .35rem; }
.work-row { display: grid; gap: .3rem; padding: .45rem 0; }
.work-row + .work-row { border-top: 1px solid var(--rule); }
.work-row__title { align-items: baseline; display: flex; flex-wrap: wrap; gap: .25rem .8rem; justify-content: space-between; }
.work-row__title a { color: var(--text); }
.work-row__title a:hover { color: var(--link); }
.work-row__meta, .meta { color: var(--muted); font-size: .83rem; }
.work-row__meta, .work-row > p { margin: 0; }
.job-rows { display: flex; flex-wrap: wrap; gap: .35rem .65rem; list-style: none; margin: .15rem 0 0; padding: 0; }
.job-rows:empty { display: none; }
.job-rows li { background: var(--canvas); padding: .18rem .45rem; border: 1px solid var(--rule); font-size: .84rem; }
.job-rows strong { margin-inline-end: .24rem; }
.production-line { min-width: 0; }
.production-line__steps { display: grid; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); gap: .25rem; margin: .25rem 0 0; padding: 0; list-style: none; }
.checkpoint-track { display: block; height: .38rem; background: var(--rule); position: relative; overflow: hidden; }
[data-checkpoint-state=completed] .checkpoint-track { background: var(--success); }
[data-checkpoint-state=active] .checkpoint-track { background: var(--active); }
[data-checkpoint-state=paused] .checkpoint-track { background: var(--blocked); }
.checkpoint-label { display: block; margin-top: .25rem; color: var(--muted); font-size: .78rem; line-height: 1.3; }
[data-checkpoint-state=active] .checkpoint-label { color: var(--active); }
[data-checkpoint-state=paused] .checkpoint-label { color: var(--blocked); }
.checkpoint-mark { margin-inline-end: .22rem; font-weight: 700; }
.rail-context { display: flex; flex-wrap: wrap; gap: .15rem .8rem; color: var(--muted); font-size: .79rem; margin-block: .35rem 0; }
.rail-context strong { color: var(--text); }
.rail-hold { color: var(--blocked); }
.status { display: inline-flex; align-items: baseline; font-size: .82rem; font-weight: 700; gap: .28rem; width: fit-content; }
.status--live { color: var(--active); }.status--neutral { color: var(--muted); }.status--warning { color: var(--attention); }.status--blocked { color: var(--blocked); }.status--danger { color: var(--danger); }.status--success { color: var(--success); }
.status::before { content: '–'; content: '–' / ''; }
.status--live::before { content: '●'; content: '●' / ''; }.status--warning::before { content: '◆'; content: '◆' / ''; }.status--blocked::before { content: 'Ⅱ'; content: 'Ⅱ' / ''; }.status--danger::before { content: '×'; content: '×' / ''; }.status--success::before { content: '✓'; content: '✓' / ''; }
.activity { border-top: 2px solid var(--rule); padding-block: .85rem; }
.activity ol { list-style: none; padding: 0; margin: 0; }
.activity li { border-top: 1px solid var(--rule); padding: .6rem 0; font-size: .86rem; }
.activity li p { margin: .16rem 0; }
.empty { color: var(--muted); padding: .15rem 0; }
.alert { background: var(--danger-surface); color: var(--text); border-inline-start: .25rem solid var(--danger); padding: .65rem .75rem; }
fieldset, form > p { border: 0; margin: .75rem 0; padding: 0; }
label { display: grid; gap: .3rem; font-weight: 700; }
input:not([type=hidden]), select, textarea { background: var(--canvas); border: 1px solid var(--control-border); color: var(--text); border-radius: 2px; max-width: 100%; min-width: 0; padding: .45rem .55rem; }
textarea { min-height: 7rem; width: min(100%, 48rem); }
pre, code { font-family: var(--mono); overflow-wrap: anywhere; white-space: pre-wrap; }
summary { cursor: pointer; padding-block: .4rem; }
form details { margin-bottom: 1rem; }
form label { margin-bottom: .6rem; }
.sign-in, .task-intake { background: var(--shell); border: 1px solid var(--rule); border-top: .25rem solid var(--active); max-width: 48rem; padding: clamp(.875rem, 3vw, 2.5rem); }
.sign-in { margin: 2rem auto; max-width: 34rem; }
.decision-card { background: var(--shell); border: 1px solid var(--rule); max-width: 62rem; padding: clamp(.75rem, 2.3vw, 1.5rem); }
.decision-card form { max-width: 46rem; }
.decision-card + .decision-card { margin-top: .65rem; }
.decision-card[data-state=actionable] { border-top: 2px solid var(--attention); }
.decision-card h3 { font-size: clamp(1.25rem, 2.2vw, 1.65rem); margin: .25rem 0 .55rem; }
.decision-kicker { color: var(--muted); font-size: .85rem; margin: 0; }
.decision-routing { padding-block: .5rem; color: var(--text); }
.decision-confirmation { border-block: 1px solid var(--rule); margin-block: .5rem; padding-block: .45rem .75rem; }
.decision-confirmation button { margin-block: .15rem; }
.decision-confirmation form label { margin-top: .55rem; }
.decision-queue:has(.decision-card) { margin-bottom: 1.5rem; }
.decision-queue .empty:empty { display: none; }
.decision-secondary { border-block-start: 1px solid var(--rule); max-width: 62rem; }
.decision-secondary > summary { color: var(--muted); padding-block: .7rem; }
.breadcrumb { color: var(--muted); font-size: .9rem; margin-bottom: .55rem; }
.task-heading { margin-bottom: 1rem; }
.task-heading h1 { margin-bottom: .4rem; }
.task-line { background: var(--shell); border: 1px solid var(--rule); max-width: 62rem; padding: clamp(.8rem, 2.2vw, 1.6rem); }
.task-line .checkpoint-track { height: .55rem; }
.task-line .checkpoint-label { font-size: .9rem; }
.detail-section { padding-block: .85rem; max-width: 62rem; }
.detail-section h2, .operations-section h2 { font-size: clamp(1.15rem, 1.8vw, 1.55rem); }
.page-lead { color: var(--muted); margin-bottom: 1rem; }
.operations-layout { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, .48fr); gap: 1.25rem; align-items: start; }
.operations-section { border-top: 1px solid var(--rule); padding: .85rem 0; }
.operations-section li + li { margin-top: .5rem; }
.operations-section li form { margin-block: .35rem; }
.operations-layout aside { background: var(--shell); padding: .85rem; }
[data-retained-draft] { margin-block: .75rem; }
@media (max-width: 58rem) {
  .workboard, .operations-layout { grid-template-columns: minmax(0, 1fr); }
  .freshness { margin-inline-start: 0; }
}
@media (max-width: 36rem) {
  .masthead__inner { align-items: flex-start; flex-direction: column; }
  .primary-nav { gap: 0 .15rem; }
  .primary-nav a { font-size: .82rem; padding-inline: .2rem; }
  .page-heading { gap: .35rem; }
  .attention-band { grid-template-columns: minmax(0, 1fr); }
  .attention-band .button { justify-self: start; }
}
[data-sweeping] [data-milestone=repository][data-checkpoint-state=active] .checkpoint-track::after {
  animation: worker-sweep 2s linear infinite;
  background: var(--active-ink); content: ''; position: absolute; inset: 0; opacity: .48;
}
[data-progress-signal=milestone] .checkpoint-track { animation: checkpoint-arrival 280ms var(--out) both; transform-origin: left; }
[data-progress-signal=completed] .status--success::before { animation: job-arrival 220ms var(--out) both; }
[data-progress-signal=decision] { animation: decision-arrival 240ms var(--out) both; }
@keyframes worker-sweep { from { transform: translateX(-100%) scaleX(.23); } to { transform: translateX(100%) scaleX(.23); } }
@keyframes checkpoint-arrival { from { opacity: .62; transform: scaleX(.74); } to { opacity: 1; transform: none; } }
@keyframes job-arrival { from { opacity: .6; transform: scale(.65); } to { opacity: 1; transform: none; } }
@keyframes decision-arrival { from { opacity: .85; transform: translateY(.15rem); } to { opacity: 1; transform: none; } }
@media (forced-colors: active) {
  .checkpoint-track { border: 1px solid CanvasText; }
  [data-checkpoint-state=completed] .checkpoint-track, [data-checkpoint-state=active] .checkpoint-track { background: Highlight; forced-color-adjust: none; }
  .primary-nav [aria-current=page] { text-decoration: underline double; }
  :focus-visible { outline-color: Highlight; }
  [data-sweeping] .checkpoint-track::after { animation: none !important; content: none !important; }
}
@media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation: none !important; transition: none !important; } }
`;
