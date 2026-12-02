import { useEffect, useMemo, useState } from 'react';
import { resolveGithubTokens } from '../lib/store';
import { onAuthChange } from '../lib/githubAuth';
import { timeAgo } from '../lib/format';
import { IconBranch, IconKey, IconRefresh, IconSearch } from './icons';
import { routeFor } from './routes';

interface GhRepo {
  fullName: string;
  owner: string;
  name: string;
  private: boolean;
  fork: boolean;
  defaultBranch: string;
  pushedAt: number;
  description: string;
}

const SHOWN = 24;
let cache: { token: string; repos: GhRepo[] } | null = null;

/** Every repo the token can see (up to 1,000), most recently pushed first. */
async function fetchRepos(token: string): Promise<GhRepo[]> {
  const all: GhRepo[] = [];
  for (let page = 1; page <= 10; page++) {
    const res = await fetch(`https://api.github.com/user/repos?per_page=100&sort=pushed&page=${page}`, {
      headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', Authorization: `Bearer ${token}` },
    });
    if (!res.ok) throw new Error(`GitHub didn't list your repositories (${res.status}).`);
    const list: any[] = await res.json();
    for (const r of list) {
      all.push({
        fullName: r.full_name,
        owner: r.owner?.login ?? r.full_name.split('/')[0],
        name: r.name,
        private: !!r.private,
        fork: !!r.fork,
        defaultBranch: r.default_branch,
        pushedAt: Date.parse(r.pushed_at) || 0,
        description: r.description || '',
      });
    }
    if (list.length < 100) break;
  }
  return all.sort((a, b) => b.pushedAt - a.pushedAt);
}

/** "On GitHub": the signed-in user's repositories, searchable. Hidden without a GitHub token. */
export function GithubRepos() {
  const [repos, setRepos] = useState<GhRepo[] | null>(null);
  const [hasToken, setHasToken] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [filter, setFilter] = useState('');
  const [showAll, setShowAll] = useState(false);

  async function load(force = false) {
    const token = (await resolveGithubTokens())[0]?.token || '';
    setHasToken(!!token);
    if (!token) return setRepos(null);
    if (!force && cache?.token === token) return setRepos(cache.repos);
    setLoading(true);
    setError(null);
    try {
      const list = await fetchRepos(token);
      cache = { token, repos: list };
      setRepos(list);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    load();
    return onAuthChange(() => {
      cache = null;
      load();
    });
  }, []);

  const f = filter.trim().toLowerCase();
  const matches = useMemo(
    () => (repos ?? []).filter((r) => !f || r.fullName.toLowerCase().includes(f) || r.description.toLowerCase().includes(f)),
    [repos, f],
  );

  if (!hasToken) return null;
  const visible = f || showAll ? matches : matches.slice(0, SHOWN);

  return (
    <section className="local-repos">
      <div className="lr-head">
        <h3>On GitHub {repos && <span className="count">{repos.length}</span>}</h3>
        <label className="lr-filter">
          <IconSearch size={14} />
          <input placeholder="Search your repositories" value={filter} onChange={(e) => setFilter(e.target.value)} />
        </label>
        <button className="btn small" onClick={() => load(true)} disabled={loading} title="Load the list again">
          <IconRefresh size={14} className={loading ? 'spin' : ''} /> {loading ? 'Loading…' : 'Refresh'}
        </button>
      </div>
      {error && <div className="error-box">{error}</div>}
      {!repos ? (
        !error && <div className="skeleton tall" />
      ) : (
        <>
          {visible.length > 0 ? (
            <div className="repo-grid">
              {visible.map((r) => (
                <a key={r.fullName} className="repo-tile" href={routeFor.github(r.owner, r.name)} title={r.description || r.fullName}>
                  <span className="t-name">
                    <span className="t-owner">{r.owner}/</span>{r.name}
                  </span>
                  <span className="t-meta">
                    <span className="t-branch"><IconBranch size={12} />{r.defaultBranch}</span>
                    {r.private && <span className="t-private" title="Private"><IconKey size={11} /> private</span>}
                    {r.pushedAt > 0 && <span className="t-time">{timeAgo(r.pushedAt)}</span>}
                  </span>
                </a>
              ))}
            </div>
          ) : (
            <p className="muted small">
              {f ? <>No repositories match “{filter}”.</> : <>No repositories found. If yours are private, install GitJar on the account that owns them.</>}
            </p>
          )}
          {!f && !showAll && matches.length > SHOWN && (
            <button className="link-btn" onClick={() => setShowAll(true)}>Show all {matches.length}</button>
          )}
        </>
      )}
    </section>
  );
}
