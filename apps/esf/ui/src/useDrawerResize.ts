import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';

export type DrawerResizeOptions = { storageKey?: string; defaultWidth?: number; minimumWidth?: number };
export type DrawerResizeState = ReturnType<typeof useDrawerResize>;

export function useDrawerResize({ storageKey = 'esf.conversation.width', defaultWidth = 342, minimumWidth = 280 }: DrawerResizeOptions = {}) {
  const [requested, setRequested] = useState(() => {
    try { return Number(localStorage.getItem(storageKey)) || defaultWidth; } catch { return defaultWidth; }
  });
  const [viewport, setViewport] = useState(() => document.documentElement.clientWidth);
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ start: number; width: number } | null>(null);
  useEffect(() => {
    const resize = () => setViewport(document.documentElement.clientWidth);
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, []);
  const available = viewport > 860 ? Math.min(680, viewport - 520) : Math.min(680, Math.max(0, viewport - 12));
  const min = Math.min(minimumWidth, available);
  const max = Math.max(min, available);
  const clamp = (width: number) => Math.round(Math.max(min, Math.min(max, width)));
  const width = clamp(requested);
  function save(value: number) {
    try { localStorage.setItem(storageKey, String(value)); } catch { /* optional browser preference */ }
  }
  function reset() {
    setRequested(defaultWidth);
    try { localStorage.removeItem(storageKey); } catch { /* optional browser preference */ }
  }
  function endDrag(event: PointerEvent<HTMLDivElement>) {
    if (!drag.current) return;
    if (event.type === 'pointerup') save(clamp(drag.current.width + drag.current.start - event.clientX));
    drag.current = null;
    setDragging(false);
  }
  return { width, min, max, reset, dragging, grip: {
    onPointerDown(event: PointerEvent<HTMLDivElement>) {
      if (!event.isPrimary || event.button !== 0) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      drag.current = { start: event.clientX, width };
      setDragging(true);
    },
    onPointerMove(event: PointerEvent<HTMLDivElement>) {
      if (drag.current && event.currentTarget.hasPointerCapture(event.pointerId)) setRequested(clamp(drag.current.width + drag.current.start - event.clientX));
    },
    onPointerUp: endDrag, onPointerCancel: endDrag, onLostPointerCapture: endDrag, onDoubleClick: reset,
    onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
      const step = event.shiftKey ? 64 : 16;
      const next = { ArrowLeft: width + step, ArrowRight: width - step, Home: min, End: max }[event.key as 'Home' | 'End' | 'ArrowLeft' | 'ArrowRight'];
      if (next === undefined) return;
      event.preventDefault(); setRequested(clamp(next)); save(clamp(next));
    },
  } };
}