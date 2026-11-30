import { useMemo, useState } from 'react';
import type { Ref, RepoInfo } from '../types';
import { IconBranch, IconCheck, IconChevron, IconCloud, IconExternal, IconLaptop, IconSearch, IconTag } from './icons';

function Section({ title, count, icon, defaultOpen = true, children }: {
  title: string; count: number; icon: React.ReactNode; defaultOpen?: boolean; children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section className="side-section">
      <button className="side-title" onClick={() => setOpen(!open)}>
        <IconChevron size={12} className={'chev' + (open ? ' open' : '')} />
        {icon}
        <span>{title}</span>
        <span className="count">{count}</span>
      </button>
      {open && <ul>{children}</ul>}
    </section>
  );
}

export function Sidebar({ repo, filter, setFilter, onJump, onCheckout, branchUrl, selectedSha }: {
  repo: RepoInfo;
  filter: string;
  setFilter: (s: string) => void;
  onJump: (ref: Ref) => void;
  onCheckout?: (ref: Ref) => void;
  branchUrl?: (ref: Ref) => string | undefined;
  selectedSha: string | null;
}) {
  const f = filter.trim().toLowerCase();
  const visible = (r: Ref) => !f || r.name.toLowerCase().includes(f);

  const { locals, remoteGroups, tags } = useMemo(() => {
    const locals = repo.refs.filter((r) => r.kind === 'local');
    // default branch first, then most recently updated, then by name
    locals.sort((a, b) =>
      Number(!!b.isDefault) - Number(!!a.isDefault) || Number(!!b.isHead) - Number(!!a.isHead) || (b.date ?? 0) - (a.date ?? 0) || a.name.localeCompare(b.name));
    const remoteGroups = new Map<string, Ref[]>();
    for (const r of repo.refs) {
      if (r.kind !== 'remote') continue;
      const remote = r.name.split('/')[0];
      if (!remoteGroups.has(remote)) remoteGroups.set(remote, []);
      remoteGroups.get(remote)!.push(r);
    }
    for (const list of remoteGroups.values()) list.sort((a, b) => a.name.localeCompare(b.name));
    const tags = repo.refs.filter((r) => r.kind === 'tag');
    return { locals, remoteGroups, tags };
  }, [repo]);

  const isLocal = repo.kind === 'local';

  const item = (r: Ref, label = r.name) => (
    <li key={r.kind + r.name}>
      <div
        className={'side-item' + (r.isHead ? ' head' : '') + (selectedSha === r.sha ? ' current' : '')}
        onClick={() => onJump(r)}
        onDoubleClick={() => onCheckout && r.kind !== 'tag' && !r.isHead && onCheckout(r)}
        title={onCheckout && r.kind !== 'tag' ? `${r.name}\nDouble-click to check out` : r.name}
      >
        {r.isHead ? <IconCheck size={13} className="head-icon" /> : <span className="spacer" />}
        <span className="label">{label}</span>
        {r.isDefault && !isLocal && <span className="badge">default</span>}
        {!!r.ahead && <span className="track up" title={`${r.ahead} commit(s) to push`}>↑{r.ahead}</span>}
        {!!r.behind && <span className="track down" title={`${r.behind} commit(s) to pull`}>↓{r.behind}</span>}
        {r.gone && <span className="track gone" title="Upstream branch was deleted">gone</span>}
        {branchUrl?.(r) && (
          <a className="side-ext" href={branchUrl(r)} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} title="Open on the web">
            <IconExternal size={13} />
          </a>
        )}
      </div>
    </li>
  );

  const shownLocals = locals.filter(visible);
  const shownTags = tags.filter(visible);

  return (
    <nav className="sidebar">
      <label className="side-filter">
        <IconSearch size={14} />
        <input placeholder="Filter branches" value={filter} onChange={(e) => setFilter(e.target.value)} />
      </label>
      <div className="side-scroll">
        <Section title={isLocal ? 'Local' : 'Branches'} count={locals.length} icon={isLocal ? <IconLaptop size={14} /> : <IconBranch size={14} />}>
          {shownLocals.map((r) => item(r))}
          {!shownLocals.length && <li className="side-none">No matches</li>}
        </Section>
        {[...remoteGroups.entries()].map(([remote, list]) => (
          <Section key={remote} title={remote} count={list.length} icon={<IconCloud size={14} />} defaultOpen={remoteGroups.size === 1}>
            {list.filter(visible).map((r) => item(r, r.name.slice(remote.length + 1)))}
          </Section>
        ))}
        {tags.length > 0 && (
          <Section title="Tags" count={tags.length} icon={<IconTag size={14} />} defaultOpen={false}>
            {shownTags.slice(0, 300).map((r) => item(r))}
          </Section>
        )}
      </div>
      {repo.note && <div className="side-note">{repo.note}</div>}
    </nav>
  );
}
