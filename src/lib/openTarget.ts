// The start screen's single "open" field: works out what was pasted.
import { routeFor } from '../components/routes';
import { parseGithubInput } from '../providers/github';
import { parseGitlabInput } from '../providers/gitlab';
import { parseGiteaInput } from '../providers/gitea';
import { GITHUB_HOST, getConnections } from './connections';

export type OpenTarget =
  | { route: string }
  | { error: string }
  /** A link to a server we don't know: GitLab or Gitea? */
  | { ask: { host: string; gitlab: string | null; gitea: string | null } };

const looksLikePath = (s: string) => /^([a-zA-Z]:[\\/]|\\\\|\/|~[\\/]?|\.\.?[\\/])/.test(s);

function hostOf(s: string): string | null {
  const ssh = /^(?:[^@/\s]+@)([^:/\s]+):(?!\/\/)/.exec(s);
  if (ssh) return ssh[1].toLowerCase();
  if (/^(?:https?|ssh):\/\//.test(s) || /^[\w.-]+\.[a-z]{2,}(?::\d+)?\//i.test(s)) {
    try {
      const u = new URL(/^[a-z]+:\/\//.test(s) ? s : 'https://' + s);
      return (u.protocol === 'ssh:' ? u.hostname : u.host).toLowerCase();
    } catch {
      return null;
    }
  }
  return null;
}

export function openTarget(input: string, localOk: boolean): OpenTarget {
  const s = input.trim();
  if (!s) return { error: 'Paste a repository link, owner/repo, or a folder path.' };
  if (looksLikePath(s)) {
    return localOk ? { route: routeFor.local(s) } : { error: 'Folders on your computer open in the desktop app.' };
  }

  const host = hostOf(s);
  const gitlab = () => {
    const r = parseGitlabInput(s);
    return r ? routeFor.gitlab(r.host, r.path) : null;
  };
  const gitea = () => {
    const r = parseGiteaInput(s);
    return r ? routeFor.gitea(r.host, r.owner, r.repo) : null;
  };

  if (!host || host === GITHUB_HOST || host === 'www.github.com') {
    const r = parseGithubInput(s);
    return r ? { route: routeFor.github(r.owner, r.repo) } : { error: 'Use owner/repo or a full repository link.' };
  }

  // A server we have a connection for, or a well-known one.
  const known = getConnections().find((c) => c.kind !== 'github' && c.host.toLowerCase() === host);
  const kind = known?.kind ?? (host === 'gitlab.com' || /(^|\.)gitlab\./.test(host) ? 'gitlab' : host === 'codeberg.org' || /(^|\.)(gitea|forgejo)\./.test(host) ? 'gitea' : null);
  // GitLab links put pages after /-/, which settles it too.
  const guessed = kind ?? (s.includes('/-/') ? 'gitlab' : null);
  if (guessed) {
    const route = guessed === 'gitlab' ? gitlab() : gitea();
    return route ? { route } : { error: 'That link doesn\'t point at a repository.' };
  }
  const gl = gitlab();
  const gt = gitea();
  if (!gl && !gt) return { error: 'That link doesn\'t point at a repository.' };
  return { ask: { host, gitlab: gl, gitea: gt } };
}
