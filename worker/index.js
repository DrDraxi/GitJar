// GitJar's web host: serves the static site (dist/) and finishes "Sign in
// with GitHub". GitHub's token endpoint needs the app's client secret and
// doesn't allow browser calls, so this exchanges the one-time code (and later
// the refresh token) for the browser. It stores nothing and logs nothing.
//
// Settings: GITHUB_CLIENT_ID (var, in wrangler.jsonc) and GITHUB_CLIENT_SECRET
// (secret: `npx wrangler secret put GITHUB_CLIENT_SECRET`).
//
// It also serves desktop app updates from /update/. The repo is private, so
// the app can't read its GitHub releases itself: this reads the newest
// release with a read-only token (secret GITHUB_RELEASES_TOKEN, a
// fine-grained token with Contents: read on RELEASES_REPO only) and hands
// out latest.json with download links back through here. The installers are
// signed with the updater key, and the app checks that signature.

const TOKEN_URL = 'https://github.com/login/oauth/access_token';

function reply(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
  });
}

async function exchange(env, params) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'GitJar' },
    body: JSON.stringify({ client_id: env.GITHUB_CLIENT_ID, client_secret: env.GITHUB_CLIENT_SECRET, ...params }),
  });
  let body;
  try {
    body = await res.json();
  } catch {
    return reply(502, { error: 'bad_gateway', error_description: `GitHub answered ${res.status}` });
  }
  // Pass back only what the page needs.
  const keep = ['access_token', 'expires_in', 'refresh_token', 'refresh_token_expires_in', 'token_type', 'error', 'error_description'];
  const out = Object.fromEntries(keep.filter((k) => body[k] !== undefined).map((k) => [k, body[k]]));
  return reply(out.error ? 400 : 200, out);
}

async function auth(request, env, path) {
  if (request.method !== 'POST') return reply(405, { error: 'method_not_allowed' });
  // Only this site's own pages may use it.
  const origin = request.headers.get('Origin');
  if (origin !== new URL(request.url).origin) return reply(403, { error: 'forbidden' });
  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) {
    return reply(500, { error: 'not_configured', error_description: 'GitHub sign-in is not set up on this server.' });
  }
  let args;
  try {
    args = await request.json();
  } catch {
    return reply(400, { error: 'bad_request' });
  }
  const str = (v) => (typeof v === 'string' && v.length > 0 && v.length < 2000 ? v : null);

  if (path === '/auth/token') {
    const code = str(args.code), verifier = str(args.code_verifier), redirect = str(args.redirect_uri);
    if (!code || !verifier || !redirect) return reply(400, { error: 'bad_request' });
    if (new URL(redirect).origin !== new URL(request.url).origin) return reply(400, { error: 'bad_redirect' });
    return exchange(env, { code, code_verifier: verifier, redirect_uri: redirect });
  }
  if (path === '/auth/refresh') {
    const rt = str(args.refresh_token);
    if (!rt) return reply(400, { error: 'bad_request' });
    return exchange(env, { grant_type: 'refresh_token', refresh_token: rt });
  }
  return reply(404, { error: 'not_found' });
}

const GH_API = 'https://api.github.com';

function gh(env, path, accept = 'application/vnd.github+json') {
  return fetch(`${GH_API}${path}`, {
    headers: {
      Accept: accept,
      Authorization: `Bearer ${env.GITHUB_RELEASES_TOKEN}`,
      'User-Agent': 'GitJar-update',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    redirect: 'manual',
  });
}

/** A release asset's short-lived download address (GitHub redirects to its storage). */
async function assetLocation(env, asset) {
  const res = await gh(env, new URL(asset.url).pathname, 'application/octet-stream');
  const to = res.headers.get('Location');
  if (res.status >= 300 && res.status < 400 && to) return { to };
  if (res.ok) return { res };
  return null;
}

function text(status, body) {
  return new Response(body, { status, headers: { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' } });
}

async function update(request, env, path) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return text(405, 'method not allowed');
  if (!env.GITHUB_RELEASES_TOKEN || !env.RELEASES_REPO) return text(503, 'updates are not set up on this server');
  const repo = env.RELEASES_REPO;

  if (path === '/update/latest.json') {
    // Newest published release (GitHub skips drafts and pre-releases here).
    const rel = await gh(env, `/repos/${repo}/releases/latest`);
    if (rel.status === 404) return new Response(null, { status: 204 }); // no release yet: "no update"
    if (!rel.ok) return text(502, `GitHub answered ${rel.status}`);
    const release = await rel.json();
    const asset = (release.assets || []).find((a) => a.name === 'latest.json');
    if (!asset) return new Response(null, { status: 204 }); // a release made by hand, without updater files
    const loc = await assetLocation(env, asset);
    if (!loc) return text(502, 'could not read latest.json');
    const raw = loc.res ?? (await fetch(loc.to));
    if (!raw.ok) return text(502, `latest.json download answered ${raw.status}`);
    let manifest;
    try {
      manifest = await raw.json();
    } catch {
      return text(502, 'latest.json is not valid JSON');
    }
    // Point downloads back here; the GitHub links need the token.
    const origin = new URL(request.url).origin;
    const tag = encodeURIComponent(release.tag_name);
    for (const p of Object.values(manifest.platforms || {})) {
      if (p && typeof p.url === 'string') {
        const name = decodeURIComponent(p.url.split('/').pop());
        p.url = `${origin}/update/download/${tag}/${encodeURIComponent(name)}`;
      }
    }
    return new Response(JSON.stringify(manifest), {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
    });
  }

  const m = path.match(/^\/update\/download\/([^/]+)\/([^/]+)$/);
  if (m) {
    const tag = decodeURIComponent(m[1]), name = decodeURIComponent(m[2]);
    if (!/^v[\w.+-]{1,60}$/.test(tag) || !/^[\w.+-]{1,200}$/.test(name)) return text(400, 'bad request');
    const rel = await gh(env, `/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`);
    if (!rel.ok) return text(rel.status === 404 ? 404 : 502, 'release not found');
    const release = await rel.json();
    if (release.draft) return text(404, 'release not found');
    const asset = (release.assets || []).find((a) => a.name === name);
    if (!asset) return text(404, 'file not found');
    const loc = await assetLocation(env, asset);
    if (!loc) return text(502, 'could not read the file');
    if (loc.to) return Response.redirect(loc.to, 302);
    return new Response(loc.res.body, { headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' } });
  }
  return text(404, 'not found');
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/auth/')) return auth(request, env, url.pathname);
    if (url.pathname.startsWith('/update/')) return update(request, env, url.pathname);
    return env.ASSETS.fetch(request);
  },
};
