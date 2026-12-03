// Deleting a branch on a hosted repo through the server's API. Every sign-in
// for the repo is tried in turn (the one that loaded it first), because the
// account that can read a repo isn't always one that can write to it.
import type { ResolvedToken } from './store';
import { tokenLabel } from './remoteAuth';

export interface ApiDelete {
  /** Sign-ins for the repo, best first. */
  tokens: ResolvedToken[];
  /** The token that loaded the repo; tried first. */
  preferred: string | null;
  url: string;
  headers: (token: string) => Record<string, string>;
  /** "GitHub", "codeberg.org"… */
  server: string;
  branch: string;
  /** What a sign-in needs to be allowed to delete branches there. */
  writeHint: string;
}

/** Each path segment encoded, slashes kept (GitHub and Gitea want them as-is). */
export const encodeBranchPath = (b: string) => b.split('/').map(encodeURIComponent).join('/');

async function message(res: Response): Promise<string> {
  try {
    const b = await res.json();
    return String(b?.message || b?.error || '');
  } catch {
    return '';
  }
}

export async function deleteBranchViaApi(o: ApiDelete): Promise<{ via?: string }> {
  const tries = o.tokens.filter((t) => t.token);
  const pi = tries.findIndex((t) => t.token === o.preferred);
  if (pi > 0) tries.unshift(...tries.splice(pi, 1));
  if (!tries.length) throw new Error(`Deleting a branch needs a sign-in with write access to the repository. Add a ${o.server} connection on the start screen. ${o.writeHint}`);
  const refused: string[] = [];
  let lastMsg = '';
  for (const t of tries) {
    let res: Response;
    try {
      res = await fetch(o.url, { method: 'DELETE', headers: o.headers(t.token) });
    } catch {
      throw new Error(`Could not reach ${o.server}.`);
    }
    if (res.ok) return { via: tokenLabel(t) };
    const msg = await message(res);
    // Somebody already deleted it: that's what was wanted.
    if (res.status === 404 && /branch|reference|ref /i.test(msg) && !/repo|project/i.test(msg)) return {};
    if (res.status === 422 && /does not exist/i.test(msg)) return {};
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      // 403 on a protected / default branch is the branch, not the sign-in.
      if (res.status === 403 && /protect|default branch/i.test(msg)) throw new Error(`${o.server} won't delete ${o.branch}: ${msg}`);
      refused.push(tokenLabel(t));
      lastMsg = msg;
      continue;
    }
    throw new Error(`${o.server} couldn't delete ${o.branch}${msg ? `: ${msg}` : ` (${res.status})`}`);
  }
  throw new Error(
    `${o.server} didn't let ${[...new Set(refused)].join(', ')} delete ${o.branch}${lastMsg ? ` ("${lastMsg}")` : ''}. ${o.writeHint}`,
  );
}
