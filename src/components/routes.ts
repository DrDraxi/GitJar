export const routeFor = {
  local: (path: string) => `#/local/${encodeURIComponent(path)}`,
  github: (owner: string, repo: string) => `#/github/${owner}/${repo}`,
  gitlab: (host: string, path: string) => `#/gitlab/${host}/${path}`,
};
