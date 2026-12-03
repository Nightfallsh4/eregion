import { useEffect, useRef, useState, type ReactNode } from 'react';

const widthKey = 'esf.conversation.width';
const defaultWidth = 360;
const minWidth = 280;
function load(key: string) { try { return localStorage.getItem(key); } catch { return null; } }
function store(key: string, value: string | null) {
  try { if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value); } catch { /* optional browser preference */ }
}

export function useConversationView(id: string) {
  const key = `esf.conversation.clear.${id}`;
  const [boundary, setBoundary] = useState(() => load(key));
  return { boundary, clear(last: string) { store(key, last); setBoundary(last); }, restore() { store(key, null); setBoundary(null); } };
}

export function useSidebarWidth() {
  const [requested, setRequested] = useState(() => Number(load(widthKey)) || defaultWidth);
  const [viewport, setViewport] = useState(() => document.documentElement.clientWidth);
  useEffect(() => {
    const resize = () => setViewport(document.documentElement.clientWidth);
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);
  const max = Math.max(minWidth, viewport - 400);
  const clamp = (width: number) => Math.round(Math.max(minWidth, Math.min(max, width)));
  function resize(width: number) {
    setRequested(clamp(width));
    store(widthKey, String(clamp(width)));
  }
  return { width: clamp(requested), max, resize, reset: () => { setRequested(defaultWidth); store(widthKey, null); } };
}

export function ConversationSidebar({ open, label, close, sizing, children }: {
  open: boolean; label: string; close: () => void; sizing: ReturnType<typeof useSidebarWidth>; children: ReactNode;
}) {
  const drag = useRef<{ start: number; width: number } | null>(null);
  const endDrag = () => { drag.current = null; };
  return <aside id="conversation-sidebar" className="manager-drawer" hidden={!open} aria-labelledby="conversation-sidebar-title"
    onKeyDown={(event) => { if (event.key === 'Escape') close(); }}>
    <div className="drawer-resize" role="separator" aria-label="Resize conversation sidebar" aria-orientation="vertical" tabIndex={0}
      aria-valuemin={minWidth} aria-valuemax={sizing.max} aria-valuenow={sizing.width}
      onPointerDown={(event) => {
        if (!event.isPrimary || event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { start: event.clientX, width: sizing.width };
      }} onPointerMove={(event) => {
        if (drag.current && event.currentTarget.hasPointerCapture(event.pointerId)) sizing.resize(drag.current.width + drag.current.start - event.clientX);
      }} onPointerUp={endDrag} onPointerCancel={endDrag} onLostPointerCapture={endDrag} onDoubleClick={sizing.reset}
      onKeyDown={(event) => {
        const step = event.shiftKey ? 64 : 16;
        const width = { ArrowLeft: sizing.width + step, ArrowRight: sizing.width - step, Home: minWidth, End: sizing.max }[event.key as 'Home' | 'End' | 'ArrowLeft' | 'ArrowRight'];
        if (width === undefined) return;
        event.preventDefault(); sizing.resize(width);
      }} />
    <div className="drawer-heading"><h2 id="conversation-sidebar-title">{label}</h2>
      <div className="actions"><button className="secondary drawer-reset" onClick={sizing.reset}>Reset width</button><button className="secondary" onClick={close}>Close</button></div>
    </div>
    {children}
  </aside>;
}
