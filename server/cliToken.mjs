// Borrow the token of an already signed-in `gh` / `glab` CLI, so the app works
// with private repos without asking for a token. The token is handed only to
// the UI on this machine (see the loopback checks in api.mjs) and is never
// written anywhere by git-jares.
import { execFile } from 'node:child_process';

const HOST_RE = /^[a-z0-9.-]+(:\d+)?$/i;

function run(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: 8000 }, (err, stdout) => {
      resolve(err ? '' : stdout.trim());
    });
  });
}

export async function cliToken(kind, host) {
  if (kind === 'github') {
    const h = host && HOST_RE.test(host) ? host : 'github.com';
    const token = await run('gh', ['auth', 'token', '--hostname', h]);
    return token ? { token, source: 'gh' } : { token: null };
  }
  if (kind === 'gitlab') {
    const h = host && HOST_RE.test(host) ? host : 'gitlab.com';
    const token = await run('glab', ['config', 'get', 'token', '--host', h]);
    return token ? { token, source: 'glab' } : { token: null };
  }
  return { token: null };
}
