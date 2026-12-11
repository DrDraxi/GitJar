import { useMemo, useState } from 'react';
import type { Ref, RepoInfo, Stash, Submodule } from '../types';
import { timeAgo } from '../lib/format';
import type { PullRequest } from '../lib/pulls';
import { IconBranch, IconCheck, IconChevron, IconCloud, IconExternal, IconFetch, IconLaptop, IconPlus, IconSearch, IconStash, IconSubmodule, IconTag } from './icons';

const SUB_STATE: Record<Submodule['state'], { label: string; hint: string } | null> = {
  clean: null,
  uninitialized: { label: 'not cloned', hint: 'Not checked out yet. Update submodules to clone it.' },
  moved: { label: 'moved', hint: 'A different commit is checked out than this repo records. Update submodules to reset it, or commit the new pointer.' },
  dirty: { label: 'changed', hint: 'Has uncommitted changes inside.' },
  conflict: { label: 'conflict', hint: 'Merge conflict on the submodule commit.' },
};

function Section({ title, count, icon, defaultOpen = true, extra, hint, onMenu, children }: {
  title: string; count: number; icon: React.ReactNode; defaultOpen?: boolean; extra?: React.ReactNode;
  hint?: string; onMenu?: (e: React.MouseEvent) => void; children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <section className="side-section">
      <div className="side-title-row" onContextMenu={onMenu}>
        <button className="side-title" onClick={() => setOpen(!open)} title={hint ?? title}>
          <IconChevron size={12} className={'chev' + (open ? ' open' : '')} />
          {icon}
          <span className="side-title-text">{title}</span>
          <span className="count">{count}</span>
        </button>
        {extra}
      </div>
      {open && <ul>{children}</ul>}
    </section>
  );
}

export function Sidebar({
  repo, filter, setFilter, onJump, onCheckout, branchUrl, selectedSha, submoduleRoute, onUpdateSubmodules, busy,
  stashes, onRefMenu, onStashOpen, onStashMenu, pullFor, onShowPull, onRemoteMenu, onAddRemote,
}: {
  repo: RepoInfo;
  filter: string;
  setFilter: (s: string) => void;
  onJump: (ref: Ref) => void;
  onCheckout?: (ref: Ref) => void;
  branchUrl?: (ref: Ref) => string | undefined;
  selectedSha: string | null;
  /** Route that opens a submodule in its own tab (local repos). */
  submoduleRoute?: (path: string) => string | undefined;
  onUpdateSubmodules?: () => void;
  busy?: boolean;
  /** Local repos: stashed changes. */
  stashes?: Stash[];
  onRefMenu?: (e: React.MouseEvent, ref: Ref) => void;
  onStashOpen?: (s: Stash) => void;
  onStashMenu?: (e: React.MouseEvent, s: Stash) => void;
  /** The open pull request for a branch, if any. */
  pullFor?: (ref: Ref) => PullRequest | undefined;
  onShowPull?: (n: number) => void;
  /** Local repos: right-click a remote's heading (rename, change address, remove). */
  onRemoteMenu?: (e: React.MouseEvent, remote: string) => void;
  onAddRemote?: () => void;
}) {
  const f = filter.trim().toLowerCase();
  const visible = (r: Ref) => !f || r.name.toLowerCase().includes(f);

  const { locals, remoteGroups, tags } = useMemo(() => {
    const locals = repo.refs.filter((r) => r.kind === 'local');
    // default branch first, then most recently updated, then by name
    locals.sort((a, b) =>
      Number(!!b.isDefault) - Number(!!a.isDefault) || Number(!!b.isHead) - Number(!!a.isHead) || (b.date ?? 0) - (a.date ?? 0) || a.name.localeCompare(b.name));
    const remoteGroups = new Map<string, Ref[]>();
    // Every configured remote, even one with nothing fetched yet.
    for (const r of repo.remotes ?? []) remoteGroups.set(r.name, []);
    const names = [...remoteGroups.keys()].sort((a, b) => b.length - a.length);
    for (const r of repo.refs) {
      if (r.kind !== 'remote') continue;
      const remote = names.find((n) => r.name.startsWith(n + '/')) ?? r.name.split('/')[0];
      if (!remoteGroups.has(remote)) remoteGroups.set(remote, []);
      remoteGroups.get(remote)!.push(r);
    }
    for (const list of remoteGroups.values()) list.sort((a, b) => a.name.localeCompare(b.name));
    const tags = repo.refs.filter((r) => r.kind === 'tag');
    return { locals, remoteGroups, tags };
  }, [repo]);

  const isLocal = repo.kind === 'local';

  const item = (r: Ref, label = r.name) => {
    const pr = pullFor?.(r);
    return (
    <li key={r.kind + r.name}>
      <div
        className={'side-item' + (r.isHead ? ' head' : '') + (selectedSha === r.sha ? ' current' : '')}
        onClick={() => onJump(r)}
        onDoubleClick={() => onCheckout && r.kind !== 'tag' && !r.isHead && onCheckout(r)}
        onContextMenu={onRefMenu ? (e) => onRefMenu(e, r) : undefined}
        title={onCheckout && r.kind !== 'tag' ? `${r.name}\nDouble-click to check out${onRefMenu ? ' · right-click for more' : ''}` : r.name}
      >
        {r.isHead ? <IconCheck size={13} className="head-icon" /> : <span className="spacer" />}
        <span className="label">{label}</span>
        {r.isDefault && !isLocal && <span className="badge">default</span>}
        {!!r.ahead && <span className="track up" title={`${r.ahead} commit(s) to push`}>↑{r.ahead}</span>}
        {!!r.behind && <span className="track down" title={`${r.behind} commit(s) to pull`}>↓{r.behind}</span>}
        {r.gone && <span className="track gone" title="Upstream branch was deleted">gone</span>}
        {pr && (
          <button
            className={'side-pr' + (pr.draft ? ' draft' : '')}
            title={`#${pr.number} ${pr.title}\n${pr.draft ? 'Draft pull request' : 'Open pull request'} into ${pr.base}. Click to show it.`}
            onClick={(e) => {
              e.stopPropagation();
              onShowPull?.(pr.number);
            }}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            #{pr.number}
          </button>
        )}
        {branchUrl?.(r) && (
          <a className="side-ext" href={branchUrl(r)} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} title="Open on the web">
            <IconExternal size={13} />
          </a>
        )}
      </div>
    </li>
    );
  };

  const submodules = repo.submodules ?? [];
  const shownSubs = submodules.filter((s) => !f || s.path.toLowerCase().includes(f) || s.name.toLowerCase().includes(f));
  const needsUpdate = submodules.some((s) => s.state === 'uninitialized' || s.state === 'moved');

  const subItem = (s: Submodule) => {
    const state = SUB_STATE[s.state];
    const route = s.state !== 'uninitialized' ? submoduleRoute?.(s.path) : undefined;
    const title = [
      s.path,
      s.url,
      `Recorded commit ${s.sha.slice(0, 10)}`,
      s.headSha && s.headSha !== s.sha ? `Checked out ${s.headSha.slice(0, 10)}` : '',
      state?.hint,
      route ? 'Double-click to open it in a new tab' : '',
    ].filter(Boolean).join('\n');
    return (
      <li key={'sub' + s.path}>
        <div
          className="side-item"
          onDoubleClick={() => route && (location.hash = route)}
          title={title}
        >
          <span className="spacer" />
          <span className="label">{s.path}</span>
          {state && <span className={'sub-state ' + s.state}>{state.label}</span>}
          {route && (
            <a className="side-ext" href={route} onClick={(e) => e.stopPropagation()} title="Open in a new tab">
              <IconExternal size={13} />
            </a>
          )}
        </div>
      </li>
    );
  };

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
        {[...remoteGroups.entries()].map(([remote, list]) => {
          const url = repo.remotes?.find((x) => x.name === remote)?.url;
          return (
            <Section
              key={remote}
              title={remote}
              count={list.length}
              icon={<IconCloud size={14} />}
              defaultOpen={remoteGroups.size === 1}
              hint={[url, onRemoteMenu ? 'Right-click to rename, change the address or remove' : ''].filter(Boolean).join('\n') || undefined}
              onMenu={onRemoteMenu ? (e) => onRemoteMenu(e, remote) : undefined}
            >
              {list.filter(visible).map((r) => item(r, r.name.slice(remote.length + 1)))}
              {!list.length && <li className="side-none">Nothing fetched yet</li>}
            </Section>
          );
        })}
        {onAddRemote && (
          <div className="side-add-row">
            <button className="side-action" onClick={onAddRemote} disabled={busy} title="git remote add">
              <IconPlus size={13} /> Add remote
            </button>
          </div>
        )}
        {submodules.length > 0 && (
          <Section
            title="Submodules"
            count={submodules.length}
            icon={<IconSubmodule size={14} />}
            extra={onUpdateSubmodules && (
              <button
                className={'side-action' + (needsUpdate ? ' attention' : '')}
                disabled={busy}
                onClick={onUpdateSubmodules}
                title={'git submodule update --init --recursive\nChecks out the commits this repo records, cloning missing submodules.'}
              >
                <IconFetch size={13} /> Update
              </button>
            )}
          >
            {shownSubs.map(subItem)}
            {!shownSubs.length && <li className="side-none">No matches</li>}
          </Section>
        )}
        {stashes && stashes.length > 0 && (
          <Section title="Stashes" count={stashes.length} icon={<IconStash size={14} />}>
            {stashes.map((st) => (
              <li key={st.name}>
                <div
                  className={'side-item stash' + (selectedSha === st.sha ? ' current' : '')}
                  onClick={() => onStashOpen?.(st)}
                  onContextMenu={onStashMenu ? (e) => onStashMenu(e, st) : undefined}
                  title={`${st.message}\n${st.name} · ${timeAgo(st.date)}\nRight-click to apply, pop or drop`}
                >
                  <span className="spacer" />
                  <span className="label">{st.message.replace(/^On [^:]+: /, '')}</span>
                  <span className="stash-age">{timeAgo(st.date)}</span>
                </div>
              </li>
            ))}
          </Section>
        )}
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
