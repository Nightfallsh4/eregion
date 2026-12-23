import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { DrawerResizeState } from './useDrawerResize.js';

function load(key: string) { try { return localStorage.getItem(key); } catch { return null; } }
function store(key: string, value: string | null) {
  try { if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value); } catch { /* optional browser preference */ }
}

export function useConversationView(id: string) {
  const key = `esf.conversation.clear.${id}`;
  const [boundary, setBoundary] = useState(() => load(key));
  return { boundary, clear(last: string) { store(key, last); setBoundary(last); }, restore() { store(key, null); setBoundary(null); } };
}

export function ConversationSidebar({ open, label, close, sizing, children }: {
  open: boolean; label: string; close: () => void; sizing: DrawerResizeState; children: ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (open) heading.current?.focus({ preventScroll: true }); }, [open]);
  return <aside id="conversation-sidebar" className="manager-drawer" data-open={open} inert={!open} aria-hidden={!open} aria-labelledby="conversation-sidebar-title"
    onKeyDown={(event) => { if (event.key === 'Escape') close(); }}>
    <div className="drawer-heading"><h2 id="conversation-sidebar-title" ref={heading} tabIndex={-1}>{label}</h2>
      <div className="actions"><button className="secondary drawer-reset" onClick={sizing.reset}>Reset width</button><button className="secondary" onClick={close}>Close</button></div>
    </div>
    <div className="drawer-resize" role="separator" aria-label="Resize conversation sidebar" aria-orientation="vertical" tabIndex={0}
      aria-valuemin={sizing.min} aria-valuemax={sizing.max} aria-valuenow={sizing.width} {...sizing.grip} />
    {children}
  </aside>;
}