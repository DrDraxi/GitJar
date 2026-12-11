// Runs inside the page. Finds UI that is cut off, overflowing or truncated
// without a way to read the full text. Returns a list of findings.
//
// Mark an element with data-audit-ignore when clipping is intended
// (e.g. a code view that scrolls sideways on purpose).
() => {
  const out = [];
  const seen = new Set();
  const vw = document.documentElement.clientWidth;
  const vh = document.documentElement.clientHeight;
  // Containers that are meant to scroll sideways.
  const SCROLL_OK = '[data-audit-ignore], .diff, .diff-view, pre, code, textarea, .log-view, .tabs-scroll, .graph, .cm-editor';

  const describe = (el) => {
    const cls = typeof el.className === 'string' ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 3).join('.') : '';
    const text = (el.innerText || el.value || el.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 60);
    return `${el.tagName.toLowerCase()}${cls ? '.' + cls : ''}${text ? ` "${text}"` : ''}`;
  };
  const hidden = (el) => {
    for (let e = el; e && e !== document.body; e = e.parentElement) {
      const s = getComputedStyle(e);
      if (s.display === 'none' || s.visibility === 'hidden' || +s.opacity === 0) return true;
    }
    return false;
  };
  const hasText = (el) => [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
  const add = (kind, el, extra) => {
    // Report each spot once: skip if an ancestor already has the same finding.
    for (let e = el.parentElement; e; e = e.parentElement) if (seen.has(kind + '|' + e.dataset.auditId)) return;
    el.dataset.auditId ||= String(Math.random()).slice(2);
    seen.add(kind + '|' + el.dataset.auditId);
    const r = el.getBoundingClientRect();
    out.push({ kind, el: describe(el), rect: [r.x, r.y, r.width, r.height].map(Math.round), ...extra });
  };
  const tooltipNear = (el) => {
    for (let e = el, i = 0; e && i < 4; e = e.parentElement, i++) if (e.title || e.getAttribute('aria-label') || e.dataset.tip) return true;
    return false;
  };

  for (const el of document.querySelectorAll('body *')) {
    if (el.closest('[data-audit-ignore], svg')) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue;
    if (hidden(el)) continue;
    const s = getComputedStyle(el);

    // Text cut off inside its own box without an ellipsis.
    const ox = s.overflowX, oy = s.overflowY;
    // (An ellipsis does nothing for text sitting directly in a flex or grid
    // container, so that counts as cut off too.)
    const boxy = /flex|grid/.test(s.display);
    if (hasText(el) && (ox === 'hidden' || ox === 'clip') && el.scrollWidth > el.clientWidth + 1 && (s.textOverflow !== 'ellipsis' || boxy))
      add('clipped-text', el, { by: el.scrollWidth - el.clientWidth });
    if (hasText(el) && (oy === 'hidden' || oy === 'clip') && el.scrollHeight > el.clientHeight + 2 && s.webkitLineClamp === 'none')
      add('clipped-text-vertical', el, { by: el.scrollHeight - el.clientHeight });

    // Truncated with an ellipsis, but nothing shows the full text. (The app
    // adds a tooltip to any truncated text on hover: src/lib/autoTips.ts.)
    if (!window.__gjAutoTips && s.textOverflow === 'ellipsis' && el.scrollWidth > el.clientWidth + 1 && !tooltipNear(el)) add('truncated-no-tooltip', el, {});

    // Sticking out of whatever clips it (the "button cut off" case), or out
    // of the window when nothing in between clips it.
    if (s.position !== 'fixed' && (el.matches('button, input, select, textarea, a, label, .btn, .pill, .chip, .badge') || hasText(el))) {
      let clip = null;
      for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
        const as = getComputedStyle(a);
        if (as.position === 'fixed') break;
        if (as.overflowX !== 'visible') {
          clip = a;
          break;
        }
      }
      if (clip) {
        const cs = getComputedStyle(clip);
        // Inside a container that truncates with an ellipsis: that's by design.
        const truncates = cs.textOverflow === 'ellipsis' && !/flex|grid/.test(cs.display);
        if ((cs.overflowX === 'hidden' || cs.overflowX === 'clip') && !truncates) {
          const ar = clip.getBoundingClientRect();
          if (r.right > ar.right + 1 || r.left < ar.left - 1)
            add('cut-off', el, { by: Math.round(Math.max(r.right - ar.right, ar.left - r.left)), container: describe(clip) });
        }
      } else if (r.right > vw + 1 || r.left < -1) {
        add('off-screen', el, { by: Math.round(Math.max(r.right - vw, -r.left)) });
      }
    }

    // Panels that scroll sideways although they shouldn't.
    if ((ox === 'auto' || ox === 'scroll') && el.scrollWidth > el.clientWidth + 1 && !el.closest(SCROLL_OK) && !el.matches(SCROLL_OK))
      add('h-scroll', el, { by: el.scrollWidth - el.clientWidth });
  }
  // Spilling out of its pane or box into the neighbour (nothing clips it, so
  // it's drawn over the next pane).
  const PANES = '.workspace > :not(.resizer), .topbar, .modal, .ctx-menu, .pr-toolbar, .diff-head, .dialog, .popover, .settings-pop';
  for (const pane of document.querySelectorAll(PANES)) {
    if (hidden(pane)) continue;
    const pr = pane.getBoundingClientRect();
    for (const el of pane.querySelectorAll('*')) {
      if (el.closest('[data-audit-ignore], svg') || hidden(el)) continue;
      if (!(el.matches('button, input, select, textarea, a, .btn') || hasText(el))) continue;
      let clipped = false;
      for (let a = el.parentElement; a && a !== pane; a = a.parentElement) {
        const as = getComputedStyle(a);
        if (as.overflowX !== 'visible' || as.position === 'fixed' || as.position === 'absolute') {
          clipped = true;
          break;
        }
      }
      if (clipped || ['absolute', 'fixed'].includes(getComputedStyle(el).position)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 1) continue;
      if (r.right > pr.right + 1 || r.left < pr.left - 1) add('outside-pane', el, { by: Math.round(Math.max(r.right - pr.right, pr.left - r.left)), container: describe(pane) });
    }
  }

  // Controls drawn on top of each other (a toolbar too full for its row).
  const floating = (el) => {
    for (let e = el; e && e !== document.body; e = e.parentElement) {
      const p = getComputedStyle(e).position;
      if (p === 'absolute' || p === 'fixed' || p === 'sticky') return true;
    }
    return false;
  };
  const controls = [...document.querySelectorAll('body *')].filter((el) => {
    if (!el.matches('button, input, select, textarea, a[href], [role="tab"]') && !hasText(el)) return false;
    if (el.closest('[data-audit-ignore]') || hidden(el) || floating(el)) return false;
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  });
  // What's actually visible of an element: its box cut by everything that clips it.
  const visibleRect = (el) => {
    const r = el.getBoundingClientRect();
    let { left, top, right, bottom } = r;
    for (let a = el.parentElement; a && a !== document.documentElement; a = a.parentElement) {
      const as = getComputedStyle(a);
      if (as.overflowX !== 'visible' || as.overflowY !== 'visible') {
        const ar = a.getBoundingClientRect();
        left = Math.max(left, ar.left);
        top = Math.max(top, ar.top);
        right = Math.min(right, ar.right);
        bottom = Math.min(bottom, ar.bottom);
      }
      if (as.position === 'fixed') break;
    }
    return { left, top, right, bottom };
  };
  const boxes = controls.map((el) => [el, visibleRect(el)]).filter(([, r]) => r.right - r.left > 1 && r.bottom - r.top > 1);
  for (let i = 0; i < boxes.length; i++)
    for (let j = i + 1; j < boxes.length; j++) {
      const [a, ra] = boxes[i];
      const [b, rb] = boxes[j];
      if (a.contains(b) || b.contains(a)) continue;
      const w = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
      const h = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
      if (w <= 2 || h <= 2) continue;
      // Only if the overlap is actually on screen (not scrolled away / clipped).
      const x = Math.max(ra.left, rb.left) + w / 2;
      const y = Math.max(ra.top, rb.top) + h / 2;
      const top = document.elementFromPoint(x, y);
      if (top && (a.contains(top) || b.contains(top))) add('overlap', a, { with: describe(b), by: Math.round(w) });
    }

  // Whole page wider/taller than the window.
  if (document.documentElement.scrollWidth > vw + 1) out.push({ kind: 'page-overflow-x', el: 'html', by: document.documentElement.scrollWidth - vw });
  if (document.documentElement.scrollHeight > vh + 1) out.push({ kind: 'page-overflow-y', el: 'html', by: document.documentElement.scrollHeight - vh });
  return out;
}
