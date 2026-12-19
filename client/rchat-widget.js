// A small remilia.net chat box for any page, built on rchat.js: the newest lines, older ones on request, the five
// reactions, replies and a box to write in. It draws plain DOM with class names from rchat-widget.css, so a site can
// restyle it. Load rchat.js first.
//
//   <div id="chat"></div>
//   <script src="rchat.js"></script><script src="rchat-widget.js"></script>
//   <script>RChatWidget.mount(document.getElementById('chat'), { token: '/auth/token', login: '/auth/login' });</script>
//
// token is a URL your server answers with {"token", "until"} (server/remilia-auth.mjs does), or a function
// async (fresh) => token. login is where the "Sign in" link goes.
(function (root) {
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
  const URLS = /\bhttps?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]]/g;
  const time = (t) => { const d = new Date(t); return Number.isNaN(+d) ? '' : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); };

  // a token getter from a URL on your own server: asks again when it runs out or when the API turned it away
  function fromUrl(url) {
    let t = null, until = 0, asking = null;
    return async (fresh) => {
      if (!fresh && t && until - Date.now() > 30_000) return t;
      asking = asking || fetch(url, { method: 'POST', headers: { 'X-RChat': '1' }, credentials: 'same-origin' })
        .then((r) => (r.ok ? r.json() : null)).catch(() => null)
        .then((d) => { asking = null; t = d && d.token ? d.token : null; until = d && d.until ? d.until : 0; return t; });
      return asking;
    };
  }

  // text with its links made clickable, never as HTML
  function textOf(s) {
    const f = document.createDocumentFragment();
    let at = 0;
    for (const m of String(s || '').matchAll(URLS)) {
      if (m.index > at) f.append(s.slice(at, m.index));
      const a = el('a', null, m[0]); a.href = m[0]; a.rel = 'noopener nofollow ugc'; a.target = '_blank';
      f.append(a); at = m.index + m[0].length;
    }
    if (at < String(s || '').length) f.append(String(s).slice(at));
    return f;
  }

  function mount(box, o = {}) {
    const site = String(o.site || 'https://www.remilia.net').replace(/\/$/, '');
    const token = typeof o.token === 'function' ? o.token : fromUrl(o.token || '/auth/token');
    const chat = root.RChat.create({ api: o.api || site + '/api/v1', token, poll: o.poll });
    box.classList.add('rcw');
    const older = el('button', 'rcw-older', 'Older messages'); older.type = 'button'; older.hidden = true;
    const list = el('ol', 'rcw-list'), status = el('p', 'rcw-status');
    const form = el('form', 'rcw-say'), input = el('input'), send = el('button', null, 'Send'), reply = el('p', 'rcw-reply');
    input.maxLength = 1000; input.placeholder = 'Say something'; input.setAttribute('aria-label', 'Message'); send.type = 'submit'; reply.hidden = true;
    form.append(reply, input, send);
    list.setAttribute('aria-live', 'polite');
    box.append(older, list, status, form);
    let replyTo = null, stuck = true;
    list.addEventListener('scroll', () => { stuck = list.scrollHeight - list.scrollTop - list.clientHeight < 40; });
    const end = () => { if (stuck) list.scrollTop = list.scrollHeight; };

    function line(m) {
      const a = m.author || {}, li = el('li', 'rcw-line' + (m.sending ? ' sending' : ''));
      li.dataset.id = m.id;
      const head = el('p', 'rcw-head'), who = el('a', 'rcw-name', a.display_name || a.handle || '?');
      if (a.handle) { who.href = `${site}/~${encodeURIComponent(a.handle)}`; who.target = '_blank'; who.rel = 'noopener'; }
      head.append(who, el('time', 'rcw-time', time(m.created_at)));
      if (m.edited_at) head.append(el('span', 'rcw-edited', 'edited'));
      li.append(head);
      if (m.reply_to_id) {
        const r = chat.get(m.reply_to_id), q = el('p', 'rcw-quote');
        q.textContent = r ? `${(r.author && (r.author.display_name || r.author.handle)) || '?'}: ${String(r.text || '').slice(0, 80)}` : 'a reply';
        li.append(q);
      }
      const p = el('p', 'rcw-text'); p.append(textOf(m.text)); li.append(p);
      const keys = el('p', 'rcw-reacts');
      for (const e of chat.EMOJI) {
        const r = (m.reactions || []).find((x) => x.emoji === e);
        const b = el('button', 'rcw-react' + (r && r.mine ? ' mine' : '') + (r ? '' : ' none'), r ? `${e} ${r.count}` : e);
        b.type = 'button'; b.dataset.emoji = e; b.setAttribute('aria-pressed', String(!!(r && r.mine)));
        keys.append(b);
      }
      const re = el('button', 'rcw-replykey', 'Reply'); re.type = 'button'; keys.append(re);
      if (!m.sending) li.append(keys);
      return li;
    }
    const find = (id) => list.querySelector(`li[data-id="${CSS.escape(String(id))}"]`);

    chat.on('add', (lines, isOlder) => {
      if (isOlder) { const h = list.scrollHeight; const f = document.createDocumentFragment(); for (const m of lines) f.append(line(m)); list.prepend(f); list.scrollTop += list.scrollHeight - h; return; }
      for (const m of lines) {
        // in id order: a line can come in before one that is already shown
        const after = [...list.children].reverse().find((n) => !n.dataset.id.startsWith('-') && chat.cmp(n.dataset.id, m.id) < 0);
        const n = line(m);
        if (m.id.startsWith('-') || !after) { if (m.id.startsWith('-') || !list.firstChild) list.append(n); else list.prepend(n); } else after.after(n);
      }
      end();
    });
    chat.on('change', (m) => { const n = find(m.id); if (n) n.replaceWith(line(m)); });
    chat.on('remove', (id) => find(id)?.remove());
    chat.on('drop', (id) => find(id)?.remove());
    chat.on('more', (more) => { older.hidden = !more; });
    chat.on('status', (s) => {
      status.textContent = '';
      if (s !== 'signin') { status.textContent = s; return; }
      const a = el('a', null, 'Sign in with remilia.net'); a.href = (o.login || '/auth/login') + '?back=' + encodeURIComponent(location.pathname);
      status.append(a, ' to read and write in the chat.');
    });
    chat.on('signin', () => chat.pause());

    older.addEventListener('click', async () => { older.disabled = true; await chat.older(); older.disabled = false; });
    list.addEventListener('click', async (ev) => {
      const b = ev.target.closest('button'), li = b && b.closest('li');
      if (!b || !li) return;
      if (b.classList.contains('rcw-replykey')) {
        replyTo = li.dataset.id; const m = chat.get(replyTo);
        reply.textContent = `Replying to ${(m && m.author && (m.author.display_name || m.author.handle)) || '?'} `;
        const x = el('button', null, 'Cancel'); x.type = 'button'; x.onclick = () => { replyTo = null; reply.hidden = true; }; reply.append(x);
        reply.hidden = false; input.focus(); return;
      }
      if (b.dataset.emoji) { b.disabled = true; await chat.react(li.dataset.id, b.dataset.emoji, b.getAttribute('aria-pressed') !== 'true'); b.disabled = false; }
    });
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const text = input.value.trim();
      if (!text) return;
      input.value = ''; stuck = true;
      const r = await chat.send(text, replyTo, o.me);
      if (!r.ok) { input.value = text; status.textContent = r.status === 429 ? 'Too fast, wait a moment.' : 'That did not go out. Try again.'; return; }
      replyTo = null; reply.hidden = true;
    });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) chat.wake(); });
    chat.start();
    return chat;
  }

  const RChatWidget = { mount, fromUrl };
  if (typeof module === 'object' && module.exports) module.exports = RChatWidget; else root.RChatWidget = RChatWidget;
})(typeof window !== 'undefined' ? window : globalThis);
