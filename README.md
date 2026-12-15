# StreetCars Manchester — Pickup Guidance

A mobile-first web app that takes an arriving passenger from booking ID to
driver, with step-by-step landmarks through Manchester Airport and a live
chat that operators answer from Telegram or with Autocab's own Reply button.

## Files

| File | What it is |
|---|---|
| `public/index.html` | Page structure — the views, chat dialog and footer |
| `public/styles.css` | All styling (cream / ink / terracotta palette) |
| `public/app.js` | Front-end logic, state, route data (photos, times), chat polling |
| `public/i18n.js` | Every user-facing string, in 5 languages (EN, ES, AR, 简, 繁) |
| `public/photos/` | Landmark photos for each terminal's steps |
| `worker.js` | **Backend** — Cloudflare Worker: Autocab, Telegram, D1 |
| `autocab-listener.mjs` | Small Node program that passes Autocab replies to the Worker |
| `schemas.sql` | D1 tables: chat (`threads`, `messages`), the Autocab pool (`chat_bots`, `chat_refs`, `chat_audience`), `rate_limits`, `settings` |
| `migration-2026-12-15.sql` | Columns an existing database needs before this version |
| `tests/` | `node --test` suites, no framework |

## Architecture

```
   Customer's phone
        |
        v
   Cloudflare Worker (worker.js)  <-- serves public/ via [assets]
        |                             holds AUTOCAB_KEY and the Telegram secrets
        +--> Autocab API              booking status, tracking link, driver, vehicle
        +--> Telegram supergroup      one Topic per passenger; operators just reply
        +--> D1 "chat-db"             topic mapping, chat history, marshal location
        +--> Autocab operator messages   each chat message, sent from a pool user
                    ^
                    |
   autocab-listener.mjs (Node, one copy, always running)
        holds Autocab's message socket and posts operator replies to the Worker
```

**Why a backend?** The Autocab subscription key cannot live in the browser —
anyone could view-source it and pull other bookings. The Worker holds the
key, validates requests, and returns only what the browser needs. It also
serves the static files, so frontend and API share an origin.

**Why Telegram?** It already provides notifications, threading, mobile apps
and operators who know how to use it. No dispatch dashboard to build, no
training, no commands: a Topic per passenger, and replying in it reaches the
passenger's browser within about 3 seconds.

## User flow

1. **Booking ID** — passenger enters their 8-digit ID. The Worker checks the
   booking is still live (archived/completed ones return 410), fetches the
   tracking URL, and adds driver and vehicle details once a car is dispatched.
2. **Terminal picker** — tapped, or skipped when Autocab already tells us.
3. **Step-by-step landmarks** — short instructions with photos, plus call and
   callback buttons throughout.
4. **Arrived screen** — driver, plate, pickup photo, live tracking link, and
   the chat. If a marshal is on shift, a directions button points at the spot
   they last selected in Telegram.

Passengers without a booking (or who open chat from the footer) get a guest
conversation keyed to a localStorage ID, so their thread survives a reload.

## Access and privacy

The passenger types an 8-digit booking ID and nothing else: no account,
password or code.

- **Every request is checked, not just the first.** Chat, arrival, dispatch and
  callback requests that carry a booking ID are refused unless Autocab says the
  booking exists and is not archived (404 / 410). The answer is remembered for
  two minutes, so the 3-second chat poll does not call Autocab.
- **A chat belongs to one browser.** Each browser makes a random ID
  (`crypto.getRandomValues`, kept in localStorage) and sends it with the booking
  ID. The conversation is keyed on both, so the same booking ID typed into
  another browser gets an empty chat and its own Telegram topic, never the
  existing one. Clearing site data, or switching phone, also starts a new chat.
- **Rate limits** (D1 table `rate_limits`, `LIMITS` in `worker.js`): 20 wrong or
  finished booking IDs per address in 10 minutes; 20 chat messages per
  conversation in 5 minutes; 120 messages and notices per address in 10
  minutes; 5 callback requests per address in 10 minutes. The same arrival or
  dispatch notice reaches the office at most 3 times in 10 minutes, and later
  repeats still succeed for the passenger.

**Known limit, accepted:** a booking ID does not prove who is holding the
phone. Anyone who knows or guesses a live booking ID can see that booking's
driver, vehicle and tracking link, and send the office messages about it. They
cannot read the real passenger's chat.

## Replying from Autocab

An Autocab reply names only the user it is sent to, not the message it
answers. So each conversation borrows its own Autocab user from a small pool:

1. A passenger sends a chat message. It goes to the Telegram topic as always,
   and to every signed-in operator in Autocab **from a pool user**:
   `💬 BK 18777900 · T2: Where is my driver?`
2. An operator clicks **Reply** and types the answer. Nothing else.
3. `autocab-listener.mjs` sees it and posts it to the Worker, which puts it in
   that pool user's conversation. The passenger's page shows it within about
   3 seconds, and the Telegram topic gets a copy (`↩️ Autocab reply: …`).

A conversation keeps its pool user. The user moves to another passenger only
when its last one is done with: the booking is completed or cancelled in
Autocab **and** the chat has been quiet for an hour (a guest chat: quiet for
an hour). Until then a new passenger's message goes out from the Worker's own
user, ending `(reply in Telegram)`. If that happens often, add pool users.

**Known limit, accepted:** a reply cannot say which message it answers, so if
an operator replies to an old popup from a job that finished over an hour ago,
after its pool user has moved on, the new passenger gets that reply. Only
making operators type a code would rule it out, and that was judged too much
to ask of them.

A reply that belongs to no open chat (written before the pool user moved on,
or by someone the passenger's messages never went to) reaches no passenger:
it is flagged in Telegram and the operator gets an Autocab note.

Who gets the messages: everyone signed in to Autocab with operator messages
switched on, except the programs — the pool users, the Worker's own user and
the listener's user. There is no list of operators to maintain. A reply counts
only from someone the passenger's messages were sent to.

When all pool users are busy the message goes out from the Worker's own user,
ending `(reply in Telegram)`.

Setup:

1. Create the pool users in Autocab, e.g. `chat1`, `chat2`, `chat3`, all with
   the same password. Their names are what operators see as the sender.
2. Tell the Worker (`ADMIN_KEY`, `AUTOCAB_USERNAME` and `AUTOCAB_PASSWORD`
   must already be set):

   ```bash
   npx wrangler secret put AUTOCAB_CHAT_USERS      # chat1,chat2,chat3
   npx wrangler secret put AUTOCAB_CHAT_PASSWORD
   ```

3. Run **one** copy of the listener (Node 22+). It needs `AUTOCAB_USERNAME`,
   `AUTOCAB_PASSWORD`, `WORKER_URL` (`https://api-manair.bshire.co.uk`) and
   `LISTENER_KEY`. Production runs it on Railway from the `Dockerfile`
   (`railway up --service listener`); locally, put those in `.env.listener`:

   ```bash
   node --env-file=.env.listener autocab-listener.mjs
   ```

   `AUTOCAB_USERNAME` for the Worker and for the listener must be users no
   person works as (one user can serve both): they are left out of alerts.

`LISTENER_KEY` is optional but better: a key that opens only the two listener
routes, so the listener's machine does not hold `ADMIN_KEY`. Until it is set on
the Worker, the listener's `ADMIN_KEY` keeps working. To switch, set the same
value in both places (`npx wrangler secret put LISTENER_KEY`, and the
listener's `LISTENER_KEY` variable), Worker first.

Limits worth knowing:

- The listener keeps nothing on disk. Each time it connects it re-reads the
  last two days of Autocab's message history, so replies sent while it was
  down still arrive; a failed read or a failed post is retried a few times
  (2, 5 and 15 seconds apart) before it reconnects. That history read is
  untested for pool users: after setup, stop the listener, reply to a chat in
  Autocab, start it again, and check the reply reaches the passenger.
- These Autocab endpoints are undocumented and can change. When they fail,
  chat carries on through Telegram.
- A reply typed in Telegram does not show in Autocab.

## Running it locally

```bash
npx wrangler dev
```

Serves `public/` and the API together on `http://localhost:8787`. The
frontend targets `localhost:8787` automatically when the page is on
localhost.

Local dev needs `.dev.vars` (never committed) with `AUTOCAB_KEY`,
`TELEGRAM_BOT_TOKEN`, `CHAT_ID` and `TELEGRAM_WEBHOOK_SECRET` (and, for the
Autocab side, `AUTOCAB_USERNAME`, `AUTOCAB_PASSWORD`, `ADMIN_KEY`,
`AUTOCAB_CHAT_USERS`, `AUTOCAB_CHAT_PASSWORD`, `LISTENER_KEY`), plus the D1
schema applied to the local database:

```bash
npx wrangler d1 execute chat-db --local --file=schemas.sql
```

Telegram cannot reach localhost, so operator replies only arrive against the
deployed Worker.

## Deploying

```bash
npx wrangler secret put AUTOCAB_KEY
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put CHAT_ID
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
npx wrangler d1 execute chat-db --remote --file=schemas.sql
npx wrangler deploy
```

**Updating a database from before 15 Dec 2026:** run the migration, then the
schema, **before** deploying this version of `worker.js` (the old Worker runs
fine on the new database; the new Worker does not on the old one). Neither
deletes or rewrites a message, thread or setting:

```bash
npx wrangler d1 execute chat-db --remote --file=migration-2026-12-15.sql
npx wrangler d1 execute chat-db --remote --file=schemas.sql
npx wrangler deploy
railway up --service listener
```

`CHAT_ID` must be the operators' supergroup's exact ID (`-100…`): the webhook
ignores every other chat, and stores a reply only from a passenger's topic.
Everyone in that group is trusted to answer passengers.

Then register the Telegram webhook with the same `TELEGRAM_WEBHOOK_SECRET`
and `allowed_updates` of `["message","callback_query"]` — see
`.claude/CLAUDE.md` for the PowerShell command and the debugging order when
replies stop arriving.

`wrangler secret put` only works on a Worker that already exists, so deploy
once first.

## Tests

```bash
node --test
```

Plain `node:test` with `node:sqlite` standing in for D1, so the real SQL runs.
Telegram and Autocab are stand-ins: no test sends a real message.

## Customising

- **Copy** — all of it is in `public/i18n.js`, including the walking
  instructions (`route.<key>.*` keys). `public/app.js` holds only the
  untranslatable route data: photos, walking times, badge colours.
- **Photos** — `public/photos/`, roughly 1200x900 and under 200KB each. Walk
  each terminal, shoot at every decision point.
- **Look** — colour and type variables sit at the top of `public/styles.css`
  (`--ink`, `--bg`, `--accent`). Fonts load from Google Fonts.
