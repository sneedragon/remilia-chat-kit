// A small client for the 777.network API (https://sevensevenseven.net/dev/docs), for Node 18 or newer, no
// dependencies. The calls marked "key" need your game key and belong on your server, never in a browser. Every call
// has a timeout and never throws: it resolves with { ok, status, data }, so a hub that is down never stops your game.
//
//   import { Hub777 } from './hub777.mjs';
//   const hub = new Hub777({ key: process.env.HUB_KEY });
//   setInterval(() => hub.presence(playersOnlineNow()), 60_000);

export const HUB = 'https://sevensevenseven.net';

export class Hub777 {
  constructor({ key = '', base = HUB, timeout = 10_000, fetch: f = globalThis.fetch, log = console.warn } = {}) {
    this.key = key; this.base = base.replace(/\/$/, ''); this.timeout = timeout; this.fetch = f; this.log = log;
    this.failing = false;
  }

  async call(method, path, body, needsKey = false) {
    if (needsKey && !this.key) return { ok: false, status: 0, data: null };
    let r;
    try {
      r = await this.fetch(this.base + path, {
        method,
        headers: { Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(needsKey ? { Authorization: `Bearer ${this.key}` } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.timeout),
      });
    } catch (e) {
      // say it once, not every minute
      if (!this.failing) { this.failing = true; this.log?.(`777.network not reached: ${e?.name || 'error'}`); }
      return { ok: false, status: 0, data: null };
    }
    this.failing = false;
    const data = await r.json().catch(() => null);
    if (r.status === 401 && needsKey) this.log?.('777.network: the game key is wrong or switched off');
    return { ok: r.ok, status: r.status, data };
  }

  // ---- with your key, from your server

  // the full list of remilia.net handles in your game right now, plus optional rich presence ({ join, doing, party } or legacy join map)
  presence(handles, opts, doing, party) {
    const body = { here: clean(handles) };
    if (opts && typeof opts === 'object') {
      if (doing || party) {
        body.join = opts;
        if (doing && typeof doing === 'object') body.doing = doing;
        if (party && typeof party === 'object') body.party = party;
      } else if (
        (opts.join && typeof opts.join === 'object') ||
        (opts.doing && typeof opts.doing === 'object') ||
        (opts.party && typeof opts.party === 'object')
      ) {
        if (opts.join && typeof opts.join === 'object') body.join = opts.join;
        if (opts.doing && typeof opts.doing === 'object') body.doing = opts.doing;
        if (opts.party && typeof opts.party === 'object') body.party = opts.party;
      } else {
        body.join = opts;
      }
    } else {
      if (doing && typeof doing === 'object') body.doing = doing;
      if (party && typeof party === 'object') body.party = party;
    }
    return this.call('POST', '/api/presence', body, true);
  }
  // hide or show one of your players everywhere
  hide(handle, hidden = true) { return this.call('POST', '/api/hide', { handle: lower(handle), hidden }, true); }
  hidden(handle) { return this.call('GET', '/api/hidden?handle=' + encodeURIComponent(lower(handle)), null, true); }
  // patch notes: shown on your page and in the front page news for a week
  update(version, title, notes) { return this.call('POST', '/api/updates', { version, title, notes }, true); }
  // numbers and words per player, e.g. { alice: { Level: 12 } }; an empty set {} takes a player's off
  stats(players) { return this.call('POST', '/api/stats', { players }, true); }
  // [{ handle, id, name, text }]: achievements players earned
  achievements(earned) { return this.call('POST', '/api/achievements', { earned }, true); }
  // a player put a reaction on a remilia.net chat line or took it off (after remilia.net took it)
  reaction(handle, id, emoji, on = true) { return this.call('POST', '/api/reactions', { handle: lower(handle), id: String(id), emoji, on }, true); }
  // what a player is typing into the chat right now; '' when cleared, sent = true right after the line went out
  draft(handle, text, sent = false) { return this.call('POST', '/api/drafts', { handle: lower(handle), text: String(text).slice(0, 500), ...(sent ? { sent: true } : {}) }, true); }

  // ---- open, no key

  where(handles) { return this.call('POST', '/api/where', { handles: clean(handles).slice(0, 200) }); }
  here() { return this.call('GET', '/api/here'); }
  player(handle) { return this.call('GET', '/api/player/' + encodeURIComponent(lower(handle))); }
  game(id) { return this.call('GET', '/api/game/' + encodeURIComponent(id)); }
  projects() { return this.call('GET', '/api/projects'); }
}

// remilia.net handles as the hub takes them: lower case, no ~ or @, no duplicates
const lower = (h) => String(h ?? '').trim().replace(/^[~@]/, '').toLowerCase();
const clean = (hs) => [...new Set((hs ?? []).map(lower).filter((h) => /^[a-z0-9_.-]{1,40}$/.test(h)))];

// sends what someone types at most every quarter second, the last state always, and nothing for /commands
export function draftSender(hub, handle, every = 250) {
  let last = '', timer = null, at = 0, want = '';
  const go = () => { timer = null; at = Date.now(); if (want !== last) { last = want; void hub.draft(handle, want); } };
  return {
    typed(text) {
      want = String(text).startsWith('/') ? '' : String(text).slice(0, 500);
      if (timer) return;
      const wait = every - (Date.now() - at);
      if (wait <= 0) go(); else timer = setTimeout(go, wait);
    },
    sent() { if (timer) clearTimeout(timer); timer = null; last = ''; want = ''; void hub.draft(handle, '', true); },
  };
}
