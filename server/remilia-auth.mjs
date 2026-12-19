// Sign-in with remilia.net for your own site, and the token its chat needs in the browser. Node 18 or newer, no
// dependencies. It runs the OAuth Authorization Code flow with PKCE as a public client from your server:
//
//   GET  /auth/login?back=/chat   off to remilia.net's sign-in page
//   GET  /auth/callback           back from it: sets a signed session cookie and a sealed chat cookie
//   POST /auth/token              a fresh access token for the chat in this browser (renewed with the refresh token)
//   POST /auth/logout             forgets this browser's sign-in
//
// The refresh token never reaches page scripts: the browser keeps it encrypted in an HttpOnly cookie, and the
// access tokens live in the server's memory, one per browser. remilia.net may hand out a new refresh token with each
// renewal and stop taking the old one, so renewals run one at a time per browser and the cookie always gets the
// newest. Nothing is written to disk.
//
//   import { remiliaAuth } from './remilia-auth.mjs';
//   const auth = remiliaAuth({ clientId: 'your-client', origin: 'https://example.com', secret: process.env.SESSION_SECRET, userAgent: 'example.com' });
//   http.createServer(async (req, res) => { if (await auth.handle(req, res)) return; const me = auth.who(req); ... });
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export const CHAT_SCOPE = 'openid remilia:chat.read remilia:chat.write';
export const SOCIAL_SCOPES = 'remilia:social.read remilia:social.write remilia:pokes.write';
const AUTH = '/oidc/realms/remilia/protocol/openid-connect/auth';
const TOKEN = '/oidc/realms/remilia/protocol/openid-connect/token';
const ME = '/api/v1/me';
const SAFE = /^[A-Za-z0-9._~+/=-]{8,8192}$/;
const b64 = (b) => Buffer.from(b).toString('base64url');
const sha = (v) => createHash('sha256').update(v).digest();

// the claims of a JWT, read without checking it: only used after remilia.net took the token
function claims(t) { try { const c = JSON.parse(Buffer.from(String(t).split('.')[1] ?? '', 'base64url').toString('utf8')); return c && typeof c === 'object' ? c : {}; } catch { return {}; } }

// a local path to go back to after signing in; anything that could leave the site becomes /
export function safeBack(v) {
  if (typeof v !== 'string' || v.length > 200 || !/^\/(?![/\\])/.test(v)) return '/';
  try { return new URL(v, 'http://x').origin === 'http://x' ? v : '/'; } catch { return '/'; }
}

export function remiliaAuth(o) {
  if (!o || !o.clientId) throw new Error('remiliaAuth: clientId is required (the client remilia.net gave you)');
  if (!o.origin) throw new Error('remiliaAuth: origin is required, e.g. https://example.com');
  if (typeof o.secret !== 'string' || o.secret.length < 32) throw new Error('remiliaAuth: secret needs at least 32 characters');
  if (!o.userAgent) throw new Error('remiliaAuth: userAgent is required; remilia.net turns some default user agents away');
  const base = (o.base || 'https://www.remilia.net').replace(/\/$/, ''), origin = o.origin.replace(/\/$/, '');
  const prefix = o.paths || '/auth', redirect = origin + prefix + '/callback', scope = o.scope || CHAT_SCOPE;
  const now = o.now || Date.now, f = o.fetch || globalThis.fetch, secure = origin.startsWith('https:') ? '; Secure' : '';
  const name = o.cookie || 'rn', SESSION_MS = (o.sessionDays || 30) * 86400_000, CHAT_S = (o.chatDays || 60) * 86400;
  // one key to seal the chat cookie and another to sign the session, both from the secret
  const key = createHash('sha256').update('remilia-auth:seal:').update(o.secret).digest();
  const signKey = createHash('sha256').update('remilia-auth:sign:').update(o.secret).digest();
  const pending = new Map(), keys = new Map(), renewing = new Map(), ended = new Set();
  // the access tokens in memory: the refresh token is in the cookie anyway, so old ones can go
  const remember = (d, k) => {
    if (keys.size >= 5000) for (const [x, v] of keys) if (v.until < now() || keys.size >= 5000) keys.delete(x); else break;
    keys.set(d, k);
  };
  const end = (d) => { keys.delete(d); ended.add(d); if (ended.size > 10_000) ended.delete(ended.values().next().value); };

  const mac = (kind, v) => createHmac('sha256', signKey).update(`${kind}:${v}`).digest('base64url');
  const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };
  const cookies = (req) => Object.fromEntries(String(req.headers.cookie || '').split(/;\s*/).map((c) => { const i = c.indexOf('='); return i > 0 ? [c.slice(0, i), c.slice(i + 1)] : ['', '']; }));
  const cookie = (n, v, age, path = '/') => `${n}=${v}; Path=${path}; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(age)}${secure}`;
  const json = (res, code, v, extra = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra }); res.end(JSON.stringify(v)); };
  const go = (res, to, set = []) => { res.writeHead(303, { Location: to, 'Cache-Control': 'no-store', ...(set.length ? { 'Set-Cookie': set } : {}) }); res.end(); };

  // encrypted so the browser cannot read the refresh token in it
  function seal(v) {
    const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', key, iv);
    const body = Buffer.concat([c.update(JSON.stringify(v), 'utf8'), c.final()]);
    return b64(Buffer.concat([iv, c.getAuthTag(), body]));
  }
  function unseal(v) {
    try {
      const raw = Buffer.from(String(v), 'base64url');
      if (raw.length < 29) return null;
      const d = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12)); d.setAuthTag(raw.subarray(12, 28));
      return JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8'));
    } catch { return null; }
  }

  // one call to remilia.net: no redirects, 8 s, JSON or null. Errors are swallowed so no token ends up in a log
  async function call(path, init, seen) {
    try {
      const r = await f(base + path, { ...init, headers: { ...init.headers, accept: 'application/json', 'user-agent': o.userAgent }, redirect: 'manual', signal: AbortSignal.timeout(8000) });
      if (seen) seen.code = r.status;
      if (r.status !== 200) { await r.body?.cancel?.().catch(() => {}); return null; }
      const v = await r.json();
      return v && typeof v === 'object' ? v : null;
    } catch { return null; }
  }
  const tokenCall = (form, seen) => call(TOKEN, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: o.clientId, ...form }).toString() }, seen);

  // a token answer as a chat key; null when it cannot read and write the chat
  function chatKey(tok) {
    const access = tok?.access_token;
    if (typeof access !== 'string' || !SAFE.test(access)) return null;
    const c = claims(access), scopes = typeof c.scope === 'string' ? c.scope.split(' ') : [];
    if (!scopes.includes('remilia:chat.read')) return null;
    const life = tok.expires_in > 0 ? tok.expires_in * 1000 : typeof c.exp === 'number' ? c.exp * 1000 - now() : 0;
    const refresh = typeof tok.refresh_token === 'string' && SAFE.test(tok.refresh_token) ? tok.refresh_token : null;
    return life > 0 ? { access, refresh, until: now() + life, scopes } : null;
  }

  // ---- the session: handle, name and account id, signed
  function who(req) {
    const v = cookies(req)[name];
    if (!v) return null;
    const [body, sig, more] = v.split('.');
    if (!body || !sig || more !== undefined || !same(sig, mac('s', body))) return null;
    try { const d = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); return d.e > now() ? { handle: d.h, name: d.n, sub: d.s } : null; } catch { return null; }
  }
  const sealWho = (w) => { const body = b64(JSON.stringify({ h: w.handle, n: w.name, s: w.sub, e: now() + SESSION_MS })); return `${body}.${mac('s', body)}`; };

  // ---- the steps
  function start(req, res) {
    const back = safeBack(new URL(req.url, 'http://x').searchParams.get('back'));
    for (const [k, p] of pending) if (p.until < now()) pending.delete(k);
    while (pending.size >= 1000) pending.delete(pending.keys().next().value);
    const state = b64(randomBytes(32)), verifier = b64(randomBytes(32)), browser = b64(randomBytes(32));
    // only the browser that started a sign-in may finish it
    pending.set(state, { verifier, back, browser: sha(browser), until: now() + 600_000 });
    const q = new URLSearchParams({ client_id: o.clientId, response_type: 'code', redirect_uri: redirect, scope, state, code_challenge: b64(sha(verifier)), code_challenge_method: 'S256' });
    go(res, `${base}${AUTH}?${q}`, [cookie(`${name}_login`, browser, 600, prefix)]);
  }

  async function callback(req, res) {
    const q = new URL(req.url, 'http://x').searchParams, state = q.get('state') || '', p = pending.get(state);
    pending.delete(state);
    const browser = cookies(req)[`${name}_login`];
    const fail = (why) => { res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(`Sign-in did not work: ${why}. Try again.`); };
    if (!p || !browser || !same(sha(browser), p.browser) || p.until < now()) return fail('it took too long or started in another browser');
    const code = q.get('code');
    if (!code || q.get('error')) return fail('remilia.net did not sign you in');
    const tok = await tokenCall({ grant_type: 'authorization_code', code, redirect_uri: redirect, code_verifier: p.verifier });
    const k = chatKey(tok), access = tok?.access_token;
    if (typeof access !== 'string') return fail('remilia.net did not hand out a token');
    const me = await call(ME, { method: 'GET', headers: { authorization: `Bearer ${access}` } });
    const u = me?.user ?? me?.data?.user, sub = claims(access).sub;
    const handle = typeof u?.username === 'string' ? u.username.toLowerCase() : null;
    if (!handle || typeof sub !== 'string') return fail('remilia.net did not say who you are');
    const set = [cookie(`${name}_login`, '', 0, prefix), cookie(name, sealWho({ handle, name: String(u.displayName || handle).slice(0, 60), sub }), SESSION_MS / 1000)];
    if (k && k.refresh) {
      const d = b64(randomBytes(16));
      remember(d, k);
      set.push(cookie(`${name}_chat`, seal({ s: sub, r: k.refresh, d }), CHAT_S));
    }
    o.onSignIn?.({ handle, name: u.displayName || handle, sub, user: u });
    go(res, p.back, set);
  }

  // the chat key of this browser: renewed when under a minute is left, one renewal at a time
  async function keyOf(c) {
    const k = keys.get(c.d) || { access: '', refresh: c.r, until: 0 };
    if (k.until - now() > 60_000) return { k, fresh: false };
    let run = renewing.get(c.d);
    if (!run) {
      const seen = { code: 0 };
      run = tokenCall({ grant_type: 'refresh_token', refresh_token: k.refresh }, seen)
        .then((tok) => chatKey(tok) || (seen.code === 400 || seen.code === 401 ? null : 'later'))
        .finally(() => renewing.delete(c.d));
      renewing.set(c.d, run);
    }
    const n = await run;
    if (n === 'later') return { k: k.until > now() ? k : 'later', fresh: false };
    if (!n) { end(c.d); return { k: null }; }
    if (!n.refresh) n.refresh = k.refresh;
    keys.delete(c.d); remember(c.d, n);
    return { k: n, fresh: n.refresh !== c.r };
  }

  async function token(req, res) {
    // only this site's own pages may ask: the Origin must be ours, and the header forces a preflight elsewhere
    if (req.headers.origin !== origin || req.headers['x-rchat'] !== '1') return json(res, 403, { error: 'not from this site' });
    const w = who(req), c = unseal(cookies(req)[`${name}_chat`]);
    if (!w || !c || c.s !== w.sub || ended.has(c.d)) return json(res, 401, { again: true });
    const { k, fresh } = await keyOf(c);
    if (k === 'later') return json(res, 503, { later: true }, { 'Retry-After': '30' });
    if (!k) return json(res, 401, { again: true }, { 'Set-Cookie': cookie(`${name}_chat`, '', 0) });
    // a renewal may bring a new refresh token: this browser keeps the newest
    const extra = fresh ? { 'Set-Cookie': cookie(`${name}_chat`, seal({ s: c.s, r: k.refresh, d: c.d }), CHAT_S) } : {};
    json(res, 200, { token: k.access, until: k.until, scopes: k.scopes }, extra);
  }

  function logout(req, res) {
    if (req.headers.origin !== origin) return json(res, 403, { error: 'not from this site' });
    const c = unseal(cookies(req)[`${name}_chat`]);
    if (c) end(c.d);
    go(res, '/', [cookie(name, '', 0), cookie(`${name}_chat`, '', 0)]);
  }

  // answers the four paths and says whether it did
  async function handle(req, res) {
    const path = new URL(req.url, 'http://x').pathname;
    if (path === prefix + '/login' && req.method === 'GET') { start(req, res); return true; }
    if (path === prefix + '/callback' && req.method === 'GET') { await callback(req, res); return true; }
    if (path === prefix + '/token' && req.method === 'POST') { await token(req, res); return true; }
    if (path === prefix + '/logout' && req.method === 'POST') { logout(req, res); return true; }
    return false;
  }

  return { handle, who, start, callback, token, logout, redirectUri: redirect };
}
