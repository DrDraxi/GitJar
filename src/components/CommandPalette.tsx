// Ctrl+K: one box to run actions, check out branches and open files.
import { useEffect, useMemo, useRef, useState } from 'react';

export interface Command {
  id: string;
  group: string;
  label: string;
  /** Right-aligned extra text: a shortcut, a folder, "current"… */
  hint?: string;
  icon?: React.ReactNode;
  /** Extra words to match on. */
  keywords?: string;
  run: () => void;
}

/** Subsequence match; lower is better, -1 = no match. Word starts and runs score best. */
function score(text: string, q: string): number {
  if (!q) return 0;
  const t = text.toLowerCase();
  const direct = t.indexOf(q);
  if (direct >= 0) return direct === 0 || /[\s/._-]/.test(t[direct - 1]) ? direct * 0.01 : 1 + direct * 0.01;
  let ti = 0;
  let gaps = 0;
  for (const ch of q) {
    const at = t.indexOf(ch, ti);
    if (at < 0) return -1;
    gaps += at - ti;
    ti = at + 1;
  }
  return 10 + gaps;
}

const MAX = 60;

export function CommandPalette({ commands, loadMore, onClose, placeholder }: {
  commands: Command[];
  /** Commands that are slower to gather (every file in the repo). */
  loadMore?: () => Promise<Command[]>;
  onClose: () => void;
  placeholder?: string;
}) {
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const [more, setMore] = useState<Command[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    input.current?.focus();
    let off = false;
    loadMore?.().then((m) => !off && setMore(m), () => {});
    return () => {
      off = true;
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const results = useMemo(() => {
    const query = q.trim().toLowerCase();
    // Without a query: everything but the long file list.
    const pool = query ? [...commands, ...more] : commands;
    const scored: { c: Command; s: number }[] = [];
    for (const c of pool) {
      const s = score(`${c.label} ${c.keywords ?? ''}`, query);
      if (s >= 0) scored.push({ c, s });
    }
    if (query) scored.sort((a, b) => a.s - b.s);
    return scored.slice(0, MAX).map((x) => x.c);
  }, [q, commands, more]);

  useEffect(() => setSel(0), [q]);
  useEffect(() => {
    list.current?.querySelector('.pal-item.on')?.scrollIntoView({ block: 'nearest' });
  }, [sel]);

  const pick = (c?: Command) => {
    if (!c) return;
    onClose();
    c.run();
  };

  let lastGroup = '';
  return (
    <div className="modal-backdrop pal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="palette" role="dialog" aria-label="Command palette">
        <input
          ref={input}
          value={q}
          placeholder={placeholder ?? 'Type a command, branch or file…'}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setSel((s) => Math.min(results.length - 1, s + 1));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setSel((s) => Math.max(0, s - 1));
            } else if (e.key === 'Enter') {
              e.preventDefault();
              pick(results[sel]);
            } else if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              onClose();
            }
          }}
        />
        <div className="pal-list" ref={list}>
          {results.map((c, i) => {
            const head = !q.trim() && c.group !== lastGroup ? c.group : '';
            lastGroup = c.group;
            return (
              <div key={c.id}>
                {head && <div className="pal-group">{head}</div>}
                <button className={'pal-item' + (i === sel ? ' on' : '')} onMouseMove={() => setSel(i)} onClick={() => pick(c)}>
                  <span className="pal-icon">{c.icon}</span>
                  <span className="pal-label">{c.label}</span>
                  {c.hint && <span className="pal-hint">{c.hint}</span>}
                  {q.trim() && <span className="pal-tag">{c.group}</span>}
                </button>
              </div>
            );
          })}
          {!results.length && <div className="pal-empty">Nothing matches.</div>}
        </div>
        <div className="pal-foot">↑↓ to move · Enter to run · Esc to close</div>
      </div>
    </div>
  );
}
