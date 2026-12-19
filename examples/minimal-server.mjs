// The smallest site with remilia.net sign-in and its chat: one page, the widget, and the four sign-in paths.
//
//   CLIENT_ID=your-client ORIGIN=http://localhost:8080 SESSION_SECRET=$(openssl rand -hex 32) node examples/minimal-server.mjs
//
// Register ORIGIN + '/auth/callback' as a redirect address of your client at remilia.net first.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { remiliaAuth } from '../server/remilia-auth.mjs';

const ORIGIN = process.env.ORIGIN || 'http://localhost:8080', PORT = Number(process.env.PORT || 8080);
const auth = remiliaAuth({ clientId: process.env.CLIENT_ID, origin: ORIGIN, secret: process.env.SESSION_SECRET, userAgent: new URL(ORIGIN).host + ' chat' });
const files = { '/rchat.js': '../client/rchat.js', '/rchat-widget.js': '../client/rchat-widget.js', '/rchat-widget.css': '../client/rchat-widget.css' };
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const page = (me) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Chat</title><link rel="stylesheet" href="/rchat-widget.css">
<style>body { max-width: 720px; margin: 24px auto; padding: 0 16px; font: 15px system-ui, sans-serif; } #chat { height: 70vh; }</style></head><body>
<p>${me ? `Signed in as ${esc(me.name)}. <form method="post" action="/auth/logout" style="display:inline"><button>Sign out</button></form>` : '<a href="/auth/login?back=/">Sign in with remilia.net</a>'}</p>
<div id="chat"></div>
<script src="/rchat.js"></script><script src="/rchat-widget.js"></script>
<script>RChatWidget.mount(document.getElementById('chat'), { token: '/auth/token', login: '/auth/login' });</script>
</body></html>`;

createServer(async (req, res) => {
  try {
    if (await auth.handle(req, res)) return;
    const path = new URL(req.url, 'http://x').pathname;
    if (files[path]) {
      const body = await readFile(fileURLToPath(new URL(files[path], import.meta.url)));
      res.writeHead(200, { 'Content-Type': path.endsWith('.css') ? 'text/css' : 'text/javascript' });
      return res.end(body);
    }
    if (path !== '/') { res.writeHead(404); return res.end('Not here.'); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(page(auth.who(req)));
  } catch (e) {
    console.error(e);
    if (!res.headersSent) res.writeHead(500);
    res.end('Something went wrong.');
  }
}).listen(PORT, () => console.log(`${ORIGIN} (listening on ${PORT})`));
