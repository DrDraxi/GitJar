import type { Commit, CommitDetail, Comparison, FileChange, Provider, Ref, RepoData } from '../types';
import { parseGitDiff } from '../lib/diff';
import { dateOrder, pool } from '../lib/order';
import { resolveTokens } from '../lib/connections';
import { basicAuth } from '../lib/clone';
import { deleteBranchViaApi, encodeBranchPath } from '../lib/branchDelete';

// Gitea and Forgejo (Codeberg) share the same /api/v1 REST API.
export const DEFAULT_GITEA_HOST = 'codeberg.org';

/** Accepts "owner/repo" or a repo URL (https or ssh) on any Gitea / Forgejo host. */
export function parseGiteaInput(input: string, fallbackHost = DEFAULT_GITEA_HOST): { host: string; owner: string; repo: string } | null {
  const s = input.trim().replace(/\/+$/, '');
  if (!s) return null;
  let host = fallbackHost;
  let path = s;
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/\/)(.+)$/.exec(s);
  if (/^(?:https?|ssh):\/\//.test(s) || /^[\w.-]+\.[a-z]{2,}(?::\d+)?\//i.test(s)) {
    const u = new URL(/^[a-z]+:\/\//.test(s) ? s : 'https://' + s);
    // ssh://git@host:2222/... — the port belongs to ssh, not to the web UI
    host = u.protocol === 'ssh:' ? u.hostname : u.host;
    path = u.pathname;
  } else if (scp && scp[1].includes('.')) {
    host = scp[1];
    path = scp[2];
  }
  // owner/repo[/src/branch/main/...] — anything after the repo is a page inside it
  const [owner, repo] = path.replace(/^\/+/, '').split('/');
  const name = repo?.replace(/\.git$/, '');
  return owner && name && /^[\w.-]+$/.test(owner) && /^[\w.-]+$/.test(name) ? { host, owner, repo: name } : null;
}

const PAGE = 50; // Gitea's default MAX_RESPONSE_ITEMS; larger limits are silently capped

export function giteaProvider(host: string, owner: string, repo: string): Provider {
  const api = `https://${host}/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const web = `https://${host}/${owner}/${repo}`;
  /** The token that last worked for this repo; tried first next time. */
  let preferred: string | null = null;

  async function req(path: string): Promise<Response> {
    // Every token for this host, best first; on 401/404 try the next one.
    const list = await resolveTokens('gitea', host, owner);
    const tries = list.length ? [...list] : [{ token: '', source: 'none' as const, label: undefined }];
    const pi = tries.findIndex((t) => t.token === preferred);
    if (pi > 0) tries.unshift(...tries.splice(pi, 1));
    let res!: Response;
    let token = '';
    let label: string | undefined;
    for (let i = 0; i < tries.length; i++) {
      ({ token, label } = tries[i]);
      try {
        res = await fetch(api + path, { headers: token ? { Authorization: `token ${token}` } : {} });
      } catch {
        throw new Error(
          `Could not reach ${host}. Check the host name. A self-hosted server must allow browser access: set ENABLED = true under [cors] in its app.ini.`,
        );
      }
      if (res.ok) {
        preferred = token;
        return res;
      }
      if (res.status !== 401 && res.status !== 404) break;
    }
    if (res.status === 401) throw new Error(token ? `${host} rejected the saved token${label ? ` of ${label}` : ''}.` : `This repository on ${host} needs a token.`);
    if (res.status === 404) throw new Error(`Repository ${owner}/${repo} not found on ${host}${token ? '' : '. Private repos need a token: add this server on the start screen'}.`);
    if (res.status === 429) throw new Error(`${host} rate limit reached. Try again shortly.`);
    let msg = `${host} request failed (${res.status})`;
    try {
      msg = (await res.json()).message || msg;
    } catch {
      /* not JSON */
    }
    throw new Error(msg);
  }
  const get = async <T>(path: string): Promise<T> => (await req(path)).json();

  /** Pages through a list endpoint until it runs out or `max` items are in. */
  async function list<T>(path: string, max: number): Promise<T[]> {
    const sep = path.includes('?') ? '&' : '?';
    const out: T[] = [];
    for (let page = 1; out.length < max; page++) {
      const items = await get<T[]>(`${path}${sep}limit=${PAGE}&page=${page}`);
      out.push(...(items || []));
      if (!items || items.length < PAGE) break;
    }
    return out.slice(0, max);
  }

  // Cheap commit listing: skip per-commit stats, signature checks and file lists.
  const commitsQ = (ref: string) => `/commits?sha=${encodeURIComponent(ref)}&stat=false&verification=false&files=false`;

  const toCommit = (c: any): Commit => ({
    sha: c.sha,
    parents: (c.parents || []).map((p: any) => p.sha),
    author: c.commit?.author?.name || c.author?.login || 'unknown',
    email: c.commit?.author?.email,
    date: Date.parse(c.commit?.committer?.date || c.commit?.author?.date || c.created),
    subject: (c.commit?.message || '').split('\n')[0],
    avatarUrl: c.author?.avatar_url || undefined,
  });

  return {
    kind: 'gitea',

    async compare(base, head): Promise<Comparison> {
      // Gitea 1.22+ / Forgejo 8+. Lists commits (with the files each touched), not the diff.
      let c: any;
      try {
        c = await get<any>(`/compare/${encodeBranchPath(base)}...${encodeBranchPath(head)}`);
      } catch (e: any) {
        throw new Error(/404/.test(e.message || '') ? `This server can't compare branches through its API (needs Gitea 1.22 or Forgejo 8). Open the comparison on the web instead.` : e.message);
      }
      const raw: any[] = c?.commits || [];
      const byPath = new Map<string, FileChange>();
      const statusMap: Record<string, FileChange['status']> = { added: 'added', removed: 'deleted', deleted: 'deleted', renamed: 'renamed', copied: 'copied' };
      // Oldest first, so the newest status of each file wins.
      for (const rc of [...raw].sort((a, b) => Date.parse(a.created || a.commit?.committer?.date) - Date.parse(b.created || b.commit?.committer?.date))) {
        for (const f of rc.files || []) {
          const prev = byPath.get(f.filename);
          const st = statusMap[f.status] || 'modified';
          byPath.set(f.filename, {
            path: f.filename,
            status: prev?.status === 'added' && st !== 'deleted' ? 'added' : prev && st === 'added' ? 'modified' : st,
            additions: 0,
            deletions: 0,
            truncated: true,
          });
        }
      }
      const commits = dateOrder(raw.map(toCommit));
      return {
        base,
        head,
        ahead: c?.total_commits ?? commits.length,
        commits,
        files: [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path)),
        namesOnly: true,
        webUrl: `${web}/compare/${encodeBranchPath(base)}...${encodeBranchPath(head)}`,
      };
    },

    async deleteRemoteBranch(name) {
      return deleteBranchViaApi({
        tokens: await resolveTokens('gitea', host, owner),
        preferred,
        url: `${api}/branches/${encodeBranchPath(name)}`,
        headers: (t) => ({ Authorization: `token ${t}` }),
        server: host,
        branch: name,
        writeHint: 'The token needs the write:repository scope, and its account needs write access to the repo.',
      });
    },
    key: `${host}/${owner}/${repo}`,
    async cloneSource() {
      const t = preferred ?? (await resolveTokens('gitea', host, owner))[0]?.token ?? '';
      // Gitea takes a token as the user name when the password is x-oauth-basic.
      return { url: `${web}.git`, sshUrl: `git@${host}:${owner}/${repo}.git`, name: repo, auth: t ? basicAuth(t, 'x-oauth-basic') : '' };
    },

    async load(): Promise<RepoData> {
      const meta = await get<any>('');
      if (meta.empty) throw new Error(`${owner}/${repo} on ${host} has no commits yet.`);
      const def: string = meta.default_branch;
      const MAX_BRANCHES = 100;
      const [branches, tags, ...mainPages] = await Promise.all([
        list<any>('/branches', MAX_BRANCHES),
        get<any[]>(`/tags?limit=${PAGE}`).catch(() => []),
        // Up to 300 commits of the default branch, fetched side by side.
        ...[1, 2, 3, 4, 5, 6].map((p) => get<any[]>(`${commitsQ(def)}&limit=${PAGE}&page=${p}`).catch(() => [])),
      ]);

      const seen = new Set<string>();
      const raw: any[] = [];
      const add = (list: any[]) => list.forEach((c) => !seen.has(c.sha) && seen.add(c.sha) && raw.push(c));
      mainPages.forEach(add);

      // Other branches, most recently updated first; ones whose tip is already
      // loaded (merged, or level with the default branch) need no request.
      const MAX_EXTRA = 40;
      const others = branches
        .filter((b) => b.name !== def)
        .sort((a, b) => Date.parse(b.commit?.timestamp) - Date.parse(a.commit?.timestamp))
        .slice(0, MAX_EXTRA);
      await pool(
        others.filter((b) => !seen.has(b.commit?.id)),
        6,
        async (b) => add(await get<any[]>(`${commitsQ(b.name)}&limit=30`).catch(() => [])),
      );

      const shown = new Set([def, ...others.map((b) => b.name)]);
      const refs: Ref[] = [
        ...branches
          .filter((b) => shown.has(b.name))
          .map((b) => ({
            kind: 'local' as const,
            name: b.name,
            sha: b.commit.id,
            isDefault: b.name === def,
            isHead: b.name === def,
            date: Date.parse(b.commit.timestamp),
          })),
        ...tags.map((t) => ({ kind: 'tag' as const, name: t.name, sha: t.commit?.sha || t.id })),
      ];
      const head = branches.find((b) => b.name === def);
      const total = (meta.branch_count as number | undefined) ?? branches.length;
      return {
        repo: {
          kind: 'gitea',
          name: meta.name,
          fullName: meta.full_name,
          defaultBranch: def,
          head: { branch: def ?? null, sha: head?.commit.id ?? raw[0]?.sha ?? null },
          refs,
          webUrl: meta.html_url,
          note: total > shown.size ? `Showing the ${shown.size} most recently updated of ${total} branches.` : undefined,
        },
        commits: dateOrder(raw.map(toCommit)),
      };
    },

    async getCommit(sha): Promise<CommitDetail> {
      const [c, diff] = await Promise.all([
        get<any>(`/git/commits/${sha}`),
        // Raw diff (Gitea 1.16+ / all Forgejo). Older servers only list the files.
        req(`/git/commits/${sha}.diff`).then((r) => r.text()).catch(() => null),
      ]);
      const statusMap: Record<string, FileChange['status']> = { added: 'added', removed: 'deleted', deleted: 'deleted', renamed: 'renamed', copied: 'copied' };
      const files: FileChange[] =
        diff !== null
          ? parseGitDiff(diff)
          : (c.files || []).map((f: any): FileChange => ({
              path: f.filename,
              status: statusMap[f.status] || 'modified',
              additions: 0,
              deletions: 0,
              truncated: true,
            }));
      return {
        sha: c.sha,
        parents: (c.parents || []).map((p: any) => p.sha),
        author: c.commit?.author?.name || c.author?.login,
        email: c.commit?.author?.email,
        date: Date.parse(c.commit?.author?.date),
        committer: c.commit?.committer?.name,
        committerDate: Date.parse(c.commit?.committer?.date),
        message: c.commit?.message || '',
        avatarUrl: c.author?.avatar_url || undefined,
        webUrl: c.html_url,
        files,
      };
    },

    commitUrl: (sha) => `${web}/commit/${sha}`,
    branchUrl: (ref) => `${web}/src/${ref.kind === 'tag' ? 'tag' : 'branch'}/${encodeURIComponent(ref.name)}`,
  };
}
