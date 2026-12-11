// Any text cut short with an ellipsis shows its full text on hover, without
// every component having to remember a `title`. Runs once for the whole app.
//
// On mouse over, the nearest truncated element (CSS text-overflow: ellipsis
// and actually overflowing) gets a title with its full text. A title someone
// set on purpose always wins.
const MARK = 'autoTip';

function truncated(el: HTMLElement) {
  return getComputedStyle(el).textOverflow === 'ellipsis' && el.scrollWidth > el.clientWidth + 1;
}

export function installAutoTips() {
  if ((window as any).__gjAutoTips) return;
  (window as any).__gjAutoTips = true;
  document.addEventListener(
    'mouseover',
    (e) => {
      let el = e.target as HTMLElement | null;
      for (let i = 0; el && el !== document.body && i < 4; i++, el = el.parentElement) {
        if (!(el instanceof HTMLElement)) return;
        if (el.title && !el.dataset[MARK]) return; // a real tooltip is already there
        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) return;
        if (truncated(el)) {
          const text = (el.innerText || el.textContent || '').trim();
          if (text && el.title !== text) {
            el.title = text;
            el.dataset[MARK] = '1';
          }
          return;
        }
        if (el.dataset[MARK]) {
          // Not truncated any more (pane got wider): drop the stale tooltip.
          el.removeAttribute('title');
          delete el.dataset[MARK];
        }
      }
    },
    { passive: true },
  );
}
