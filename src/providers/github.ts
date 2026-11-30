import type { Commit, CommitDetail, FileChange, Provider, Ref, RepoData } from '../types';
import { clip } from '../lib/diff';
import { dateOrder, pool } from '../lib/order';
import { getToken } from '../lib/store';

const API = 'https://api.github.com';

/** Accepts "owner/repo" or any github.com URL pointing into a repo. */
export function parseGithubInput(input: string): { owner: string; repo: string } | null {
  const s = input.trim().replace(/\.git$/, '');
  const m =
    /^(?:https?:\/\/)?(?:www\.)?github\.com[/:]([\w.-]+)\/([\w.-]+)/i.exec(s) ||
    /^(?:git@github\.com:)?([\w.-]+)\/([\w.-]+)\/?$/.exec(s);
  return m ? { owner: m[1], repo: m[2] } : null;
}

class GitHubError extends Error {}

export function githubProvider(owner: string, repo: string): Provider {
  const token = getToken('github');
  const base = `/repos/${owner}/${repo}`;
  const web = `https://github.com/${owner}/${repo}`;

  async function gh<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(API + path, {
      ...init,
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...init?.headers,
      },
    });
    if (res.ok) return res.json();
    if (res.status === 401) throw new GitHubError('GitHub rejected the saved token. Update it on the start screen.');
    if ((res.status === 403 || res.status === 429) && res.headers.get('x-ratelimit-remaining') === '0') {
      throw new GitHubError(
        token
          ? 'GitHub rate limit reached. Try again in a little while.'
          : 'GitHub allows 60 anonymous requests per hour and they are used up. Add a token to keep going.',
      );
    }
    if (res.status === 404) {
      throw new GitHubError(
        token ? `Repository ${owner}/${repo} not found (or the token can't see it).` : `Repository ${owner}/${repo} not found. Private repos need a token.`,
      );
    }
    let msg = `GitHub request failed (${res.status})`;
    try {
      msg = (await res.json()).message || msg;
    } catch {
      /* ignore */
    }
    throw new GitHubError(msg);
  }

  const restCommit = (c: any): Commit => ({
    sha: c.sha,
    parents: (c.parents || []).map((p: any) => p.sha),
    author: c.commit?.author?.name || c.author?.login || 'unknown',
    email: c.commit?.author?.email,
    date: Date.parse(c.commit?.committer?.date || c.commit?.author?.date),
    subject: (c.commit?.message || '').split('\n')[0],
    avatarUrl: c.author?.avatar_url,
  });

  async function loadGraphQL(): Promise<RepoData> {
    const fragment = `fragment C on Commit { oid messageHeadline committedDate parents(first: 4) { nodes { oid } }
      author { name email avatarUrl user { login } } }`;
    const query = `query($owner: String!, $name: String!, $cursor: String) {
      repository(owner: $owner, name: $name) {
        name nameWithOwner url
        defaultBranchRef { name target { ... on Commit { oid history(first: 100, after: $cursor) { pageInfo { hasNextPage endCursor } nodes { ...C } } } } }
        branches: refs(refPrefix: "refs/heads/", first: 50, orderBy: { field: TAG_COMMIT_DATE, direction: DESC }) {
          totalCount
          nodes { name target { ... on Commit { oid committedDate history(first: 40) { nodes { ...C } } } } }
        }
        tags: refs(refPrefix: "refs/tags/", first: 50, orderBy: { field: TAG_COMMIT_DATE, direction: DESC }) {
          nodes { name target { __typename oid ... on Tag { target { oid } } } }
        }
      }
    } ${fragment}`;

    const gql = async (variables: Record<string, unknown>) => {
      const r = await gh<any>('/graphql', { method: 'POST', body: JSON.stringify({ query, variables }) });
      if (r.errors?.length) throw new GitHubError(r.errors[0].message);
      return r.data.repository;
    };

    const data = await gql({ owner, name: repo, cursor: null });
    if (!data) throw new GitHubError(`Repository ${owner}/${repo} not found.`);

    const commits: Commit[] = [];
    const add = (n: any) =>
      commits.push({
        sha: n.oid,
        parents: n.parents.nodes.map((p: any) => p.oid),
        author: n.author?.name || n.author?.user?.login || 'unknown',
        email: n.author?.email,
        date: Date.parse(n.committedDate),
        subject: n.messageHeadline,
        avatarUrl: n.author?.avatarUrl,
      });

    // Deeper history on the default branch (up to 300 commits).
    let hist = data.defaultBranchRef?.target?.history;
    hist?.nodes.forEach(add);
    for (let page = 1; page < 3 && hist?.pageInfo.hasNextPage; page++) {
      hist = (await gql({ owner, name: repo, cursor: hist.pageInfo.endCursor })).defaultBranchRef.target.history;
      hist.nodes.forEach(add);
    }
    for (const b of data.branches.nodes) b.target?.history?.nodes.forEach(add);

    const def = data.defaultBranchRef?.name;
    const refs: Ref[] = [
      ...data.branches.nodes.map((b: any) => ({
        kind: 'local' as const,
        name: b.name,
        sha: b.target.oid,
        isDefault: b.name === def,
        isHead: b.name === def,
        date: Date.parse(b.target.committedDate),
      })),
      ...data.tags.nodes.map((t: any) => ({
        kind: 'tag' as const,
        name: t.name,
        sha: t.target.__typename === 'Tag' ? t.target.target.oid : t.target.oid,
      })),
    ];
    const total = data.branches.totalCount;
    return {
      repo: {
        kind: 'github',
        name: repo,
        fullName: data.nameWithOwner,
        defaultBranch: def,
        head: { branch: def ?? null, sha: data.defaultBranchRef?.target?.oid ?? null },
        refs,
        webUrl: data.url,
        note: total > 50 ? `Showing the 50 most recently updated of ${total} branches.` : undefined,
      },
      commits: dateOrder(commits),
    };
  }

  async function loadRest(): Promise<RepoData> {
    // Anonymous: stay frugal, the limit is 60 requests per hour.
    const meta = await gh<any>(base);
    const def: string = meta.default_branch;
    const [branches, tags, mainCommits] = await Promise.all([
      gh<any[]>(`${base}/branches?per_page=100`),
      gh<any[]>(`${base}/tags?per_page=30`).catch(() => []),
      gh<any[]>(`${base}/commits?sha=${encodeURIComponent(def)}&per_page=100`),
    ]);
    const MAX_EXTRA = 8;
    const others = branches.filter((b) => b.name !== def).slice(0, MAX_EXTRA);
    const extra = await pool(others, 4, (b) =>
      gh<any[]>(`${base}/commits?sha=${encodeURIComponent(b.name)}&per_page=30`).catch(() => []),
    );
    const commits = [...mainCommits, ...extra.flat()].map(restCommit);
    const shown = new Set([def, ...others.map((b) => b.name)]);
    const refs: Ref[] = [
      ...branches
        .filter((b) => shown.has(b.name))
        .map((b) => ({ kind: 'local' as const, name: b.name, sha: b.commit.sha, isDefault: b.name === def, isHead: b.name === def })),
      ...tags.map((t) => ({ kind: 'tag' as const, name: t.name, sha: t.commit.sha })),
    ];
    const hidden = branches.length - shown.size;
    return {
      repo: {
        kind: 'github',
        name: meta.name,
        fullName: meta.full_name,
        defaultBranch: def,
        head: { branch: def, sha: mainCommits[0]?.sha ?? null },
        refs,
        webUrl: meta.html_url,
        note:
          hidden > 0
            ? `Without a token only ${shown.size} of ${branches.length}${branches.length === 100 ? '+' : ''} branches are loaded. Add a GitHub token to see them all.`
            : undefined,
      },
      commits: dateOrder(commits),
    };
  }

  return {
    kind: 'github',
    key: `${owner}/${repo}`,

    load: () => (token ? loadGraphQL() : loadRest()),

    async getCommit(sha): Promise<CommitDetail> {
      const c = await gh<any>(`${base}/commits/${sha}`);
      const statusMap: Record<string, FileChange['status']> = {
        added: 'added',
        removed: 'deleted',
        renamed: 'renamed',
        copied: 'copied',
      };
      return {
        sha: c.sha,
        parents: c.parents.map((p: any) => p.sha),
        author: c.commit.author?.name || c.author?.login,
        email: c.commit.author?.email,
        date: Date.parse(c.commit.author?.date),
        committer: c.commit.committer?.name,
        committerDate: Date.parse(c.commit.committer?.date),
        message: c.commit.message,
        avatarUrl: c.author?.avatar_url,
        webUrl: c.html_url,
        files: (c.files || []).map((f: any) => ({
          path: f.filename,
          oldPath: f.previous_filename,
          status: statusMap[f.status] || 'modified',
          additions: f.additions,
          deletions: f.deletions,
          // GitHub omits `patch` for binary files and for very large diffs.
          binary: !f.patch && !f.changes,
          ...clip(f.patch),
          ...(!f.patch && f.changes ? { truncated: true } : {}),
        })),
      };
    },

    commitUrl: (sha) => `${web}/commit/${sha}`,
    branchUrl: (ref) => (ref.kind === 'tag' ? `${web}/releases/tag/${encodeURIComponent(ref.name)}` : `${web}/tree/${encodeURIComponent(ref.name)}`),
  };
}
