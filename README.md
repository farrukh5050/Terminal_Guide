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
| `schemas.sql` | D1 tables (`threads`, `messages`, `settings`, `chat_bots`) |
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

## Replying from Autocab

An Autocab reply names only the user it is sent to, not the message it
answers. So each conversation borrows its own Autocab user from a small pool:

1. A passenger sends a chat message. It goes to the Telegram topic as always,
   and to every signed-in operator in Autocab **from a pool user**:
   `💬 BK 18777900 · T2: Where is my driver?`
2. An operator clicks **Reply**. Autocab addresses the reply to that pool user.
3. `autocab-listener.mjs` sees it and posts it to the Worker, which puts it in
   that pool user's conversation. The passenger's page shows it within about
   3 seconds, and the Telegram topic gets a copy (`↩️ Autocab reply: …`).

A conversation keeps its pool user. When all are taken, the one quiet longest
is handed to the next passenger, provided it has been quiet for two hours;
otherwise the message goes out as before, ending `(reply in Telegram)`.

Setup:

1. Create the pool users in Autocab, e.g. `chat1`, `chat2`, `chat3`, all with
   the same password. Their names are what operators see as the sender.
2. Tell the Worker (`ADMIN_KEY`, `AUTOCAB_USERNAME` and `AUTOCAB_PASSWORD`
   must already be set):

   ```bash
   npx wrangler secret put AUTOCAB_CHAT_USERS      # chat1,chat2,chat3
   npx wrangler secret put AUTOCAB_CHAT_PASSWORD
   ```

3. A database from before this feature needs one new column, once, then the
   schema again for the new table and index. Neither touches existing rows:

   ```bash
   npx wrangler d1 execute chat-db --remote --command "ALTER TABLE messages ADD COLUMN autocabId INTEGER"
   npx wrangler d1 execute chat-db --remote --file=schemas.sql
   ```

4. `npx wrangler deploy`
5. On a machine that stays on (Node 22+), create `.env.listener` with
   `AUTOCAB_USERNAME`, `AUTOCAB_PASSWORD` (any Autocab user), `WORKER_URL`
   (`https://api-manair.bshire.co.uk`) and `ADMIN_KEY`, then run **one** copy:

   ```bash
   node --env-file=.env.listener autocab-listener.mjs
   ```

Limits worth knowing:

- If an operator replies to an **old** popup after its pool user has moved to
  another passenger, the new passenger gets that reply. A bigger pool makes
  this rarer; `CHAT_BOT_IDLE_MS` in `worker.js` sets the two hours.
- The listener keeps nothing on disk. Each time it connects it re-reads the
  last two days of Autocab's message history, so replies sent while it was
  down still arrive. That history read is untested for pool users: after
  setup, stop the listener, reply to a chat in Autocab, start it again, and
  check the reply reaches the passenger.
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
`TELEGRAM_BOT_TOKEN`, `CHAT_ID` and `TELEGRAM_WEBHOOK_SECRET`, plus the D1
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
