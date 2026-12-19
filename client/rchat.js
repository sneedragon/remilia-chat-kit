// RChat: remilia.net's global chat through its public API (/api/v1), with no page attached. It reads the newest lines
// every few seconds while it is running, pages back on request, notices lines that were edited or deleted, sends with
// the line shown at once, and remembers which reactions are yours (the API only counts them). Everything it hears it
// passes to the page through on(...). It needs a function that hands it a remilia.net access token.
//
//   const chat = RChat.create({ api: 'https://www.remilia.net/api/v1', token: async (fresh) => '...' });
//   chat.on('add', (lines, older) => ...); chat.on('change', (m) => ...); chat.on('remove', (id) => ...);
//   chat.on('status', (text) => ...); chat.on('signin', () => ...); chat.start();
(function (root) {
  const POLL_MS = 4000, SLOW_MS = 30_000, FULL_MS = 30_000, PAGE = 50, SMALL = 20, KEEP = 300, MINE_MAX = 2000;
  // the reactions remilia.net's chat takes, in the order its own page shows them
  const EMOJI = ['\u{1F639}', '\u{1F90D}', '\u{1F44D}', '\u{1F62E}', '\u{1F525}'];

  // what /roll, /flip and /shrug turn into before they are sent; null for a text that is no command
  function command(text) {
    const m = /^\/(\w+)(?:\s+(.*))?$/s.exec(text.trim());
    if (!m) return null;
    const [, c, rest = ''] = m;
    if (c === 'roll') { const max = Math.min(1e6, Math.max(2, parseInt(rest, 10) || 100)); return `rolls ${1 + Math.floor(Math.random() * max)} (1-${max})`; }
    if (c === 'flip') return `flips a coin: ${Math.random() < 0.5 ? 'heads' : 'tails'}`;
    if (c === 'shrug') return `${rest ? rest + ' ' : ''}¯\\_(ツ)_/¯`;
    return null;
  }
  // message ids compared as numbers of any length, without rounding the long ones
  const cmp = (a, b) => { a = String(a); b = String(b); return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0); };

  const COMMANDS = [['/roll', 'a number from 1 to 100, or to the one you give'], ['/flip', 'heads or tails'], ['/shrug', '¯\\_(ツ)_/¯ after your text']];

  function create(cfg) {
    const API = String(cfg.api || 'https://www.remilia.net/api/v1').replace(/\/$/, ''), keep = cfg.keep || KEEP;
    const ears = {}, lines = new Map();
    let wait = cfg.poll || POLL_MS, timer = 0, cursor = null, more = false, first = true, busy = false, done = false, running = false, fullAt = 0;
    const emit = (ev, ...a) => { for (const f of ears[ev] || []) { try { f(...a); } catch (e) { console.error(e); } } };
    const store = cfg.storage || (() => { try { return localStorage; } catch { return null; } })();

    // the reactions that are mine, by line and emoji, as this browser put them on
    let mine = new Set();
    try { mine = new Set(JSON.parse((store && store.getItem('rchat-mine')) || '[]')); } catch {}
    const saveMine = () => { try { store && store.setItem('rchat-mine', JSON.stringify([...mine].slice(-MINE_MAX))); } catch {} };
    const isMine = (id, e) => mine.has(`${id} ${e}`);

    async function call(method, path, body) {
      for (let tries = 0; tries < 2; tries++) {
        const t = await cfg.token(tries > 0);
        // no token: nobody is signed in here
        if (!t) { emit('signin'); return { ok: false, status: 401 }; }
        let r;
        try {
          r = await fetch(API + path, { method, headers: { Accept: 'application/json', Authorization: 'Bearer ' + t, ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
        } catch { return { ok: false, status: 0 }; }
        if (r.status === 401 && !tries) continue;
        const d = await r.json().catch(() => null);
        if (r.status === 401) emit('signin');
        return { ok: r.ok, status: r.status, data: d && d.data !== undefined ? d.data : d };
      }
      return { ok: false, status: 401 };
    }

    // a line as the page gets it: the reactions with mine marked
    function shape(m) {
      m.id = String(m.id);
      m.reactions = (m.reactions || []).filter((r) => r && r.emoji && r.count > 0).map((r) => ({ emoji: r.emoji, count: r.count, mine: r.is_reacted === undefined ? isMine(m.id, r.emoji) : !!r.is_reacted }));
      return m;
    }
    const same = (a, b) => a.text === b.text && (a.edited_at || null) === (b.edited_at || null) && JSON.stringify(a.reactions) === JSON.stringify(b.reactions);

    function take(got, older, full) {
      const fresh = [];
      for (const raw of got) {
        if (!raw || raw.id === undefined) continue;
        const m = shape(raw), known = lines.get(m.id);
        if (known) { if (!same(known, m)) { lines.set(m.id, m); emit('change', m); } continue; }
        lines.set(m.id, m); fresh.push(m);
      }
      // a full page of the newest lines: what is missing between its first and last line was deleted
      if (full && got.length) {
        const ids = [...new Set(got.map((m) => String(m.id)))].sort(cmp), lo = ids[0], hi = ids[ids.length - 1];
        for (const id of [...lines.keys()]) if (!id.startsWith('-') && !ids.includes(id) && cmp(id, lo) >= 0 && cmp(id, hi) <= 0) { lines.delete(id); emit('remove', id); }
      }
      fresh.sort((a, b) => cmp(a.id, b.id));
      if (fresh.length) emit('add', fresh, !!older);
      if (!older && lines.size > keep) {
        const all = [...lines.keys()].filter((id) => !id.startsWith('-')).sort(cmp);
        for (const id of all.slice(0, lines.size - keep)) { lines.delete(id); emit('drop', id); }
      }
      return fresh.length;
    }

    async function pull(older) {
      if (busy || done) return;
      busy = true;
      const full = older || first || Date.now() - fullAt > FULL_MS;
      const r = await call('GET', `/global-chat/messages?limit=${full ? PAGE : SMALL}${older ? '&before=' + encodeURIComponent(cursor) : ''}`);
      busy = false;
      if (done) return;
      if (!older) wait = r.status === 429 ? Math.min(SLOW_MS, wait * 2) : cfg.poll || POLL_MS;
      if (r.status === 429) return;
      if (!r.ok) { emit('status', r.status === 401 ? 'signin' : r.status ? `The chat did not load (${r.status}).` : 'The chat did not load, no connection.'); return; }
      emit('status', '');
      const d = r.data || {}, got = Array.isArray(d.messages) ? d.messages : [];
      if (older || first) { cursor = d.next_cursor || null; more = !!d.has_more && !!cursor; emit('more', more); }
      if (full && !older) fullAt = Date.now();
      // a small poll that shares no line with what is shown left a gap: read a full page instead
      const gap = !full && got.length >= SMALL && !got.some((m) => lines.has(String(m.id)));
      take(got, older, full && !older);
      first = false;
      if (gap) { fullAt = 0; return pull(false); }
    }

    // every few seconds, every half minute while the page is hidden
    function next() {
      clearTimeout(timer);
      if (done || !running) return;
      const hidden = typeof document !== 'undefined' && document.hidden;
      timer = setTimeout(async () => { await pull(false); next(); }, hidden ? Math.max(wait, SLOW_MS) : wait);
    }

    const api = {
      EMOJI, COMMANDS, command, call, cmp,
      on(ev, f) { (ears[ev] = ears[ev] || []).push(f); return api; },
      get: (id) => lines.get(String(id)) || null,
      all: () => [...lines.values()].sort((a, b) => (a.id.startsWith('-') ? 1 : 0) - (b.id.startsWith('-') ? 1 : 0) || cmp(a.id, b.id)),
      get more() { return more; },
      start() { if (done) return; running = true; void pull(false).then(next); return api; },
      pause() { running = false; clearTimeout(timer); },
      wake() { if (done) return; running = true; clearTimeout(timer); void pull(false).then(next); },
      stop() { done = true; running = false; clearTimeout(timer); },
      // one page of older lines; resolves with how many came
      async older() { if (!more || done) return 0; const n = lines.size; await pull(true); return lines.size - n; },
      // pages back until the line is there or tries run out
      async find(id, tries = 10) { while (!lines.has(String(id)) && more && tries-- > 0) await pull(true); return lines.get(String(id)) || null; },
      // sends a line: it shows at once as sending and turns into the real one; a command is spelled out first
      async send(text, replyTo, me) {
        const body = command(text) ?? text;
        const tmp = shape({ id: '-' + Date.now(), text: body, created_at: Date.now(), author: me || {}, reply_to_id: replyTo || null, sending: true });
        lines.set(tmp.id, tmp); emit('add', [tmp], false);
        const r = await call('POST', '/global-chat/messages', { text: body, ...(replyTo ? { reply_to_id: String(replyTo) } : {}) });
        lines.delete(tmp.id); emit('remove', tmp.id);
        if (!r.ok) return r;
        const real = r.data && (r.data.message || (r.data.id !== undefined ? r.data : null));
        if (real && real.id !== undefined && !lines.has(String(real.id))) take([{ ...real, author: real.author || me }], false, false);
        void pull(false);
        return r;
      },
      // puts my reaction on a line or takes it off; resolves with what remilia.net answered
      async react(id, emoji, on) {
        const r = await call('POST', `/global-chat/messages/${encodeURIComponent(id)}/reactions`, { emoji, is_reacted: on });
        if (!r.ok) return r;
        const k = `${id} ${emoji}`;
        mine.delete(k); if (on) mine.add(k); saveMine();
        const m = lines.get(String(id)), n = Number(r.data && r.data.count);
        if (m) {
          const list = m.reactions.filter((x) => x.emoji !== emoji);
          const count = Number.isFinite(n) ? n : Math.max(0, ((m.reactions.find((x) => x.emoji === emoji) || {}).count || 0) + (on ? 1 : -1));
          if (count > 0) list.push({ emoji, count, mine: on });
          list.sort((a, b) => EMOJI.indexOf(a.emoji) - EMOJI.indexOf(b.emoji));
          m.reactions = list; emit('change', m);
        }
        return r;
      },
      // someone's remilia.net profile, with viewerContext for the friend keys
      user: (handle) => call('GET', '/users/' + encodeURIComponent(handle)),
    };
    return api;
  }

  const RChat = { create, command, cmp };
  if (typeof module === 'object' && module.exports) module.exports = RChat; else root.RChat = RChat;
})(typeof window !== 'undefined' ? window : globalThis);
