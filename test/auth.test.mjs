import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { describe, it } from 'node:test';
import { remiliaAuth, safeBack } from '../server/remilia-auth.mjs';

const b64 = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
const jwt = (claims) => `h.${b64(claims)}.s`;

// a stand-in for remilia.net: hands out codes, rotates refresh tokens and takes each one only once
function fakeRemilia(t) {
  const seen = { codes: 0, refreshes: 0, used: new Set() };
  let n = 0;
  const token = (sub) => ({ access_token: jwt({ sub, scope: 'openid remilia:chat.read remilia:chat.write', exp: Math.floor(t.now / 1000) + 300 }) + 'x'.repeat(++n % 3), expires_in: 300, refresh_token: `refresh-${++n}-abcdefgh` });
  const fetch = async (url, init) => {
    const u = new URL(url), json = (code, v) => new Response(JSON.stringify(v), { status: code, headers: { 'content-type': 'application/json' } });
    assert.ok(init.headers['user-agent'], 'every call names itself');
    if (u.pathname.endsWith('/token')) {
      const f = new URLSearchParams(init.body);
      assert.equal(f.get('client_id'), 'test-client');
      if (f.get('grant_type') === 'authorization_code') { seen.codes++; assert.equal(f.get('code'), 'good-code'); assert.ok(f.get('code_verifier')); return json(200, token('sub-1')); }
      seen.refreshes++;
      const r = f.get('refresh_token');
      if (seen.used.has(r)) return json(400, { error: 'invalid_grant' });
      seen.used.add(r);
      return json(200, token('sub-1'));
    }
    if (u.pathname === '/api/v1/me') return json(200, { user: { username: 'Mona', displayName: 'Mona M' } });
    return json(404, {});
  };
  return { fetch, seen };
}

async function site() {
  const t = { now: Date.now() };
  const rn = fakeRemilia(t);
  const srv = createServer(async (req, res) => { if (await auth.handle(req, res)) return; res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(auth.who(req))); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${srv.address().port}`;
  const auth = remiliaAuth({ clientId: 'test-client', origin, secret: 'a'.repeat(40), userAgent: 'test', fetch: rn.fetch, now: () => t.now });
  return { t, rn, origin, auth, close: () => new Promise((r) => srv.close(r)) };
}
const jar = (res, into = {}) => { for (const c of res.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); into[kv.slice(0, i)] = kv.slice(i + 1); } return into; };
const cookie = (j) => Object.entries(j).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join('; ');

describe('remilia-auth', () => {
  it('needs a client id, an origin, a long secret and a user agent', () => {
    assert.throws(() => remiliaAuth({ origin: 'https://x', secret: 'a'.repeat(40), userAgent: 'x' }), /clientId/);
    assert.throws(() => remiliaAuth({ clientId: 'c', origin: 'https://x', secret: 'short', userAgent: 'x' }), /secret/);
    assert.throws(() => remiliaAuth({ clientId: 'c', origin: 'https://x', secret: 'a'.repeat(40) }), /userAgent/);
  });

  it('signs in, hands the page a token, renews it with the newest refresh token, and signs out', async () => {
    const S = await site();
    try {
      let r = await fetch(`${S.origin}/auth/login?back=/chat`, { redirect: 'manual' });
      assert.equal(r.status, 303);
      const to = new URL(r.headers.get('location'));
      assert.equal(to.searchParams.get('client_id'), 'test-client');
      assert.equal(to.searchParams.get('code_challenge_method'), 'S256');
      assert.equal(to.searchParams.get('redirect_uri'), `${S.origin}/auth/callback`);
      const j = jar(r), state = to.searchParams.get('state');

      // another browser cannot finish this sign-in
      r = await fetch(`${S.origin}/auth/callback?state=${state}&code=good-code`, { redirect: 'manual' });
      assert.equal(r.status, 400);
      r = await fetch(`${S.origin}/auth/login?back=/chat`, { redirect: 'manual', headers: { cookie: cookie(j) } });
      Object.assign(j, jar(r));
      const state2 = new URL(r.headers.get('location')).searchParams.get('state');
      r = await fetch(`${S.origin}/auth/callback?state=${state2}&code=good-code`, { redirect: 'manual', headers: { cookie: cookie(j) } });
      assert.equal(r.status, 303);
      assert.equal(r.headers.get('location'), '/chat');
      jar(r, j);
      assert.ok(j.rn && j.rn_chat);
      assert.ok(!decodeURIComponent(j.rn_chat).includes('refresh-'), 'the refresh token is sealed');
      assert.deepEqual(await (await fetch(S.origin, { headers: { cookie: cookie(j) } })).json(), { handle: 'mona', name: 'Mona M', sub: 'sub-1' });

      const ask = (h = {}) => fetch(`${S.origin}/auth/token`, { method: 'POST', headers: { cookie: cookie(j), origin: S.origin, 'x-rchat': '1', ...h } });
      assert.equal((await fetch(`${S.origin}/auth/token`, { method: 'POST', headers: { cookie: cookie(j), origin: 'https://evil.example', 'x-rchat': '1' } })).status, 403);
      r = await ask();
      assert.equal(r.status, 200);
      const first = await r.json();
      assert.ok(first.token && first.until > S.t.now);
      assert.equal(S.rn.seen.refreshes, 0, 'the sign-in token is used first');

      // near the end: one renewal for many asks at once, and the cookie gets the new refresh token
      S.t.now += 290_000;
      const all = await Promise.all([ask(), ask(), ask()]);
      assert.deepEqual(all.map((x) => x.status), [200, 200, 200]);
      assert.equal(S.rn.seen.refreshes, 1);
      jar(all[0], j);
      S.t.now += 290_000;
      r = await ask();
      assert.equal(r.status, 200, 'the newest refresh token works');
      assert.equal(S.rn.seen.refreshes, 2);

      r = await fetch(`${S.origin}/auth/logout`, { method: 'POST', redirect: 'manual', headers: { cookie: cookie(j), origin: S.origin } });
      assert.equal(r.status, 303);
      const stale = cookie(j);
      jar(r, j);
      assert.equal(cookie(j), '');
      assert.equal((await fetch(`${S.origin}/auth/token`, { method: 'POST', headers: { cookie: stale, origin: S.origin, 'x-rchat': '1' } })).status, 401, 'an old cookie no longer works');
    } finally { await S.close(); }
  });

  it('only goes back to a path on the same site', () => {
    for (const bad of ['https://evil.example/', '//evil.example', '/\\evil.example', 'javascript:alert(1)', '', null]) assert.equal(safeBack(bad), '/');
    assert.equal(safeBack('/chat?x=1#y'), '/chat?x=1#y');
  });
});
