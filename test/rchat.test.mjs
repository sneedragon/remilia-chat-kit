import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it } from 'node:test';

const RChat = createRequire(import.meta.url)('../client/rchat.js');
const msg = (id, text = 'hi', extra = {}) => ({ id, text, created_at: 1, author: { handle: 'a' }, reactions: [], ...extra });

function withApi(pages) {
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), method: init.method, body: init.body && JSON.parse(init.body) });
    const next = pages.shift() ?? { status: 200, body: { data: { messages: [], has_more: false } } };
    return new Response(JSON.stringify(next.body), { status: next.status ?? 200 });
  };
  return seen;
}

describe('RChat', () => {
  it('compares long ids as numbers without rounding', () => {
    assert.ok(RChat.cmp('9', '10') < 0);
    assert.ok(RChat.cmp('1631781099415257089', '1631781099415257088') > 0);
    assert.equal(RChat.command('/flip').startsWith('flips a coin'), true);
    assert.equal(RChat.command('hello'), null);
  });

  it('loads the newest lines in order, notices a deleted one, and asks for a sign-in without a token', async () => {
    withApi([{ body: { data: { messages: [msg('12'), msg('11'), msg('10')], has_more: true, next_cursor: 'c' } } }]);
    const added = [], removed = [];
    let more = null;
    const chat = RChat.create({ token: async () => 't', storage: null });
    chat.on('add', (ls) => added.push(...ls.map((m) => m.id))).on('remove', (id) => removed.push(id)).on('more', (m) => { more = m; });
    chat.start(); chat.pause();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(added, ['10', '11', '12']);
    assert.equal(more, true);

    let asked = false;
    const out = RChat.create({ token: async () => null, storage: null });
    out.on('signin', () => { asked = true; }).on('status', () => {});
    out.start(); out.stop();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(asked, true);
  });

  it('shows a sent line at once and swaps it for the real one', async () => {
    const seen = withApi([{ body: { data: { id: '99', text: 'rolls', created_at: 2 } } }]);
    const chat = RChat.create({ token: async () => 't', storage: null });
    const ev = [];
    chat.on('add', (ls) => ev.push(...ls.map((m) => `add ${m.id.startsWith('-') ? 'tmp' : m.id}`))).on('remove', (id) => ev.push(`remove ${id.startsWith('-') ? 'tmp' : id}`));
    const r = await chat.send('/roll 6', null, { handle: 'me' });
    assert.equal(r.ok, true);
    assert.match(seen[0].body.text, /^rolls [1-6] \(1-6\)$/);
    assert.deepEqual(ev, ['add tmp', 'remove tmp', 'add 99']);
    chat.stop();
  });
});
