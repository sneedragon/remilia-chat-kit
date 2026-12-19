# remilia-chat-kit

Sign-in with remilia.net and its global chat for your own site or game, with no dependencies. It is the code behind the chat on [777.network](https://sevensevenseven.net/chat), taken out so the next project does not start from scratch.

- `server/remilia-auth.mjs` signs people in with remilia.net (OAuth with PKCE) and hands your pages a chat token. The refresh token stays on your server.
- `client/rchat.js` reads and writes the chat through remilia.net's public API: polling, older pages, edits and deletes, sending, reactions.
- `client/rchat-widget.js` and `client/rchat-widget.css` are a small chat box on top of it that you can restyle or replace.
- `server/hub777.mjs` is a client for the [777.network API](https://sevensevenseven.net/dev/docs), so your game's players show up there and in other games.
- `examples/minimal-server.mjs` puts it all on one page.

Node 18 or newer on the server, any current browser on the page.

## Try it

You need a client at remilia.net with `<your origin>/auth/callback` registered as a redirect address.

```sh
CLIENT_ID=your-client ORIGIN=http://localhost:8080 SESSION_SECRET=$(openssl rand -hex 32) node examples/minimal-server.mjs
```

Open http://localhost:8080, sign in, and the chat loads. `npm test` runs the tests against a stand-in for remilia.net.

## On your own server

```js
import { remiliaAuth } from './server/remilia-auth.mjs';

const auth = remiliaAuth({
  clientId: 'your-client',             // the client remilia.net gave you
  origin: 'https://example.com',       // where your site runs
  secret: process.env.SESSION_SECRET,  // 32 characters or more; changing it signs everyone out
  userAgent: 'example.com',            // sent with every call to remilia.net
});

// in your request handler, before your own routes
if (await auth.handle(req, res)) return;
const me = auth.who(req);   // { handle, name, sub } or null
```

That answers four paths: `GET /auth/login?back=/path`, `GET /auth/callback`, `POST /auth/token` and `POST /auth/logout`. Pass `paths: '/something'` to move them, `scope` to ask for more than the chat (the module exports `CHAT_SCOPE` and `SOCIAL_SCOPES`), and `onSignIn` to hear who signed in.

## On the page

```html
<link rel="stylesheet" href="/rchat-widget.css">
<div id="chat" style="height: 70vh"></div>
<script src="/rchat.js"></script>
<script src="/rchat-widget.js"></script>
<script>RChatWidget.mount(document.getElementById('chat'), { token: '/auth/token', login: '/auth/login' });</script>
```

For your own look, use `RChat` directly. It tells you what happens and you draw it:

```js
const chat = RChat.create({ token: RChatWidget.fromUrl('/auth/token') });
chat.on('add', (lines, older) => { /* new lines, or older ones when older is true */ });
chat.on('change', (line) => { /* edited, or its reactions changed */ });
chat.on('remove', (id) => { /* deleted */ });
chat.on('status', (text) => { /* '' when fine, 'signin' when nobody is signed in, else a short message */ });
chat.start();

await chat.send('hello', replyToId);
await chat.react(id, '🔥', true);
await chat.older();
```

`token` can be any `async (fresh) => token` function, for example in a game that already holds a remilia.net token. `fresh` is true when the API just turned the last one away.

## What tends to go wrong

- **The redirect address.** remilia.net compares it exactly: scheme, host, port and path, with no trailing slash.
- **The user agent.** remilia.net turns some default user agents away. Every server-side call here sends the one you give.
- **Refresh tokens.** A renewal can hand out a new refresh token and stop taking the old one. Two renewals at once with the same token then sign the person out. The auth module renews once per browser at a time and keeps the newest token in the cookie and in memory.
- **Where the token is used.** The token endpoint is called from your server. The chat API itself answers browsers from any origin, so the page talks to it straight with the access token.
- **Scopes.** Reading and writing the chat needs `remilia:chat.read` and `remilia:chat.write`. Profiles and friends need `remilia:social.read` and `remilia:social.write`, pokes need `remilia:pokes.write`.
- **Message ids.** They are longer than a JavaScript number holds exactly. Keep them as strings and compare them with `RChat.cmp`.
- **Too many requests.** On 429 the client waits twice as long between reads, up to 30 seconds, and reads every 30 seconds while the page is hidden.
- **Reactions.** The API gives counts per emoji and not who reacted. `rchat.js` remembers your own in the browser. The 777.network API below can tell you who reacted through it.
- **Signing out.** The session cookie is signed, not stored, so a copied cookie works until it runs out (30 days unless you pass `sessionDays`). Signing out ends the chat token on the server at once. Changing the secret signs everyone out.
- **Many sign-ins at once.** The module keeps at most 1000 sign-ins in progress. Put a rate limit per address on `/auth/login` in front of it.
- **Changes ahead.** remilia.net said its next big version may change sign-in and the API. Watch its announcements.

## The chat API calls it uses

All under `https://www.remilia.net/api/v1`, with `Authorization: Bearer <access token>`:

| Call | What |
| --- | --- |
| `GET /global-chat/messages?limit=50&before=<cursor>` | The newest lines, or older ones with the cursor from the last page |
| `POST /global-chat/messages` `{"text", "reply_to_id"}` | Sends a line |
| `POST /global-chat/messages/<id>/reactions` `{"emoji", "is_reacted"}` | Puts your reaction on or takes it off |
| `GET /users/<handle>` | Someone's profile |
| `GET /me` | Who is signed in |

## 777.network

[777.network](https://sevensevenseven.net) lists games and sites for remilia.net and tells them who is where. With a key from its [Applications page](https://sevensevenseven.net/dev/apps) your server can report its players, post patch notes, send stats and achievements, and pass on reactions and what players type, so other chats can show them live. A new entry gets a test key right away: the hub answers and lists your calls until the entry is checked.

```js
import { Hub777, draftSender } from './server/hub777.mjs';

const hub = new Hub777({ key: process.env.HUB_KEY });
setInterval(() => hub.presence(playersOnlineNow()), 60_000);   // remilia.net handles of everyone in your game
await hub.update('1.2.0', 'Winter map', 'Snow, and a new boss.');
await hub.stats({ alice: { Level: 12 } });

const typing = draftSender(hub, 'alice');   // when your chat box changes: typing.typed(text), and typing.sent() when it went out
```

No call ever throws. Each resolves with `{ ok, status, data }`, so a hub that is down never stops your game. The full API is in [docs/API-777.md](docs/API-777.md) and on [the hub's docs page](https://sevensevenseven.net/dev/docs).

## Licence

MIT, see [LICENSE](LICENSE).
