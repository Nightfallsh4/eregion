import { useState, type CSSProperties } from 'react';
import { accentInk, defaultAppearance, palettes, validPalette, type Appearance, type Palette } from '../../src/project/appearance.js';
import { conversationModes } from '../../src/project/conversation-policy.js';
import type { SendAction } from './ProjectManagerDrawer.js';

export function paletteStyle(palette: Palette): CSSProperties {
  return { '--canvas': palette.canvas, '--surface': palette.surface, '--inset': palette.inset, '--accent': palette.accent, '--accent-ink': accentInk(palette.accent) } as CSSProperties;
}

export function AppearanceSettings({ appearance = defaultAppearance, send, disabled }: { appearance?: Appearance; send: SendAction; disabled: boolean }) {
  const [draft, edit] = useState(appearance);
  const valid = validPalette(draft.custom);
  const palette = draft.theme === 'Custom' ? valid ? draft.custom : palettes.Foundry : palettes[draft.theme];
  return <section id="appearance"><h2>Appearance and Project Manager</h2>
    <form onSubmit={(event) => { event.preventDefault(); void send('appearance.settings', draft); }}>
      <label>Project title <input maxLength={80} required value={draft.title} onChange={(event) => edit({ ...draft, title: event.currentTarget.value })} /></label>
      <label>Theme <select aria-describedby="theme-hint" value={draft.theme} onChange={(event) => edit({ ...draft, theme: event.currentTarget.value as Appearance['theme'] })}>
        {[...Object.keys(palettes), 'Custom'].map((theme) => <option key={theme}>{theme}</option>)}
      </select></label>
      <p id="theme-hint" className="quiet-note">All themes use dark surfaces. Custom palettes must keep text and accent colours readable.</p>
      {draft.theme === 'Custom' && <fieldset><legend>Custom palette</legend><div className="palette-controls">{Object.entries(draft.custom).map(([role, value]) =>
        <label key={role}>{role} <input type="color" value={value} onChange={(event) => edit({ ...draft, custom: { ...draft.custom, [role]: event.currentTarget.value } })} /></label>)}</div>
        {!valid && <p role="status">Choose dark surfaces and a light accent with at least 4.5:1 contrast. Preview uses Foundry until the colours are readable.</p>}
      </fieldset>}
      <div className="palette-sample" style={paletteStyle(palette)} role="group" aria-label="Live theme preview">
        <div className="palette-sample-title"><strong>{draft.title || 'Project title'}</strong><span>Accent</span></div>
        <div className="actions"><span className="badge" data-status="needs-approval">Needs approval</span><span className="badge" data-status="running">Running</span><span className="badge" data-status="done">Landed</span><span className="badge" data-status="blocked">Blocked</span></div>
      </div>
      <label>Project Manager updates <select value={draft.conversation} onChange={(event) => edit({ ...draft, conversation: event.currentTarget.value as Appearance['conversation'] })}>
        {conversationModes.map((mode) => <option key={mode}>{mode}</option>)}
      </select></label>
      <p>Quiet shows decisions and blockers; Focused adds scope and outcomes; Verbose also shows workflow updates. History and desktop reminders are unchanged.</p>
      <button disabled={disabled || !draft.title.trim() || !valid}>Save project appearance and chat settings</button>
    </form>
  </section>;
}