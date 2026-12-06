import type { Commit, CommitDetail, Comparison, FileChange, Provider, Ref, RepoData } from '../types';
import { clip, countLines, markSubmodule } from '../lib/diff';
import { dateOrder } from '../lib/order';
import { resolveTokens } from '../lib/connections';
import { basicAuth } from '../lib/clone';
import { deleteBranchViaApi } from '../lib/branchDelete';

export const DEFAULT_GITLAB_HOST = 'gitlab.com';

/** Accepts "group/sub/project" or a full project URL on any GitLab host. */
export function parseGitlabInput(input: string, fallbackHost = DEFAULT_GITLAB_HOST): { host: string; path: string } | null {
  let s = input.trim().replace(/\.git$/, '').replace(/\/+$/, '');
  if (!s) return null;
  const ssh = /^git@([^:]+):(.+)$/.exec(s);
  if (ssh) return { host: ssh[1], path: ssh[2] };
  if (/^https?:\/\//.test(s) || /^[\w.-]+\.[a-z]{2,}\//i.test(s)) {
    const u = new URL(/^https?:\/\//.test(s) ? s : 'https://' + s);
    s = u.pathname.replace(/^\/+/, '').split('/-/')[0].replace(/\/+$/, '');
    return s.includes('/') ? { host: u.host, path: s } : null;
  }
  return s.includes('/') ? { host: fallbackHost, path: s } : null;
}

export function gitlabProvider(host: string, projectPath: string): Provider {
  const api = `https://${host}/api/v4`;
  const id = encodeURIComponent(projectPath);
  const web = `https://${host}/${projectPath}`;
  /** The token that last worked for this project; tried first next time. */
  let preferred: string | null = null;

  async function gl<T>(path: string): Promise<T> {
    // Every token for this host, best first; on 401/404 try the next one.
    const list = await resolveTokens('gitlab', host, projectPath.split('/')[0]);
    const tries = list.length ? [...list] : [{ token: '', source: 'none' as const, label: undefined }];
    const pi = tries.findIndex((t) => t.token === preferred);
    if (pi > 0) tries.unshift(...tries.splice(pi, 1));
    let res!: Response;
    let token = '';
    let label: string | undefined;
    for (let i = 0; i < tries.length; i++) {
      ({ token, label } = tries[i]);
      try {
        res = await fetch(api + path, { headers: token ? { 'PRIVATE-TOKEN': token } : {} });
      } catch {
        throw new Error(`Could not reach ${host}. Check the host name, or the server may not allow browser access (CORS).`);
      }
      if (res.ok) {
        preferred = token;
        return res.json();
      }
      if (res.status !== 401 && res.status !== 404) break;
    }
    if (res.status === 401) throw new Error(token ? `GitLab rejected the saved token${label ? ` of ${label}` : ''}.` : 'This GitLab project needs a token.');
    if (res.status === 404) throw new Error(`Project ${projectPath} not found on ${host}${token ? '' : '. Private projects need a token: add this server on the start screen'}.`);
    if (res.status === 429) throw new Error('GitLab rate limit reached. Try again shortly.');
    throw new Error(`GitLab request failed (${res.status})`);
  }

  const toCommit = (c: any): Commit => ({
    sha: c.id,
    parents: c.parent_ids || [],
    author: c.author_name,
    email: c.author_email,
    date: Date.parse(c.committed_date),
    subject: c.title,
  });

  const glFile = (d: any): FileChange => {
    const status: FileChange['status'] = d.new_file ? 'added' : d.deleted_file ? 'deleted' : d.renamed_file ? 'renamed' : 'modified';
    const clipped = clip(d.diff || undefined);
    return markSubmodule({
      path: d.deleted_file ? d.old_path : d.new_path,
      oldPath: d.renamed_file ? d.old_path : undefined,
      status,
      ...countLines(d.diff || ''),
      binary: !d.diff && !d.too_large && status !== 'renamed',
      patch: clipped.patch,
      truncated: d.too_large || clipped.truncated,
    });
  };

  return {
    kind: 'gitlab',

    async compare(base, head, opts = {}): Promise<Comparison> {
      const q = (from: string, to: string, straight: boolean) =>
        `/projects/${id}/repository/compare?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&straight=${straight}`;
      // The commits head has (from base to head), and the ones base has (for "behind").
      const [c, back] = await Promise.all([
        gl<any>(q(base, head, !!opts.direct)),
        gl<any>(q(head, base, false)).catch(() => null),
      ]);
      const commits = (c.commits || []).map(toCommit).reverse();
      return {
        base,
        head,
        ahead: commits.length,
        behind: back?.commits?.length ?? 0,
        commits,
        files: (c.diffs || []).map(glFile),
        truncated: !!c.compare_timeout,
        webUrl: c.web_url || `${web}/-/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`,
      };
    },
    compareDirect: true,

    async deleteRemoteBranch(name) {
      return deleteBranchViaApi({
        tokens: await resolveTokens('gitlab', host, projectPath.split('/')[0]),
        preferred,
        // GitLab wants the whole branch name encoded, slashes included.
        url: `${api}/projects/${id}/repository/branches/${encodeURIComponent(name)}`,
        headers: (t) => ({ 'PRIVATE-TOKEN': t }),
        server: host,
        branch: name,
        writeHint: 'The token needs the api scope, and at least the Developer role on the project.',
      });
    },
    key: `${host}/${projectPath}`,
    async cloneSource() {
      const t = preferred ?? (await resolveTokens('gitlab', host, projectPath.split('/')[0]))[0]?.token ?? '';
      return { url: `${web}.git`, sshUrl: `git@${host}:${projectPath}.git`, name: projectPath.split('/').pop()!, auth: t ? basicAuth('oauth2', t) : '' };
    },

    async load(): Promise<RepoData> {
      const [project, branches, tags] = await Promise.all([
        gl<any>(`/projects/${id}`),
        gl<any[]>(`/projects/${id}/repository/branches?per_page=100`),
        gl<any[]>(`/projects/${id}/repository/tags?per_page=50&order_by=updated`).catch(() => []),
      ]);
      // `all=true` walks every branch like `git log --all`.
      const pages = await Promise.all(
        [1, 2, 3, 4, 5].map((p) => gl<any[]>(`/projects/${id}/repository/commits?all=true&per_page=100&page=${p}`).catch(() => [])),
      );
      const def: string = project.default_branch;
      const refs: Ref[] = [
        ...branches.map((b) => ({
          kind: 'local' as const,
          name: b.name,
          sha: b.commit.id,
          isDefault: b.default || b.name === def,
          isHead: b.name === def,
          date: Date.parse(b.commit.committed_date),
        })),
        ...tags.map((t) => ({ kind: 'tag' as const, name: t.name, sha: t.commit.id })),
      ];
      const head = branches.find((b) => b.name === def);
      return {
        repo: {
          kind: 'gitlab',
          name: project.name,
          fullName: project.path_with_namespace,
          defaultBranch: def,
          head: { branch: def ?? null, sha: head?.commit.id ?? null },
          refs,
          webUrl: project.web_url,
          note: branches.length === 100 ? 'Showing the first 100 branches.' : undefined,
        },
        commits: dateOrder(pages.flat().map(toCommit)),
      };
    },

    async getCommit(sha): Promise<CommitDetail> {
      const [c, diffs] = await Promise.all([
        gl<any>(`/projects/${id}/repository/commits/${sha}`),
        gl<any[]>(`/projects/${id}/repository/commits/${sha}/diff?per_page=100`),
      ]);
      return {
        sha: c.id,
        parents: c.parent_ids,
        author: c.author_name,
        email: c.author_email,
        date: Date.parse(c.authored_date),
        committer: c.committer_name,
        committerDate: Date.parse(c.committed_date),
        message: c.message,
        webUrl: c.web_url,
        files: diffs.map(glFile),
      };
    },

    commitUrl: (sha) => `${web}/-/commit/${sha}`,
    branchUrl: (ref) => `${web}/-/${ref.kind === 'tag' ? 'tags' : 'tree'}/${encodeURIComponent(ref.name)}`,
  };
}
