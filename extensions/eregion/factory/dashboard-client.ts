// Dashboard-owned static script. Task/decision content is always rendered as data.
export const DASHBOARD_CLIENT = String.raw`
(() => {
  const root = document.querySelector('main[data-cursor]');
  if (!root) return;
  let cursor = Number(root.dataset.cursor);
  let pendingRefresh = false;
  document.addEventListener('input', (event) => {
    const form = event.target.closest('form');
    if (form) form.dataset.dirty = 'true';
  });
  async function poll() {
    try {
      const response = await fetch('/api/events?after=' + cursor, { cache: 'no-store' });
      if (!response.ok) return;
      const frame = await response.json();
      if (frame.events.length || frame.gap || pendingRefresh) {
        const page = await fetch(location.pathname, { cache: 'no-store' });
        if (!page.ok) return;
        const next = new DOMParser().parseFromString(await page.text(), 'text/html');
        pendingRefresh = false;
        for (const region of root.querySelectorAll('[data-live]')) {
          const fresh = next.getElementById(region.id);
          if (!fresh || region.innerHTML === fresh.innerHTML) continue;
          if (region.contains(document.activeElement) || region.querySelector('form[data-dirty]')) {
            pendingRefresh = true;
            continue;
          }
          region.replaceChildren(...fresh.childNodes);
        }
      }
      cursor = frame.nextCursor;
    } catch { /* A later poll will recover or the operator can reload. */ }
    finally { setTimeout(poll, 2000); }
  }
  setTimeout(poll, 2000);
})();`;
