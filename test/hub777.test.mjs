import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Hub777, draftSender } from '../server/hub777.mjs';

const fake = (answer = () => ({ status: 200, body: { ok: true } })) => {
  const calls = [];
  const fetch = async (url, init) => { calls.push({ url, ...init, body: init.body ? JSON.parse(init.body) : undefined }); const a = answer(url); if (a instanceof Error) throw a; return new Response(JSON.stringify(a.body), { status: a.status }); };
  return { calls, fetch };
};

describe('Hub777', () => {
  it('sends presence with the key, handles cleaned', async () => {
    const f = fake(), hub = new Hub777({ key: 'k', fetch: f.fetch });
    const r = await hub.presence(['~Alice', 'alice', 'bob', 'not a handle', '@Carol']);
    assert.equal(r.ok, true);
    assert.equal(f.calls[0].url, 'https://sevensevenseven.net/api/presence');
    assert.equal(f.calls[0].headers.Authorization, 'Bearer k');
    assert.deepEqual(f.calls[0].body, { here: ['alice', 'bob', 'carol'] });
  });

  it('sends optional join, doing, and party rich-presence maps', async () => {
    const f = fake(), hub = new Hub777({ key: 'k', fetch: f.fetch });
    await hub.presence(['alice'], { join: { alice: '?room=1' }, doing: { alice: 'Wave 7' }, party: { alice: [2, 4] } });
    assert.deepEqual(f.calls[0].body, { here: ['alice'], join: { alice: '?room=1' }, doing: { alice: 'Wave 7' }, party: { alice: [2, 4] } });
    await hub.presence(['bob'], { bob: '?ref=bob' });
    assert.deepEqual(f.calls[1].body, { here: ['bob'], join: { bob: '?ref=bob' } });
  });

  it('never throws, says a failure once, and skips key calls without a key', async () => {
    const said = [], f = fake(() => new Error('down')), hub = new Hub777({ key: 'k', fetch: f.fetch, log: (m) => said.push(m) });
    assert.deepEqual(await hub.presence([]), { ok: false, status: 0, data: null });
    await hub.presence([]);
    assert.equal(said.length, 1);
    const none = new Hub777({ fetch: f.fetch, log: () => {} });
    assert.equal((await none.stats({})).ok, false);
    assert.equal(f.calls.length, 2);
    assert.equal((await none.here()).status, 0, 'open calls go out without a key');
  });

  it('sends what is typed at most every quarter second, never a command, and the last state always', async () => {
    const f = fake(), hub = new Hub777({ key: 'k', fetch: f.fetch }), d = draftSender(hub, 'Alice', 50);
    d.typed('h'); d.typed('he'); d.typed('hel');
    await new Promise((r) => setTimeout(r, 120));
    d.typed('/roll');
    await new Promise((r) => setTimeout(r, 120));
    d.sent();
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(f.calls.map((c) => c.body), [{ handle: 'alice', text: 'h' }, { handle: 'alice', text: 'hel' }, { handle: 'alice', text: '' }, { handle: 'alice', text: '', sent: true }]);
  });
});
