import type { Commit, CommitDetail, Comparison, FileChange, Provider, Ref, RepoData } from '../types';
import { clip, markSubmodule } from '../lib/diff';
import { dateOrder, pool } from '../lib/order';
import type { ResolvedToken } from '../lib/store';
import { GITHUB_HOST, resolveTokens } from '../lib/connections';
import { basicAuth } from '../lib/clone';
import { deleteBranchViaApi, encodeBranchPath } from '../lib/branchDelete';

const API = 'https://api.github.com';

/** A branch / tag / sha in a URL path: keep the slashes of feature/x. */
const refPath = (r: string) => encodeURIComponent(r).replace(/%2F/gi, '/');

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
  let token = '';
  /** The token that last worked for this repo; tried first next time. */
  let preferred: string | null = null;
  const tokens = () => resolveTokens('github', GITHUB_HOST, owner);
  const base = `/repos/${owner}/${repo}`;
  const web = `https://github.com/${owner}/${repo}`;
  const NONE: ResolvedToken = { token: '', source: 'none' };

  async function gh<T>(path: string, init?: RequestInit): Promise<T> {
    const list = await tokens();
    let i = Math.max(0, list.findIndex((t) => t.token === preferred));
    let res: Response;
    let auth: ResolvedToken;
    for (;;) {
      auth = list[i] ?? NONE;
      token = auth.token;
      res = await fetch(API + path, {
        ...init,
        headers: {
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...init?.headers,
        },
      });
      const more = i + 1 < list.length;
      // Not visible with this token (or it was rejected): try the next one.
      if ((res.status === 401 || res.status === 404) && more) {
        i++;
        continue;
      }
      if (res.ok) {
        const body = await res.json();
        // GraphQL reports a repo it can't see as a NOT_FOUND error, not a 404.
        if (more && path === '/graphql' && !body?.data?.repository && body?.errors?.some((e: any) => e.type === 'NOT_FOUND')) {
          i++;
          continue;
        }
        preferred = auth.token;
        return body;
      }
      break;
    }
    if (res.status === 401) {
      throw new GitHubError(
        auth.source === 'app'
          ? `The GitHub sign-in for ${auth.label} has expired. Sign in again on the start screen.`
          : auth.source === 'gh'
            ? 'GitHub rejected the token from your gh login. Run `gh auth login` again.'
            : `GitHub rejected the saved token${auth.label ? ` of ${auth.label}` : ''}. Replace it on the start screen.`,
      );
    }
    if ((res.status === 403 || res.status === 429) && res.headers.get('x-ratelimit-remaining') === '0') {
      throw new GitHubError(
        token
          ? 'GitHub rate limit reached. Try again in a little while.'
          : 'GitHub allows 60 anonymous requests per hour and they are used up. Add a GitHub account on the start screen to keep going.',
      );
    }
    if (res.status === 404) {
      throw new GitHubError(
        auth.source === 'app'
          ? `Repository ${owner}/${repo} not found. If it's private, install GitJar on ${owner} (start screen → your GitHub account → Add an organization).`
          : token
            ? `Repository ${owner}/${repo} not found (or the token can't see it).`
            : `Repository ${owner}/${repo} not found. Private repos need a GitHub account: add one on the start screen.`,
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

  const ghFile = (f: any): FileChange => markSubmodule({
    path: f.filename,
    oldPath: f.previous_filename,
    status: ({ added: 'added', removed: 'deleted', renamed: 'renamed', copied: 'copied' } as Record<string, FileChange['status']>)[f.status] || 'modified',
    additions: f.additions,
    deletions: f.deletions,
    // GitHub omits `patch` for binary files and for very large diffs.
    binary: !f.patch && !f.changes,
    ...clip(f.patch),
    ...(!f.patch && f.changes ? { truncated: true } : {}),
  });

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
    // Kept as several small queries: one big query for every branch's history
    // runs into GitHub's 10 s GraphQL limit on busy repos.
    const fragment = `fragment C on Commit { oid messageHeadline committedDate parents(first: 4) { nodes { oid } }
      author { name email avatarUrl(size: 48) user { login } } }`;
    const mainQuery = `query($owner: String!, $name: String!, $cursor: String) {
      repository(owner: $owner, name: $name) {
        name nameWithOwner url
        defaultBranchRef { name target { ... on Commit { oid history(first: 100, after: $cursor) { pageInfo { hasNextPage endCursor } nodes { ...C } } } } }
        branches: refs(refPrefix: "refs/heads/", first: 50, orderBy: { field: TAG_COMMIT_DATE, direction: DESC }) {
          totalCount
          nodes { name target { ... on Commit { oid committedDate } } }
        }
        tags: refs(refPrefix: "refs/tags/", first: 50, orderBy: { field: TAG_COMMIT_DATE, direction: DESC }) {
          nodes { name target { __typename oid ... on Tag { target { oid } } } }
        }
      }
    } ${fragment}`;

    const gql = async (query: string, variables: Record<string, unknown>) => {
      const r = await gh<any>('/graphql', { method: 'POST', body: JSON.stringify({ query, variables }) });
      if (r.errors?.length && !r.data?.repository) throw new GitHubError(r.errors[0].message);
      return r.data.repository;
    };

    const data = await gql(mainQuery, { owner, name: repo, cursor: null });
    if (!data) throw new GitHubError(`Repository ${owner}/${repo} not found.`);

    const commits: Commit[] = [];
    const seen = new Set<string>();
    const add = (n: any) =>
      !seen.has(n.oid) && seen.add(n.oid) &&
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
    const histQuery = `query($owner: String!, $name: String!, $cursor: String) {
      repository(owner: $owner, name: $name) {
        defaultBranchRef { target { ... on Commit { history(first: 100, after: $cursor) { pageInfo { hasNextPage endCursor } nodes { ...C } } } } }
      }
    } ${fragment}`;
    const deeper = async () => {
      for (let page = 1; page < 3 && hist?.pageInfo.hasNextPage; page++) {
        hist = (await gql(histQuery, { owner, name: repo, cursor: hist.pageInfo.endCursor })).defaultBranchRef.target.history;
        hist.nodes.forEach(add);
      }
    };

    // Other branches: skip ones whose tip is already loaded (merged or level
    // with the default branch), fetch the rest in small aliased batches.
    const pending = data.branches.nodes.filter((b: any) => /^[0-9a-f]{40}$/.test(b.target?.oid) && !seen.has(b.target.oid));
    const batches: any[][] = [];
    for (let i = 0; i < pending.length; i += 6) batches.push(pending.slice(i, i + 6));
    const deeperDone = deeper();
    await pool(batches, 4, async (batch) => {
      const fields = batch
        .map((b, i) => `b${i}: object(oid: "${b.target.oid}") { ... on Commit { history(first: 30) { nodes { ...C } } } }`)
        .join('\n');
      const q = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } } ${fragment}`;
      try {
        const r = await gql(q, { owner, name: repo });
        batch.forEach((_, i) => r[`b${i}`]?.history?.nodes.forEach(add));
      } catch {
        /* a failed batch only hides those branches' history */
      }
    });
    await deeperDone;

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
            ? `Without a token only ${shown.size} of ${branches.length}${branches.length === 100 ? '+' : ''} branches are loaded. Add a GitHub account to see them all.`
            : undefined,
      },
      commits: dateOrder(commits),
    };
  }

  return {
    kind: 'github',

    async deleteRemoteBranch(name) {
      return deleteBranchViaApi({
        tokens: await tokens(),
        preferred,
        url: `${API}${base}/git/refs/heads/${encodeBranchPath(name)}`,
        headers: (t) => ({ Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', Authorization: `Bearer ${t}` }),
        server: 'GitHub',
        branch: name,
        writeHint: 'It needs write access to the repo. For the GitJar GitHub app that means the Contents: Read and write permission; a fine-grained token needs Contents: Read and write too.',
      });
    },
    async cloneSource() {
      const t = preferred ?? (await tokens())[0]?.token ?? '';
      return { url: `${web}.git`, sshUrl: `git@github.com:${owner}/${repo}.git`, name: repo, auth: t ? basicAuth('x-access-token', t) : '' };
    },
    key: `${owner}/${repo}`,

    load: async () => ((await tokens()).length ? loadGraphQL() : loadRest()),

    async getCommit(sha): Promise<CommitDetail> {
      const c = await gh<any>(`${base}/commits/${sha}`);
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
        files: (c.files || []).map(ghFile),
      };
    },

    async compare(baseRev, headRev): Promise<Comparison> {
      const c = await gh<any>(`${base}/compare/${refPath(baseRev)}...${refPath(headRev)}?per_page=100`);
      const files: FileChange[] = (c.files || []).map(ghFile);
      return {
        base: c.base_commit?.sha,
        head: c.commits?.length ? c.commits[c.commits.length - 1].sha : c.merge_base_commit?.sha,
        mergeBase: c.merge_base_commit?.sha,
        ahead: c.ahead_by ?? 0,
        behind: c.behind_by ?? 0,
        // Oldest first from the API; GitHub lists at most 250 here.
        commits: (c.commits || []).map(restCommit).reverse(),
        files,
        // The compare API stops at 300 files.
        truncated: files.length >= 300 || (c.total_commits ?? 0) > (c.commits?.length ?? 0),
        webUrl: c.html_url,
      };
    },

    commitUrl: (sha) => `${web}/commit/${sha}`,
    branchUrl: (ref) => (ref.kind === 'tag' ? `${web}/releases/tag/${encodeURIComponent(ref.name)}` : `${web}/tree/${encodeURIComponent(ref.name)}`),
  };
}
