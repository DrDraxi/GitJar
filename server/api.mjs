// HTTP API for local repositories. Mounted into the Vite dev server, the
// standalone server (npm start) and the Electron app.
//
// It only ever answers requests addressed to a loopback host and coming from
// a loopback origin, which blocks other websites (and DNS-rebinding tricks)
// from driving git on this machine.
import * as git from './git.mjs';
import { cliToken } from './cliToken.mjs';
import * as workspace from './workspace.mjs';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function hostnameOf(hostHeader) {
  if (!hostHeader) return '';
  if (hostHeader.startsWith('[')) return hostHeader.slice(0, hostHeader.indexOf(']') + 1);
  return hostHeader.split(':')[0];
}

function isLocalRequest(req) {
  if (!LOOPBACK.has(hostnameOf(req.headers.host))) return false;
  const origin = req.headers.origin;
  if (origin) {
    try {
      if (!LOOPBACK.has(new URL(origin).hostname)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function send(res, status, body) {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(json);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (c) => {
      data += c;
      if (data.length > 1e6) reject(new git.GitError('Body too large'));
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        reject(new git.GitError('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

const routes = {
  'GET /api/health': async () => ({ ok: true, app: 'git-jares' }),
  'GET /api/cli-token': async (q) => cliToken(q.get('kind'), q.get('host')),
  'GET /api/workspace': async () => workspace.getWorkspace(),
  'POST /api/workspace/folder': async (_q, b) => (b.remove ? workspace.removeFolder(b.path) : workspace.addFolder(b.path)),
  'POST /api/workspace/discover': async () => workspace.discover(),
  'GET /api/repo': async (q) => git.getRepo(await git.resolveRepo(q.get('path'))),
  'GET /api/log': async (q) => git.getLog(await git.resolveRepo(q.get('path')), q.get('limit')),
  'GET /api/commit': async (q) => git.getCommit(await git.resolveRepo(q.get('path')), q.get('sha')),
  'GET /api/wip': async (q) => git.getWorkingChanges(await git.resolveRepo(q.get('path'))),
  'POST /api/checkout': async (_q, b) => ({ output: await git.checkout(await git.resolveRepo(b.path), b.ref, b.kind) }),
  'POST /api/fetch': async (_q, b) => ({ output: await git.fetchAll(await git.resolveRepo(b.path)) }),
  'POST /api/pull': async (_q, b) => ({ output: await git.pull(await git.resolveRepo(b.path)) }),
  'POST /api/push': async (_q, b) => ({ output: await git.push(await git.resolveRepo(b.path)) }),
};

export function createApiHandler() {
  return async function apiHandler(req, res, next) {
    const url = new URL(req.url || '/', 'http://localhost');
    if (!url.pathname.startsWith('/api/')) return next ? next() : send(res, 404, { error: 'Not found' });

    if (!isLocalRequest(req)) return send(res, 403, { error: 'Local API is only available on this machine' });
    if (req.method === 'POST' && !String(req.headers['content-type'] || '').includes('application/json')) {
      return send(res, 415, { error: 'Expected JSON' });
    }

    const route = routes[`${req.method} ${url.pathname}`];
    if (!route) return send(res, 404, { error: 'Not found' });
    try {
      const body = req.method === 'POST' ? await readBody(req) : {};
      send(res, 200, await route(url.searchParams, body));
    } catch (err) {
      send(res, err instanceof git.GitError ? err.status : 500, { error: err.message || String(err) });
    }
  };
}
