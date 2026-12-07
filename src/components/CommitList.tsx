import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Commit, Ref } from '../types';
import { laneColor, type GraphLayout, type GraphRow } from '../lib/graph';
import { fullDate, timeAgo } from '../lib/format';
import { Avatar } from './Avatar';
import { commitRowHeight, usePrefs } from '../lib/prefs';
import { IconCheck, IconCloud, IconLaptop, IconTag } from './icons';

const LANE_W = 16;
const DOT_R = 5.5;
const MAX_GRAPH_W = 280;
export const WIP_SHA = '__wip__';

const x = (lane: number) => LANE_W / 2 + 6 + lane * LANE_W;

const GraphCell = memo(function GraphCell({ row, width, isHead, isWip, isMerge, avatar, ROW_H }: {
  row: GraphRow; width: number; isHead: boolean; isWip: boolean; isMerge: boolean; avatar?: string; ROW_H: number;
}) {
  const mid = ROW_H / 2;
  const cx = x(row.col);
  const color = laneColor(row.color);
  return (
    <svg className="graph-cell" width={width} height={ROW_H}>
      {row.through.map((s) => (
        <line key={'t' + s.lane} x1={x(s.lane)} y1={0} x2={x(s.lane)} y2={ROW_H} stroke={laneColor(s.color)} />
      ))}
      {row.incoming.map((s) => {
        const xi = x(s.lane);
        const d = xi === cx ? `M${xi} 0 V${mid}` : `M${xi} 0 C${xi} ${mid * 0.9} ${cx} ${mid * 0.15} ${cx} ${mid}`;
        return <path key={'i' + s.lane} d={d} stroke={laneColor(s.color)} />;
      })}
      {row.outgoing.map((s) => {
        const xo = x(s.lane);
        const h = ROW_H - mid;
        const d = xo === cx ? `M${cx} ${mid} V${ROW_H}` : `M${cx} ${mid} C${cx} ${mid + h * 0.85} ${xo} ${mid + h * 0.15} ${xo} ${ROW_H}`;
        return <path key={'o' + s.lane} d={d} stroke={laneColor(s.color)} strokeDasharray={isWip ? '3 3' : undefined} />;
      })}
      {isWip ? (
        <circle cx={cx} cy={mid} r={DOT_R} fill="var(--bg)" stroke={color} strokeDasharray="2.5 2" strokeWidth={1.8} />
      ) : isMerge ? (
        <circle cx={cx} cy={mid} r={DOT_R - 2} fill={color} stroke="var(--bg)" strokeWidth={1.5} />
      ) : (
        <>
          {isHead && <circle cx={cx} cy={mid} r={DOT_R + 3.5} fill="none" stroke={color} strokeWidth={1.5} opacity={0.55} />}
          {avatar ? (
            <>
              <clipPath id={`c-${row.col}-${avatar.length}`}><circle cx={cx} cy={mid} r={DOT_R + 1} /></clipPath>
              <circle cx={cx} cy={mid} r={DOT_R + 2} fill={color} />
              <image href={avatar} x={cx - DOT_R - 1} y={mid - DOT_R - 1} width={(DOT_R + 1) * 2} height={(DOT_R + 1) * 2}
                clipPath={`url(#c-${row.col}-${avatar.length})`} preserveAspectRatio="xMidYMid slice" />
            </>
          ) : (
            <circle cx={cx} cy={mid} r={DOT_R} fill={color} stroke="var(--bg)" strokeWidth={1.5} />
          )}
        </>
      )}
    </svg>
  );
});

interface Pill {
  key: string;
  label: string;
  local?: boolean;
  remote?: boolean;
  tag?: boolean;
  head?: boolean;
  ref: Ref;
}

/** Merge "main" + "origin/main" on the same commit into one pill. */
export function pillsFor(refs: Ref[], showRemoteIcon: boolean): Pill[] {
  const out: Pill[] = [];
  const locals = refs.filter((r) => r.kind === 'local');
  const remotes = refs.filter((r) => r.kind === 'remote');
  const usedRemote = new Set<string>();
  for (const l of locals) {
    const twin = remotes.find((r) => r.name === l.upstream || r.name.split('/').slice(1).join('/') === l.name);
    if (twin) usedRemote.add(twin.name);
    out.push({ key: 'l' + l.name, label: l.name, local: showRemoteIcon, remote: !!twin || !showRemoteIcon, head: l.isHead, ref: l });
  }
  for (const r of remotes) if (!usedRemote.has(r.name)) out.push({ key: 'r' + r.name, label: r.name, remote: true, ref: r });
  for (const t of refs.filter((r) => r.kind === 'tag')) out.push({ key: 't' + t.name, label: t.name, tag: true, ref: t });
  out.sort((a, b) => Number(!!b.head) - Number(!!a.head));
  return out;
}

export function CommitList({
  commits, layout, refsBySha, selected, onSelect, headSha, query, isLocal, wipCount, scrollTo, onRowMenu, onRefMenu,
}: {
  commits: Commit[];
  layout: GraphLayout;
  refsBySha: Map<string, Ref[]>;
  selected: string | null;
  onSelect: (sha: string) => void;
  headSha?: string | null;
  query: string;
  isLocal: boolean;
  wipCount: number;
  scrollTo: { sha: string; n: number } | null;
  /** Right-click on a row (local repos). */
  onRowMenu?: (e: React.MouseEvent, c: Commit) => void;
  /** Right-click on a branch / tag pill: that ref's own menu instead of the commit's. */
  onRefMenu?: (e: React.MouseEvent, r: Ref) => void;
}) {
  const ROW_H = commitRowHeight(usePrefs());
  const scroller = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [height, setHeight] = useState(600);
  const [width, setWidth] = useState(1000);

  useLayoutEffect(() => {
    const el = scroller.current!;
    const measure = () => {
      setHeight(el.clientHeight);
      setWidth(el.clientWidth);
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, []);

  // Bring a commit into view when the sidebar asks for it.
  useEffect(() => {
    if (!scrollTo) return;
    const i = layout.index.get(scrollTo.sha);
    const el = scroller.current;
    if (i === undefined || !el) return;
    const top = i * ROW_H;
    if (top < el.scrollTop || top + ROW_H > el.scrollTop + el.clientHeight) {
      el.scrollTo({ top: Math.max(0, top - el.clientHeight / 3), behavior: 'smooth' });
    }
  }, [scrollTo, layout]);

  // Columns give way as the list gets narrower: the graph never takes more
  // than ~30% of the width, then author and date drop out.
  const graphW = Math.max(64, Math.min(x(layout.lanes - 1) + LANE_W / 2 + 10, MAX_GRAPH_W, Math.max(90, Math.floor(width * 0.3))));
  const showAuthor = width >= 820;
  const showDate = width >= 580;
  const cols = [`${graphW}px`, 'minmax(0,1fr)', showAuthor && '150px', showDate && '110px', '74px'].filter(Boolean).join(' ');

  const q = query.trim().toLowerCase();
  const matches = useMemo(() => {
    if (!q) return null;
    const set = new Set<string>();
    for (const c of commits) {
      if (c.subject.toLowerCase().includes(q) || c.author.toLowerCase().includes(q) || c.sha.startsWith(q)) set.add(c.sha);
      else if (refsBySha.get(c.sha)?.some((r) => r.name.toLowerCase().includes(q))) set.add(c.sha);
    }
    return set;
  }, [q, commits, refsBySha]);

  const overscan = 12;
  const start = Math.max(0, Math.floor(scrollTop / ROW_H) - overscan);
  const end = Math.min(commits.length, Math.ceil((scrollTop + height) / ROW_H) + overscan);

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const cur = selected ? layout.index.get(selected) ?? -1 : -1;
    const next = Math.max(0, Math.min(commits.length - 1, cur + (e.key === 'ArrowDown' ? 1 : -1)));
    const sha = commits[next]?.sha;
    if (!sha) return;
    onSelect(sha);
    const el = scroller.current!;
    const top = next * ROW_H;
    if (top < el.scrollTop) el.scrollTop = top;
    else if (top + ROW_H > el.scrollTop + el.clientHeight) el.scrollTop = top + ROW_H - el.clientHeight;
  }

  return (
    <div className="commit-list">
      <div className="commit-head" style={{ gridTemplateColumns: cols }}>
        <span>Graph</span>
        <span>Description</span>
        {showAuthor && <span>Author</span>}
        {showDate && <span>Date</span>}
        <span>Commit</span>
      </div>
      <div className="commit-scroll" ref={scroller} tabIndex={0} onKeyDown={onKeyDown}
        onScroll={(e) => setScrollTop((e.target as HTMLDivElement).scrollTop)}>
        <div style={{ height: commits.length * ROW_H, position: 'relative' }}>
          {commits.slice(start, end).map((c, k) => {
            const i = start + k;
            const row = layout.rows[i];
            const isWip = c.sha === WIP_SHA;
            const refs = refsBySha.get(c.sha) ?? [];
            const pills = pillsFor(refs, isLocal);
            const color = laneColor(row.color);
            const dim = matches && !matches.has(c.sha);
            return (
              <div
                key={c.sha}
                className={'commit-row' + (selected === c.sha ? ' selected' : '') + (dim ? ' dim' : '') + (isWip ? ' wip' : '')}
                style={{ top: i * ROW_H, height: ROW_H, gridTemplateColumns: cols, ['--lane' as any]: color }}
                onClick={() => onSelect(c.sha)}
                onContextMenu={
                  onRowMenu
                    ? (e) => {
                        onSelect(c.sha);
                        onRowMenu(e, c);
                      }
                    : undefined
                }
              >
                <GraphCell row={row} width={graphW} isHead={c.sha === headSha} isWip={isWip} isMerge={c.parents.length > 1} avatar={c.avatarUrl} ROW_H={ROW_H} />
                <div className="desc">
                  {pills.slice(0, 3).map((p) => (
                    <span
                      key={p.key}
                      className={'pill' + (p.head ? ' head' : '') + (p.tag ? ' tag' : '')}
                      title={onRefMenu ? `${p.label}\nRight-click for branch options` : p.label}
                      onContextMenu={
                        onRefMenu
                          ? (e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              onSelect(c.sha);
                              onRefMenu(e, p.ref);
                            }
                          : undefined
                      }
                    >
                      {p.head && <IconCheck size={12} />}
                      {p.tag ? <IconTag size={12} /> : null}
                      {p.local && <IconLaptop size={12} />}
                      {p.remote && !p.tag && isLocal && <IconCloud size={12} />}
                      <span className="pill-label">{p.label}</span>
                    </span>
                  ))}
                  {pills.length > 3 && <span className="pill more" title={pills.slice(3).map((p) => p.label).join('\n')}>+{pills.length - 3}</span>}
                  {isWip ? (
                    <span className="subject wip-label">// Uncommitted changes · {wipCount} file{wipCount === 1 ? '' : 's'}</span>
                  ) : (
                    <span className={'subject' + (c.parents.length > 1 ? ' merge' : '')}>{c.subject}</span>
                  )}
                </div>
                {showAuthor && (
                  <div className="author">
                    {!isWip && (
                      <>
                        <Avatar name={c.author} url={c.avatarUrl} size={18} />
                        <span>{c.author}</span>
                      </>
                    )}
                  </div>
                )}
                {showDate && <div className="date" title={fullDate(c.date)}>{isWip ? 'now' : timeAgo(c.date)}</div>}
                <div className="sha">{isWip ? '' : c.sha.slice(0, 7)}</div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
