// GitJar's web host: serves the static site (dist/) and finishes "Sign in
// with GitHub". GitHub's token endpoint needs the app's client secret and
// doesn't allow browser calls, so this exchanges the one-time code (and later
// the refresh token) for the browser. It stores nothing and logs nothing.
//
// Settings: GITHUB_CLIENT_ID (var, in wrangler.jsonc) and GITHUB_CLIENT_SECRET
// (secret: `npx wrangler secret put GITHUB_CLIENT_SECRET`).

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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/auth/')) return auth(request, env, url.pathname);
    return env.ASSETS.fetch(request);
  },
};
