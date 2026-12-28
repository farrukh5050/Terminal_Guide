/* ============================================================
   StreetCars — Backend Worker (D1)
   ============================================================
   Deploys to Cloudflare Workers. Holds the Autocab subscription key
   and the Telegram bot token as server-side secrets — the browser
   NEVER sees either.

   Chat state lives in Cloudflare D1 (SQLite) under the binding `DB`.

   ROUTES PROVIDED
     GET  /api/booking/{bookingId}        → look up booking, return safe data
     POST /api/callback                   → callback / message request → Telegram
     POST /api/arrived                    → passenger arrived at pickup spot
     POST /api/dispatch                   → passenger confirmed; office dispatches
     POST /api/chat/send                  → passenger → Telegram topic, stored in D1
     GET  /api/chat/messages?guestId=…    → chat history for the browser. guestId is
                            &bookingId=…   the browser's own random id, always sent;
                                           bookingId as well when there is a booking.
     POST /api/telegram-webhook           → operator replies inbound from Telegram,
                                            stored as 'op' rows against the topic's
                                            thread. Guarded by TELEGRAM_WEBHOOK_SECRET
                                            and CHAT_ID (our group only);
                                            registered with setWebhook (step 7 below).

     Every route that takes a booking id checks with Autocab that the booking
     is real and still live (checkBooking), and the ones a passenger can
     repeat are rate limited (LIMITS).
     GET  /api/operators/online           → operators signed in to Autocab right now.
                                            Needs "Authorization: Bearer <ADMIN_KEY>".
     POST /api/operators/message          → { message, usernames } sent as an Autocab
                                            operator message. Same ADMIN_KEY header.
     GET  /api/autocab/bots               → Autocab user ids of the chat pool.
     POST /api/autocab/reply              → { id, senderId, recipientId, message,
                                            sentTime }: an operator's Autocab reply to
                                            a pool user, stored in that passenger's
                                            chat. Both are for autocab-listener.mjs,
                                            with LISTENER_KEY in the same header
                                            (ADMIN_KEY while LISTENER_KEY is unset).
     anything else                        → 404

   ============================================================
   DATA MODEL (see schemas.sql)
   ============================================================
   threads    threadId (PK) · convKey (UNIQUE) · name

     convKey is 'booking:<8-digit-id>:<browser id>' or 'guest:<browser id>',
     built by resolveConversation() — the only key shape any query should
     use. The browser id is what keeps one browser out of another's chat: a
     booking id is not a secret. ('booking:<8-digit-id>' alone is a
     conversation from before browsers had ids, or an arrival or dispatch
     notice from an old page; no browser can read it.)
     threadId is Telegram's message_thread_id, the true passenger ↔ topic
     mapping; never parse booking ids out of message text.

     The UNIQUE index on convKey is what makes the ON CONFLICT insert in
     getOrCreateThread() safe, so two simultaneous first messages cannot
     leave two rows for one conversation.

   messages   id (PK) · threadId · source ('px'|'op') · fromUser
              ('passenger'|'operator') · text · timestamp (ms since epoch)

     plus autocabId, Autocab's message id on a reply that came from Autocab,
     and telegramId, Telegram's update id on one that came from Telegram
     (both UNIQUE, so the same reply is never stored twice), and senderId,
     the Autocab user who wrote an Autocab reply.

     Written only through putChatMessage(). One row per message means no
     read-modify-write, so passenger and operator writes cannot trample
     each other the way they could in KV. Read back by handleChatMessages(),
     which maps fromUser → `from` for the frontend.

   chat_bots  username (PK) · userId · convKey · assignedAt · lastUsed
              the Autocab chat pool: see "Autocab chat pool" below, which
              also explains chat_audience (who a conversation's messages
              went to).

   rate_limits  key (PK) · windowStart · count — see "Rate limits" below.

   ============================================================
   DEPLOYING (one-off setup)
   ============================================================
   1. Install Wrangler (Cloudflare's CLI):
        npm install -g wrangler
        wrangler login

   2. wrangler.toml — the [[d1_databases]] block is what provides env.DB:

        name = "telegram-chat"
        main = "worker.js"
        compatibility_date = "2026-06-10"

        [[d1_databases]]
        binding = "DB"
        database_name = "chat-db"
        database_id = "fab7f1ff-5398-4a89-a652-67238c6a41ea"

   3. Create the database. Already done for this project — wrangler prints
      the database_id to paste above:
        wrangler d1 create chat-db

   4. Apply the schema. Local and remote are separate databases, and
      d1 execute defaults to LOCAL — without --remote you will silently
      apply nothing to production:
        wrangler d1 execute chat-db --local  --file=./schemas.sql
        wrangler d1 execute chat-db --remote --file=./schemas.sql

      Run these from this folder: wrangler resolves the DB binding out of
      wrangler.toml and fails with "couldn't find a D1 DB" from anywhere else.

      schemas.sql uses IF NOT EXISTS, so it can be reapplied to create
      missing tables and indexes without deleting existing data. IF NOT EXISTS
      cannot add a column, so a database from before 15 Dec 2026 needs this
      once first, and before the new worker.js is deployed:
        wrangler d1 execute chat-db --remote --file=./migration-2026-12-15.sql

   5. Secrets — all four are required. Mirror them in .dev.vars for local
      dev (that file is not committed):
        wrangler secret put AUTOCAB_KEY              # Autocab subscription key
        wrangler secret put TELEGRAM_BOT_TOKEN       # bot that owns the topics
        wrangler secret put CHAT_ID                  # operator supergroup id
        wrangler secret put TELEGRAM_WEBHOOK_SECRET  # shared with setWebhook (step 7)

      Three more, only for the Autocab ghost API (/api/operators/online):
        wrangler secret put AUTOCAB_USERNAME         # a dedicated Autocab user
        wrangler secret put AUTOCAB_PASSWORD
        wrangler secret put ADMIN_KEY                # any long random string

      Two more, only for answering passengers from Autocab. Without them
      chat alerts end "(reply in Telegram)", as before:
        wrangler secret put AUTOCAB_CHAT_USERS       # pool usernames: chat1,chat2,chat3
        wrangler secret put AUTOCAB_CHAT_PASSWORD    # the one password they share

      Optional: a key for autocab-listener.mjs alone, so the machine running
      it does not hold ADMIN_KEY. Once set, give the listener the same value:
        wrangler secret put LISTENER_KEY             # any long random string

      wrangler secret put only works on a Worker that already exists, so run
      these after the first deploy — otherwise it offers to create an empty
      Worker for them. For local dev .dev.vars alone is enough.

      TELEGRAM_WEBHOOK_SECRET is the only thing authenticating the public
      webhook endpoint: handleTelegramWebhook fails closed and 403s everything
      when it is unset, so a missing value looks like a silent outage.

      The bot must be an admin of that supergroup with Topics enabled, or
      createForumTopic fails and chat / arrived / dispatch all return 502.

   6. Deploy:
        wrangler deploy

   7. Register the Telegram webhook so operator replies reach the worker.
      secret_token is what the handler checks on every update, and
      allowed_updates must list callback_query as well as message, or the
      marshal's location buttons never reach the worker:

        curl -X POST "https://api.telegram.org/bot<BOT_TOKEN>/setWebhook" -H "Content-Type: application/json" -d '{"url":"https://api-manair.bshire.co.uk/api/telegram-webhook","secret_token":"<TELEGRAM_WEBHOOK_SECRET>","allowed_updates":["message","callback_query"]}'

      On PowerShell call curl.exe, not curl (which aliases to
      Invoke-WebRequest and rejects -H). PowerShell 5.1 also strips the inner
      quotes when passing JSON to a native exe, so put the body in a file and
      use -d "@setwebhook.json", or send it with Invoke-RestMethod instead.

      Until this is done the chat is one-way: passenger messages reach the
      operators' group, but replies are never stored or polled back.

   8. Bind the Worker to a route in the Cloudflare dashboard. It currently
      serves api-manair.bshire.co.uk. The frontend's origin must also be
      listed in ALLOWED_ORIGINS below or the browser discards the responses.

   ============================================================
   DATABASE CHECKS
   ============================================================
   d1 execute defaults to the LOCAL database. --remote is required to touch
   production; there is no prompt reminding you which one you just changed.

     wrangler d1 execute chat-db --local  --command "SELECT * FROM threads"
     wrangler d1 execute chat-db --local  --command "SELECT * FROM messages"
     wrangler d1 execute chat-db --remote --command "SELECT * FROM threads"
     wrangler d1 execute chat-db --remote --command "SELECT name FROM sqlite_master WHERE type IN ('table','index')"

   That last one is the quickest way to confirm both indexes exist — a
   missing idx_threads_convkey breaks every thread INSERT, while leaving
   reads working, so it is easy to miss.

============================================================ */

const ALLOWED_ORIGINS = [
  "https://pickup.bshire.co.uk",
  "http://localhost:8080"
];

/* ============================================================
   Marshal pickup spots — the ONLY source of truth for coordinates.
   The marshal never sends GPS; he taps a button in the Telegram
   "Location" topic, which stores just the spot ID below. The
   frontend resolves that ID to these coordinates.

   (Google Maps → right-click the exact point → click the lat/long
   at the top of the menu to copy it.)
   The `id` (starbucks/carpark/elevators) MUST match the
   callback_data on the Telegram buttons: "marshal:<id>".
============================================================ */
const MARSHAL_SPOTS = {
  starbucks: { label: '☕ Starbucks', coords: '53.3684, -2.2805' },
  carpark: { label: '🅿️ Car Park', coords: '53.3691, -2.2821' },
  elevators: { label: '🛗 T2 East Car Park', coords: '53.3680, -2.2787' },
};

/* ============================================================
   Entry point
   The Cloudflare runtime calls fetch() on the default export for
   every incoming HTTP request. Routes are matched in order and the
   final return is the 404 fallback — every path must end in a
   Response, or the runtime raises "did not return a Response".
============================================================ */

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';
    const cors = corsHeaders(origin);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    const url = new URL(request.url);

    // GET /api/booking/{8-digit-id}
    const bookingMatch = url.pathname.match(/^\/api\/booking\/(\d{8})$/);
    if (request.method === 'GET' && bookingMatch) {
      return handleBookingLookup(request, bookingMatch[1], env, cors);
    }

    // POST /api/callback
    if (request.method === 'POST' && url.pathname === '/api/callback') {
      return handleCallback(request, env, cors, ctx);
    }

    // POST /api/arrived
    if (request.method === 'POST' && url.pathname === '/api/arrived') {
      return handleArrival(request, env, cors);
    }

    // POST /api/dispatch — passenger has confirmed; office should dispatch the car.
    if (request.method === 'POST' && url.pathname === '/api/dispatch') {
      return handleDispatch(request, env, cors);
    }

    // POST /api/telegram-webhook — webhook for replying to passengers in the website.
    if (request.method === 'POST' && url.pathname === '/api/telegram-webhook') {
      return handleTelegramWebhook(request, env, cors);
    }

    // POST /api/chat/send — passenger → Telegram topic
    if (request.method === 'POST' && url.pathname === '/api/chat/send') {
      return handleChatSend(request, env, cors, ctx);
    }

    // GET /api/chat/messages?bookingId=... — operator replies for the browser to poll
    if (request.method === 'GET' && url.pathname === '/api/chat/messages') {
      return handleChatMessages(request, env, cors);
    }

    // GET /api/marshal/location — current marshal spot for the passenger button
    if (request.method === 'GET' && url.pathname === '/api/marshal/location') {
      return handleMarshalLocation(env, cors);
    }

    // GET /api/operators/online — who is signed in to Autocab (ADMIN_KEY only)
    if (request.method === 'GET' && url.pathname === '/api/operators/online') {
      return handleOperators(request, env, cors);
    }

    // POST /api/operators/message { message, usernames } — Autocab operator message (ADMIN_KEY only)
    if (request.method === 'POST' && url.pathname === '/api/operators/message') {
      return handleOperators(request, env, cors);
    }

    // GET /api/autocab/bots, POST /api/autocab/reply — for autocab-listener.mjs (ADMIN_KEY only)
    if ((request.method === 'GET' && url.pathname === '/api/autocab/bots') ||
      (request.method === 'POST' && url.pathname === '/api/autocab/reply')) {
      return handleAutocabChat(request, env, cors);
    }

    return jsonResponse({ error: 'Not found' }, 404, cors);
  }
};

async function handleTelegramWebhook(request, env, cors) {
  // Telegram echoes the secret_token from setWebhook on every update. Without
  // this the endpoint is public: anyone who knows the URL could post fake
  // operator replies into a passenger's thread. Fails closed when unset.
  if (request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.TELEGRAM_WEBHOOK_SECRET) {
    return jsonResponse({ error: 'Forbidden' }, 403, cors);
  }

  const update = await request.json();
  // Only the operators' own supergroup counts: the bot can be added to any
  // group, and whoever is in the real one is trusted to answer passengers.
  const fromOurGroup = chat => String(chat?.id) === String(env.CHAT_ID);

  // A marshal tapped a location button in the "Location" topic. Button taps
  // arrive as callback_query (not a message), so handle them before the
  // passenger-reply logic below.
  if (update.callback_query) {
    if (!fromOurGroup(update.callback_query.message?.chat)) return jsonResponse({ ok: true }, 200, cors);
    return handleMarshalCallback(update.callback_query, env, cors);
  }

  const message = update.message || update.edited_message;

  if (!message || message.from?.is_bot || !fromOurGroup(message.chat)) {
    return jsonResponse({ ok: true }, 200, cors)
  }

  // Telegram sends webhook updates for stickers, photos, voice notes, etc.
  // The passenger UI only renders text, so silently drop the rest.
  if (!message.text) {
    return jsonResponse({ ok: true }, 200, cors)
  }

  const threadId = message.message_thread_id;
  if (!threadId) {
    return jsonResponse({ ok: true }, 200, cors)
  }

  // Telegram's `date` is in seconds; convert to ms so it sorts with passenger
  // messages (which use Date.now()).
  const timestamp = (message.date ? message.date * 1000 : Date.now());

  // Stored only in a topic that belongs to a passenger conversation (not the
  // General or Location topic), and once per update: Telegram sends an update
  // again when our answer was slow, and the unique index on telegramId drops it.
  await env.DB.prepare(
    `INSERT OR IGNORE INTO messages (threadId, source, fromUser, text, timestamp, telegramId)
     SELECT threadId, 'op', 'operator', ?, ?, ? FROM threads WHERE threadId = ?`
  ).bind(message.text, timestamp, update.update_id ?? null, threadId).run();

  return jsonResponse({ ok: true }, 200, cors);
}

/* ============================================================
   Marshal location
   The marshal taps a spot button in the Telegram "Location" topic.
   We store ONLY the spot id (+ timestamp) in D1; coordinates live
   in MARSHAL_SPOTS. A single settings row holds the current location, so
   each tap simply overwrites the previous one.
============================================================ */
const MARSHAL_LOCATION_KEY = 'marshal:location';

// Rebuild the button grid from MARSHAL_SPOTS so the keyboard stays in sync
// with the spot list (used when we edit the message after a tap).
function marshalKeyboard() {
  return {
    inline_keyboard: Object.entries(MARSHAL_SPOTS).map(
      ([id, s]) => [{ text: s.label, callback_data: `marshal:${id}` }]
    )
  };
}

async function handleMarshalCallback(cq, env, cors) {
  const data = cq.data || '';
  const spotId = data.startsWith('marshal:') ? data.slice('marshal:'.length) : null;
  const spot = spotId ? MARSHAL_SPOTS[spotId] : null;

  if (!spot) {
    await answerCallbackQuery(env, cq.id, 'Unknown location');
    return jsonResponse({ ok: true }, 200, cors);
  }

  await env.DB.prepare(
    `INSERT INTO settings(key, value, updatedAt) VALUES (?,?,?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updatedAt = excluded.updatedAt`
  )
    .bind(MARSHAL_LOCATION_KEY, spotId, Date.now())
    .run();

  // Toast on the marshal's screen — this also stops the button's spinner.
  await answerCallbackQuery(env, cq.id, `Location set: ${spot.label}`);

  // Update the topic message so everyone can see the current spot at a
  // glance, keeping the buttons so it can be changed again.
  if (cq.message) {
    await editMarshalMessage(env, cq.message.message_id, spotId);
  }

  return jsonResponse({ ok: true }, 200, cors);
}

async function handleMarshalLocation(env, cors) {
  const saved = await env.DB.prepare(
    'SELECT value AS spot, updatedAt FROM settings WHERE key = ?'
  ).bind(MARSHAL_LOCATION_KEY).first();
  if (!saved) return jsonResponse({ available: false }, 200, cors);

  const spot = MARSHAL_SPOTS[saved.spot];
  if (!spot) return jsonResponse({ available: false }, 200, cors);

  return jsonResponse({
    available: true,
    spot: saved.spot,
    label: spot.label,
    coords: spot.coords,
    mapsUrl: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(spot.coords.replace(/\s+/g, ''))}`,
    updatedAt: saved.updatedAt
  }, 200, cors);
}

// Telegram: acknowledge a button tap. Without this the marshal's button
// spins for ~30s before Telegram gives up.
async function answerCallbackQuery(env, callbackQueryId, text) {
  const res = await fetch(
    `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/answerCallbackQuery`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ callback_query_id: callbackQueryId, text })
    }
  );
  if (!res.ok) console.error('answerCallbackQuery failed:', await res.text());
}

// Rewrite the topic message to show the current spot, re-sending the keyboard
// so the buttons survive (editMessageText drops them if reply_markup is omitted).
async function editMarshalMessage(env, messageId, spotId) {
  const spot = MARSHAL_SPOTS[spotId];
  const res = await fetch(
    `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/editMessageText`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: env.CHAT_ID,
        message_id: messageId,
        text: `📍 Marshal is at: ${spot.label}\n\nTap to update your location:`,
        reply_markup: marshalKeyboard()
      })
    }
  );
  if (!res.ok) console.error('editMessageText failed:', await res.text());
}

/* ============================================================
   Passenger chat — send + retrieve
   Passenger POSTs a message; we forward it into the booking's
   Telegram topic AND persist it in D1 so the browser sees its own
   message when it polls. Operator replies are stored by the
   Telegram webhook above. Each message is written to its own row
   so concurrent passenger+operator writes
   never trample each other.
============================================================ */
async function handleChatSend(request, env, cors, ctx) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: 'Invalid request' }, 400, cors);
  }

  const { bookingId, guestId, message } = body || {};
  const terminal = cleanTerminal(body?.terminal);

  // Chat always needs the browser's own id: it is what keeps one browser out
  // of another's conversation.
  const conv = resolveConversation(bookingId, guestId);
  if (!conv || !conv.guestId) {
    return jsonResponse({ error: 'Invalid conversation' }, 400, cors);
  }
  if (!message || !String(message).trim()) {
    return jsonResponse({ error: 'Message is required' }, 400, cors);
  }

  const trimmed = String(message).trim();
  if (trimmed.length > 1000) {
    return jsonResponse({ error: 'Message is too long' }, 400, cors);
  }
  if (await overLimit(env, 'chat', conv.key) || await overLimit(env, 'ip', clientIp(request))) {
    return tooMany(cors);
  }
  const refusal = conv.bookingId && await bookingRefusal(request, env, cors, conv.bookingId);
  if (refusal) return refusal;

  const timestamp = Date.now();

  // The topic title already carries booking + terminal, so the chat body
  // can just be the message itself. The 💬 prefix distinguishes passenger
  // chat from system notifications (arrival, dispatch) in the same topic.
  // Sent before it is stored, so the row lands on the thread that actually
  // took the message: sendToConversation may have had to open a new topic.
  const threadId = await sendToConversation(env, conv, terminal, `💬 ${trimmed}`);

  await putChatMessage(env, threadId, timestamp, 'px', {
    from: 'passenger',
    text: trimmed,
    timestamp
  });

  // Also raise it in Autocab as an operator message, so dispatchers see it
  // without watching Telegram, and can answer it there (see "Autocab chat pool").
  if (env.AUTOCAB_USERNAME && env.AUTOCAB_PASSWORD) {
    const who = conv.kind === 'booking' ? topicName(conv.bookingId, terminal) : guestTopicName(conv.guestId);
    const alert = alertOperators(env, conv, `💬 ${who}: ${trimmed.slice(0, 400)}`);
    // The passenger should not wait on Autocab.
    if (ctx) ctx.waitUntil(alert); else await alert;
  }

  return jsonResponse({ ok: true, threadId }, 200, cors);
}

// Message every operator signed in to Autocab, from the conversation's own
// pool user so a Reply in Autocab finds its way back. With no pool user to be
// had, or one that cannot send, it is an alert from the worker's own user that
// says where to reply. Best effort: these endpoints are undocumented, and
// Autocab failing must never break passenger chat.
async function alertOperators(env, conv, message) {
  try {
    // The pool, the worker's own user and the listener's user show as signed
    // in too; they are programs, not operators.
    const listener = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(LISTENER_USER_KEY).first();
    const programs = [...chatPool(env), env.AUTOCAB_USERNAME, listener?.value]
      .filter(Boolean).map(name => name.toLowerCase());
    const online = (await loggedInOperators(env)).map(o => o.operator)
      .filter(name => !programs.includes(name.toLowerCase()));
    const recipients = await operatorRecipients(env, online);
    const bot = recipients.length ? await claimChatBot(env, conv.key) : null;
    if (bot) {
      try {
        // Written down before the message goes out, so even an instant reply
        // finds its sender on the list (see handleAutocabChat).
        await env.DB.prepare(
          `INSERT OR IGNORE INTO chat_audience (convKey, userId, username)
           SELECT ?, value ->> 'id', value ->> 'username' FROM json_each(?)`
        ).bind(conv.key, JSON.stringify(recipients)).run();
        await sendOperatorMessage(env, message, recipients, bot);
        return;
      } catch (error) {
        console.error('Chat pool user could not send, alerting instead:', error);
      }
    }
    await sendOperatorMessage(env, `${message} (reply in Telegram)`, recipients);
  } catch (error) {
    console.error('Autocab alert failed:', error);
  }
}

async function handleChatMessages(request, env, cors) {
  const url = new URL(request.url);
  const conv = resolveConversation(
    url.searchParams.get('bookingId'),
    url.searchParams.get('guestId')
  );

  if (!conv || !conv.guestId) {
    return jsonResponse({ error: 'Invalid conversation' }, 400, cors);
  }
  // Cached for a couple of minutes, so the 3-second poll does not call Autocab.
  const refusal = conv.bookingId && await bookingRefusal(request, env, cors, conv.bookingId);
  if (refusal) return refusal;

  const thread = await env.DB.prepare(
    'SELECT threadId FROM threads WHERE convKey = ?'
  ).bind(conv.key).first();
  if (!thread) {
    return jsonResponse({ messages: [] }, 200, cors);
  }

  const { results: messages } = await env.DB.prepare(
    `SELECT fromUser AS "from", text, timestamp FROM messages
     WHERE threadId = ? ORDER BY timestamp, id`
  ).bind(thread.threadId).all();

  return jsonResponse({ messages }, 200, cors);
}

// Each insert gets its own ID, including messages with the same timestamp.
async function putChatMessage(env, threadId, timestamp, source, payload) {
  await env.DB.prepare(
    `INSERT INTO messages (threadId, source, fromUser, text, timestamp)
     VALUES (?, ?, ?, ?, ?)`
  ).bind(threadId, source, payload.from, payload.text, timestamp).run();
}

/* ============================================================
   Booking lookup
============================================================ */
const BOOKING_TTL_MS = 2 * 60 * 1000;
const BOOKING_ERRORS = {
  404: 'Booking not found',
  // Autocab has archived it (completed, cancelled, etc.): there is no live
  // driver to track, so the frontend asks the customer to call us.
  410: 'Booking is no longer active',
  429: 'Too many requests',
  500: 'Service not configured',
  502: 'Upstream error',
  503: 'Service unavailable'
};
// bookingId -> { code, at }. ponytail: per isolate, so each isolate asks Autocab
// once per booking every two minutes; move it to D1 if that is ever too many.
const bookingCache = new Map();

// Is this a real booking that is still live? Answers with the status code the
// passenger's request should get: 200, or a key of BOOKING_ERRORS. Every route
// that acts on a booking id asks, not only the first lookup. `fresh` skips the
// cache and also returns Autocab's booking, for the lookup itself. Without an
// ip it is the worker's own question (claimChatBot), which no guess limit counts.
async function checkBooking(env, ip, bookingId, fresh) {
  const cached = bookingCache.get(bookingId);
  if (!fresh && cached && Date.now() - cached.at < BOOKING_TTL_MS) return cached;
  if (!env.AUTOCAB_KEY) {
    console.error('AUTOCAB_KEY secret not set');
    return { code: 500 };
  }
  // Someone trying ids until one works: no more answers for a while.
  if (ip && await overLimit(env, 'guess', ip, 0)) return { code: 429 };

  let code, booking;
  try {
    const res = await fetch(
      `https://autocab-api.azure-api.net/booking/v1/booking/${bookingId}`,
      { headers: { 'Ocp-Apim-Subscription-Key': env.AUTOCAB_KEY } }
    );
    code = res.status === 404 ? 404 : res.ok ? 200 : 502;
    if (res.ok) {
      booking = await res.json();
      if (booking.archivedBooking) code = 410;
    }
  } catch (err) {
    console.error('Booking check failed:', err);
    code = 503;
  }

  if (code >= 500) {
    // Autocab is not answering: a booking it confirmed earlier carries on.
    return !fresh && cached?.code === 200 ? cached : { code };
  }
  if (ip && code !== 200) await overLimit(env, 'guess', ip);
  if (code !== 404) {
    if (bookingCache.size > 1000) bookingCache.clear();
    bookingCache.set(bookingId, { code, at: Date.now() });
  }
  return { code, booking };
}

// A Response refusing the request when the booking is not live, else null.
async function bookingRefusal(request, env, cors, bookingId) {
  const { code } = await checkBooking(env, clientIp(request), bookingId);
  return code === 200 ? null : jsonResponse({ error: BOOKING_ERRORS[code] }, code, cors);
}

async function handleBookingLookup(request, bookingId, env, cors) {
  // 1. Is the job real, and not Completed or Cancelled?
  const checked = await checkBooking(env, clientIp(request), bookingId, true);
  if (checked.code !== 200) {
    return jsonResponse({ error: BOOKING_ERRORS[checked.code] }, checked.code, cors);
  }
  const bookingStatus = checked.booking;

  try {
    // 2. Get the live tracking URL
    const trackingRes = await fetch(
      `https://autocab-api.azure-api.net/booking/v1/trackingLink/${bookingId}`,
      { headers: { 'Ocp-Apim-Subscription-Key': env.AUTOCAB_KEY } }
    );

    if (trackingRes.status === 404) {
      return jsonResponse({ error: 'Booking not found' }, 404, cors);
    }
    if (!trackingRes.ok) {
      return jsonResponse({ error: 'Upstream error' }, 502, cors);
    }

    const tracking = await trackingRes.json();


    // GET DRIVERS DETAILS ONCE THE TAXI IS DISPATCHED
    const driverId = bookingStatus.dispatchedBooking?.driverId ?? null;
    const vehicleId = bookingStatus.dispatchedBooking?.vehicleId ?? null;

    let driverDetails = null;
    let vehicleDetails = null;

    if (driverId) {
      const driverRes = await fetch(
        `https://autocab-api.azure-api.net/booking/v1/drivers/${driverId}`,
        {
          headers: {
            'Ocp-Apim-Subscription-Key': env.AUTOCAB_KEY
          }
        }
      );

      if (driverRes.ok) {
        driverDetails = await driverRes.json();
      }
    }

    if (vehicleId) {
      const vehicleRes = await fetch(
        `https://autocab-api.azure-api.net/booking/v1/vehicles/${vehicleId}`,
        {
          headers: {
            'Ocp-Apim-Subscription-Key': env.AUTOCAB_KEY
          }
        }
      );

      if (vehicleRes.ok) {
        vehicleDetails = await vehicleRes.json();
      }
    }

    const driver = driverId && driverDetails
      ? {
        driverId,
        vehicleId,
        name: driverDetails.fullName || `${driverDetails.forename || ''} ${driverDetails.surname || ''}`.trim(),
        car: [vehicleDetails?.make, vehicleDetails?.model].filter(Boolean).join(' '),
        plate: vehicleDetails?.registration ?? null
      }
      : {
        status: 'pending',
        message: 'Driver will be dispatched soon'
      };

    // 3. Return ONLY what the browser needs — never proxy raw API output.
    return jsonResponse({
      valid: true,
      bookingId,
      passengerName: '',                       // from details.passengerName
      terminal: null,                          // 'T1' | 'T2' | 'T3' | null
      driver,
      trackingUrl: tracking.url
    }, 200, cors);

  } catch (err) {
    console.error('Booking lookup failed:', err);
    return jsonResponse({ error: 'Service unavailable' }, 503, cors);
  }
}

/* ============================================================
  Arrived / message the operators and let them know the passangers is at the waiting spot
============================================================ */
async function handleArrival(request, env, cors) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: 'Invalid request' }, 400, cors);
  }

  const { bookingId, guestId } = body || {};
  const terminal = cleanTerminal(body?.terminal);

  // bookingId must be a real 8-digit ID — browse-mode "arrivals" are
  // walkthrough exploration, not actual passengers, so the frontend
  // shouldn't be calling this endpoint without one.
  const conv = resolveConversation(bookingId, guestId);
  if (conv?.kind !== 'booking') {
    return jsonResponse({ error: 'Invalid booking ID' }, 400, cors);
  }
  const refusal = await passengerNoticeRefusal(request, env, cors, bookingId);
  if (refusal) return refusal;

  // Forward to Telegram so the office sees the passenger is waiting. Told a
  // few times it is told enough: later repeats are accepted and not sent.
  if (env.TELEGRAM_BOT_TOKEN && env.CHAT_ID && !await overLimit(env, 'notify', `arrived:${bookingId}`)) {
    try {
      await sendToConversation(
        env,
        conv,
        terminal,
        `🚖 Passenger has arrived\n\n` +
        `Booking: ${bookingId}\n` +
        `Terminal: ${terminal || 'Unknown'}`
      );
    } catch (err) {
      console.error('Telegram delivery failed:', err);
      // Don't fail the request — we've still logged it.
    }
  }

  // Always log to Worker logs so the office can see it via `wrangler tail`
  console.log(JSON.stringify({
    type: 'arrival',
    bookingId,
    terminal: terminal || null,
    timestamp: new Date().toISOString()
  }));

  return jsonResponse({ ok: true }, 200, cors);
}

/* ============================================================
   Dispatch — passenger just confirmed; alert the office to send
   the car. Fires off a high-priority Telegram message.
============================================================ */
async function handleDispatch(request, env, cors) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: 'Invalid request' }, 400, cors);
  }

  const { bookingId, guestId } = body || {};
  const terminal = cleanTerminal(body?.terminal);

  const conv = resolveConversation(bookingId, guestId);
  if (conv?.kind !== 'booking') {
    return jsonResponse({ error: 'Invalid booking ID' }, 400, cors);
  }
  const refusal = await passengerNoticeRefusal(request, env, cors, bookingId);
  if (refusal) return refusal;

  // A reload or a second tap succeeds without paging the office again.
  if (env.TELEGRAM_BOT_TOKEN && env.CHAT_ID && !await overLimit(env, 'notify', `dispatch:${bookingId}`)) {
    try {
      await sendToConversation(
        env,
        conv,
        terminal,
        `🚨 CUSTOMER HAS ARRIVED - DISPATCH CAR\n` +
        `Booking: ${bookingId}` +
        (terminal ? `\nTerminal: ${terminal}` : '')
      );
    } catch (err) {
      console.error('Telegram delivery failed:', err);
      // Tell the frontend so it can surface a retry — this one matters.
      return jsonResponse({ error: 'Notification failed' }, 502, cors);
    }
  }

  console.log(JSON.stringify({
    type: 'dispatch_request',
    bookingId,
    terminal: terminal || null,
    timestamp: new Date().toISOString()
  }));

  return jsonResponse({ ok: true }, 200, cors);
}

/* ============================================================
   Callback / message request
============================================================ */
async function handleCallback(request, env, cors, ctx) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: 'Invalid request' }, 400, cors);
  }

  const { bookingId } = body || {};
  // Both end up in a Telegram message: text only, and no longer than a person would type.
  const phone = String(body?.phone ?? '').trim().slice(0, 30);
  const message = String(body?.message ?? '').trim().slice(0, 1000);

  // bookingId is optional (browse-mode users have no booking yet). If
  // it IS supplied, it must look like a real 8-digit ID.
  if (bookingId != null && bookingId !== '' && !/^\d{8}$/.test(String(bookingId))) {
    return jsonResponse({ error: 'Invalid booking ID' }, 400, cors);
  }
  // Either phone or message is required — both empty makes no sense.
  if (!phone && !message) {
    return jsonResponse({ error: 'Please provide a phone number or a message' }, 400, cors);
  }
  // If a phone IS provided, it must look like a real number.
  if (phone && phone.replace(/\D/g, '').length < 7) {
    return jsonResponse({ error: 'Invalid phone number' }, 400, cors);
  }

  const hasBooking = bookingId != null && bookingId !== '';

  if (await overLimit(env, 'callback', clientIp(request))) return tooMany(cors);
  // ...and belong to a live booking, like every other request that names one.
  const refusal = hasBooking && await bookingRefusal(request, env, cors, String(bookingId));
  if (refusal) return refusal;

  // Into the passenger's own topic when we know which browser is asking, so an
  // operator's reply reaches them instead of dying in the group's General tab.
  // Not stored: this is a one-way notice, not part of the chat history.
  // Browse mode with no browser id has no conversation: that still goes to the
  // group, where it is a notice rather than a thread.
  const conv = resolveConversation(bookingId, body?.guestId);
  const summary = [phone && `Please call me on ${phone}`, message].filter(Boolean).join(' - ');

  if (conv && conv.guestId) {
    const terminal = cleanTerminal(body?.terminal);

    try {
      await sendToConversation(env, conv, terminal, `📞 Callback request\n${summary}`);
    } catch (err) {
      console.error('Callback delivery failed:', err);
      // Unlike the old General-tab send, this one matters: let the dialog
      // show its error rather than confirm a request nobody received.
      return jsonResponse({ error: 'Notification failed' }, 502, cors);
    }
    // Reply in Autocab lands back in this chat.
    if (env.AUTOCAB_USERNAME && env.AUTOCAB_PASSWORD) {
      const who = conv.kind === 'booking' ? topicName(conv.bookingId, terminal) : guestTopicName(conv.guestId);
      const alert = alertOperators(env, conv, `📞 ${who}: ${summary.slice(0, 400)}`);
      if (ctx) ctx.waitUntil(alert); else await alert;
    }
  } else if (env.TELEGRAM_BOT_TOKEN && env.CHAT_ID) {
    try {
      await sendTelegram(
        env,
        `📞 Callback request\n` +
        `Booking: ${hasBooking ? bookingId : '(no booking — browse mode)'}` +
        (phone ? `\nPhone: ${phone}` : '') +
        (message ? `\nMessage: ${message}` : '')
      );
    } catch (err) {
      console.error('Webhook delivery failed:', err);
      // Nobody can reply to this one anyway — log it and let the passenger go.
    }
  }

  // Logged without the phone number or the message: those go to Telegram only.
  console.log(JSON.stringify({
    type: 'callback_request',
    bookingId: hasBooking ? bookingId : null,
    timestamp: new Date().toISOString()
  }));

  return jsonResponse({ ok: true }, 200, cors);
}


/* ============================================================
  Send message to telegram chat
============================================================ */

async function sendTelegram(env, text) {
  const url = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: env.CHAT_ID,
      text
    })
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Telegram ${res.status}: ${body}`);
  }
}


/* ============================================================
   Helpers
============================================================ */
const clientIp = request => request.headers.get('CF-Connecting-IP') || 'unknown';
const tooMany = cors => jsonResponse({ error: 'Too many requests' }, 429, cors);
// The terminal ends up in a Telegram topic name: a terminal code or nothing.
const cleanTerminal = terminal => /^T\d$/.test(terminal) ? terminal : null;

// Arrival and dispatch: the caller is not flooding us, and the booking is live.
async function passengerNoticeRefusal(request, env, cors, bookingId) {
  if (await overLimit(env, 'ip', clientIp(request))) return tooMany(cors);
  return bookingRefusal(request, env, cors, String(bookingId));
}

/* ============================================================
   Rate limits — [most allowed, per this many ms], counted in D1 so
   every isolate shares them. Sized so that a passenger, or a few
   behind one airport Wi-Fi address, never meets one.
============================================================ */
const MINUTE = 60 * 1000;
const LIMITS = {
  guess: [20, 10 * MINUTE],    // booking ids that turned out wrong or finished, per address
  chat: [20, 5 * MINUTE],      // chat messages in one conversation
  ip: [120, 10 * MINUTE],      // chat messages and notifications, per address
  notify: [3, 10 * MINUTE],    // the same arrival or dispatch notice for one booking
  callback: [5, 10 * MINUTE]   // callback requests, per address
};

// Count `add` more of this kind against `id`, and say whether that is over the
// limit; add 0 only looks. A limit that cannot be counted (D1 down, table not
// created yet) lets the request through: it guards against abuse, and must not
// be the thing that stops a passenger reaching the office.
async function overLimit(env, kind, id, add = 1) {
  const [max, windowMs] = LIMITS[kind];
  const now = Date.now();
  try {
    // ponytail: old rows are swept now and then; a cron would be tidier if this table ever matters.
    if (Math.random() < 0.01) {
      await env.DB.prepare('DELETE FROM rate_limits WHERE windowStart < ?').bind(now - 24 * 60 * MINUTE).run();
    }
    const row = await env.DB.prepare(
      `INSERT INTO rate_limits (key, windowStart, count) VALUES (?1, ?2, ?3)
       ON CONFLICT(key) DO UPDATE SET
         count = CASE WHEN windowStart <= ?4 THEN ?3 ELSE count + ?3 END,
         windowStart = CASE WHEN windowStart <= ?4 THEN ?2 ELSE windowStart END
       RETURNING count`
    ).bind(`${kind}:${id}`, now, add, now - windowMs).first();
    return row.count > max;
  } catch (error) {
    console.error('Rate limit not counted:', error.message);
    return false;
  }
}

function corsHeaders(origin) {
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400'
  };
  if (ALLOWED_ORIGINS.includes(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Vary'] = 'Origin';
  }
  return headers;
}

/* ============================================================
   Autocab "ghost" API (undocumented — the one the management
   portal itself uses). Log in with a normal Autocab user, get back
   a token plus the per-company API host, then send the token as
   Authentication-Token. Autocab can change any of this without
   notice, so callers must treat failures as routine.

   The session lives in the settings table because isolates share
   no memory: one login serves every isolate until Autocab rejects
   the token, then ghostFetch logs in again once and retries.
============================================================ */
const GHOST_SESSION_KEY = 'ghost:session';
const GHOST_COMPANY_ID = '3162';

// The worker's own Autocab user, or a chat pool user: each has its own session.
// The session is stored under its username, so changing AUTOCAB_USERNAME
// signs in as the new user at once instead of reusing the old user's token.
function ghostAccount(env, chatUser) {
  const username = chatUser || env.AUTOCAB_USERNAME;
  const password = chatUser ? env.AUTOCAB_CHAT_PASSWORD : env.AUTOCAB_PASSWORD;
  return { username, password, key: `${GHOST_SESSION_KEY}:${username}` };
}

// A logged-in user's own id: the `aud` claim of the token.
const ghostUserId = token => Number(JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).aud);

async function ghostLogin(env, chatUser) {
  const account = ghostAccount(env, chatUser);
  const res = await fetch('https://portal.autocab365.com/api/v1/login/authenticate', {
    method: 'POST',
    headers: {
      'Accept': 'application/json, text/plain, */*',
      'Content-Type': 'text/plain',
      'User-Agent': 'Mozilla/5.0',
      'companyid': GHOST_COMPANY_ID,
      'username': account.username,
      'password': account.password
    }
  });
  if (!res.ok) throw new Error(`Ghost login failed: ${res.status}`);
  const data = await res.json();
  const session = { token: data.token, url: data.url.replace(/\/+$/, '') };
  await env.DB.prepare(`INSERT INTO settings (key, value, updatedAt) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updatedAt = excluded.updatedAt`)
    .bind(account.key, JSON.stringify(session), Date.now()).run();
  if (chatUser) {
    // A reply names its pool user by Autocab id, and only a login tells us that id.
    await env.DB.prepare(`INSERT INTO chat_bots (username, lastUsed, userId) VALUES (?, 0, ?)
      ON CONFLICT(username) DO UPDATE SET userId = excluded.userId`)
      .bind(chatUser, ghostUserId(session.token)).run();
  }
  return session;
}

async function ghostFetch(env, path, init = {}, chatUser) {
  const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?')
    .bind(ghostAccount(env, chatUser).key).first();
  // {me} in a path is the logged-in user's own id.
  const call = session => fetch(session.url + path.replace('{me}', () => ghostUserId(session.token)), {
    ...init,
    headers: {
      'Accept': 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'Mozilla/5.0',
      'Authentication-Token': session.token
    }
  });
  const res = await call(row ? JSON.parse(row.value) : await ghostLogin(env, chatUser));
  // A stored token Autocab no longer accepts: log in afresh and retry once.
  if (row && (res.status === 401 || res.status === 403)) return call(await ghostLogin(env, chatUser));
  return res;
}

// Who is signed in to Autocab right now: sessions in the operator report
// with status "Open" (no logout yet). This counts every Autocab app, so a
// management-portal login shows up alongside dispatchers.
async function loggedInOperators(env) {
  const now = Date.now();
  const body = JSON.stringify({
    // 24h back so a shift that started before midnight is still in range.
    From: new Date(now - 24 * 60 * 60 * 1000).toISOString(),
    To: new Date(now).toISOString(),
    UserId: null
  });
  const latest = new Map(); // operator -> most recent login
  // ponytail: 10 pages x 100 (Autocab's max page size) = 1000 sessions a day;
  // raise the cap if the office ever outgrows that.
  for (let page = 1; page <= 10; page++) {
    const res = await ghostFetch(env,
      `/api/ghost/v1/operatortotalsreport?pageno=${page}&pagesize=100`, { method: 'POST', body });
    if (!res.ok) throw new Error(`Operator report failed: ${res.status}`);
    const rows = await res.json();
    for (const r of rows) {
      if (r.status === 'Open' && !(latest.get(r.operator) > r.login)) latest.set(r.operator, r.login);
    }
    if (rows.length < 100) break;
  }
  return [...latest].map(([operator, login]) => ({ operator, login }));
}

// Send an Autocab operator message (what F11 → F1 does in Booking & Dispatch)
// from the worker's own Autocab user, or from chatUser when given. Returns the
// usernames it was sent to; names Autocab does not know are dropped.
async function messageOperators(env, message, usernames, chatUser) {
  return sendOperatorMessage(env, message, await operatorRecipients(env, usernames), chatUser);
}

// The Autocab users behind these usernames, as { id, username }.
async function operatorRecipients(env, usernames) {
  const res = await ghostFetch(env, '/api/ghostcompanion/v1/users');
  if (!res.ok) throw new Error(`User list failed: ${res.status}`);
  const wanted = new Set(usernames.map(name => name.toLowerCase()));
  // The user list carries staff personal details: use id and username only,
  // and never log or return the rows. Users with operator messages switched
  // off in Autocab are left out.
  return (await res.json())
    .filter(user => wanted.has(user.username.toLowerCase()) && user.receiveOperatorMessage !== false)
    .map(user => ({ id: user.id, username: user.username }));
}

async function sendOperatorMessage(env, message, recipients, chatUser) {
  // Autocab refuses a message with more than 10 recipients, so they go in tens.
  for (let i = 0; i < recipients.length; i += 10) {
    const sent = await ghostFetch(env, '/api/ghostcompanion/v1/users/{me}/messages', {
      method: 'POST',
      body: JSON.stringify({ message, recipientIds: recipients.slice(i, i + 10).map(user => user.id), sentToAll: false })
    }, chatUser);
    // Autocab's own words go to the log only: the next refusal explains itself.
    if (!sent.ok) {
      console.error('Autocab refused an operator message:', (await sent.text().catch(() => '')).slice(0, 300));
      throw new Error(`Operator message failed: ${sent.status}`);
    }
  }
  return recipients.map(user => user.username);
}

/* ============================================================
   Autocab chat pool — operators answer passengers with Autocab's
   own Reply button.
   An Autocab reply names only its recipient, never the message it
   answers. So each conversation borrows its own Autocab user from a
   small pool (AUTOCAB_CHAT_USERS): the passenger's messages are sent
   from that user, and a reply addressed to that user belongs to that
   conversation. autocab-listener.mjs holds the socket the replies
   arrive on (a Worker cannot) and posts each one here.

   The pool is small, so its users are reused, and then a reply to one
   could be answering a message it sent for an earlier passenger: an
   old popup still on screen looks the same to us as a new one.
   Operators only ever click Reply, so nothing in the reply can tell
   the two apart. Instead a pool user is not given to a new passenger
   until its last one's booking is finished in Autocab and it has been
   quiet for an hour (claimChatBot): the only popups left from before
   are about a completed job, which nobody answers.
   ponytail: that makes a wrong delivery very unlikely, not impossible
   (someone answering a finished job's popup an hour on reaches the
   account's new passenger). Certainty would need the reply to name its
   conversation, which is typing the operators will not do.
============================================================ */
const CHAT_BOT_IDLE_MS = 60 * 60 * 1000;

const chatPool = env => (env.AUTOCAB_CHAT_USERS || '').split(',').map(name => name.trim()).filter(Boolean);

// The pool user for this conversation: the one it already has, else one never
// used, else the one quiet longest whose last passenger is done with (quiet
// over an hour, and the booking finished). Null when all are busy. Each claim
// is one UPDATE, so two conversations cannot take the same user.
async function claimChatBot(env, convKey) {
  const pool = chatPool(env);
  if (!pool.length) return null;
  const now = Date.now();
  await env.DB.prepare(
    `INSERT OR IGNORE INTO chat_bots (username, lastUsed) VALUES ${pool.map(() => '(?, 0)').join(', ')}`
  ).bind(...pool).run();
  const names = pool.map((_, i) => `?${i + 3}`).join(', ');
  const mine = await env.DB.prepare(
    `UPDATE chat_bots SET
       assignedAt = CASE WHEN convKey IS ?1 THEN assignedAt ELSE ?2 END,
       convKey = ?1, lastUsed = ?2
     WHERE username = (
       SELECT username FROM chat_bots
       WHERE username IN (${names}) AND (convKey IS ?1 OR convKey IS NULL)
       ORDER BY (convKey IS ?1) DESC LIMIT 1)
     RETURNING username`
  ).bind(convKey, now, ...pool).first();
  if (mine) return mine.username;

  // Nobody free: take over from a passenger who is done with. The UPDATE
  // names the conversation it expects to replace, so a user that came back
  // to life, or was taken meanwhile, is left alone.
  const { results: idle } = await env.DB.prepare(
    `SELECT username, convKey FROM chat_bots
     WHERE username IN (${pool.map(() => '?').join(', ')}) AND lastUsed < ? ORDER BY lastUsed`
  ).bind(...pool, now - CHAT_BOT_IDLE_MS).all();
  for (const candidate of idle) {
    // A guest has no booking to finish: the quiet hour is all there is.
    const bookingId = candidate.convKey.match(/^booking:(\d{8})/)?.[1];
    if (bookingId && ![404, 410].includes((await checkBooking(env, null, bookingId)).code)) continue;
    const taken = await env.DB.prepare(
      `UPDATE chat_bots SET convKey = ?1, assignedAt = ?2, lastUsed = ?2
       WHERE username = ?3 AND convKey = ?4 AND lastUsed < ?5 RETURNING username`
    ).bind(convKey, now, candidate.username, candidate.convKey, now - CHAT_BOT_IDLE_MS).first();
    if (taken) return taken.username;
  }
  return null;
}

// The pool's Autocab user ids, which is how a reply names its recipient.
// Only a login reveals one, so a pool user never used yet is logged in now.
async function chatBotIds(env) {
  for (const username of chatPool(env)) {
    const known = await env.DB.prepare('SELECT userId FROM chat_bots WHERE username = ?').bind(username).first();
    if (!known?.userId) {
      await ghostLogin(env, username).catch(error => console.error('A chat pool user could not log in:', error.message));
    }
  }
  const { results } = await env.DB.prepare('SELECT userId FROM chat_bots WHERE userId IS NOT NULL').all();
  return results.map(row => row.userId);
}

const LISTENER_USER_KEY = 'listener:username';

// For autocab-listener.mjs, which presents LISTENER_KEY: a key of its own, so
// the machine running it holds nothing that opens the operator routes. Until
// LISTENER_KEY is set it is ADMIN_KEY, as before. Fails closed without either:
// anyone who could post here could put words in an operator's mouth.
async function handleAutocabChat(request, env, cors) {
  const key = env.LISTENER_KEY || env.ADMIN_KEY;
  if (!key || request.headers.get('Authorization') !== `Bearer ${key}`) {
    return jsonResponse({ error: 'Forbidden' }, 403, cors);
  }
  try {
    if (request.method === 'GET') {
      // The listener says which Autocab user it signs in as, so that user is
      // never alerted as if it were an operator.
      const listener = new URL(request.url).searchParams.get('listener');
      if (listener) {
        await env.DB.prepare(`INSERT INTO settings (key, value, updatedAt) VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updatedAt = excluded.updatedAt`)
          .bind(LISTENER_USER_KEY, listener, Date.now()).run();
      }
      return jsonResponse({ userIds: await chatBotIds(env) }, 200, cors);
    }

    // One operator message, as Autocab gave it.
    const m = await request.json().catch(() => null);
    const sent = Date.parse(m?.sentTime);
    if (!Number.isSafeInteger(m?.id) || !Number.isSafeInteger(m.recipientId) || !Number.isSafeInteger(m.senderId) ||
      typeof m.message !== 'string' || !m.message.trim() || Number.isNaN(sent)) {
      return jsonResponse({ error: 'Need id, senderId, recipientId, message and sentTime' }, 400, cors);
    }
    const text = m.message.trim();
    const now = Date.now();
    // Stored in the conversation its pool user holds, and only when its sender
    // is someone that conversation was sent to (chat_audience). Not when it was
    // sent before the user was given that conversation (an old reply found in
    // history; a minute's grace for the two clocks). The unique index on
    // autocabId makes a repeat a no-op, so the listener may send the same reply
    // again and again.
    const insert = `INSERT OR IGNORE INTO messages (threadId, source, fromUser, text, timestamp, autocabId, senderId)`;
    const stored = await env.DB.prepare(
      `${insert} SELECT t.threadId, 'op', 'operator', ?, ?, ?, ?
       FROM chat_bots b JOIN threads t ON t.convKey = b.convKey
       JOIN chat_audience a ON a.convKey = b.convKey AND a.userId = ?
       WHERE b.userId = ? AND b.assignedAt <= ?
       RETURNING threadId`
    ).bind(text, now, m.id, m.senderId, m.senderId, m.recipientId, sent + 60000).first();
    if (stored) {
      // Show it in the Telegram topic too, so nobody there answers a second time.
      await sendMessageToTopic(env, stored.threadId, `↩️ Autocab reply: ${text}`)
        .catch(error => console.error('Telegram copy of Autocab reply failed:', error));
    } else {
      // A reply to a pool user that reached nobody is kept under thread 0,
      // which no passenger's history reads. Keeping its Autocab id is what
      // makes the decision final and stops it being reported at every replay;
      // a reply already stored, delivered or not, is ignored here.
      const unrouted = await env.DB.prepare(
        `${insert} SELECT 0, 'unrouted', 'operator', ?, ?, ?, ?
         WHERE EXISTS (SELECT 1 FROM chat_bots WHERE userId = ?) RETURNING id`
      ).bind(text, now, m.id, m.senderId, m.recipientId).first();
      if (unrouted) await reportUnrouted(env, m, text, now - sent < 15 * MINUTE);
    }
    // The id comes back so the listener knows which message this answer is for.
    return jsonResponse({ id: m.id, stored: Boolean(stored) }, 200, cors);
  } catch (error) {
    console.error('Autocab chat request failed:', error);
    return jsonResponse({ error: error.message }, 502, cors);
  }
}

// An Autocab reply that belongs to no open chat (written before its pool user
// moved on, or by someone the passenger's messages never went to) was shown to
// nobody. Say so where people will see it: in Telegram, in the topic of
// the conversation its pool user holds now (the likeliest one; an operator can
// retype it there) or else the group itself, and, unless the reply is an old
// one found in history, in Autocab to whoever wrote it.
async function reportUnrouted(env, m, text, recent) {
  const likely = await env.DB.prepare(
    `SELECT t.threadId FROM chat_bots b JOIN threads t ON t.convKey = b.convKey WHERE b.userId = ?`
  ).bind(m.recipientId).first();
  const who = await env.DB.prepare('SELECT username FROM chat_audience WHERE userId = ? LIMIT 1').bind(m.senderId).first();
  const flag = `⚠️ Autocab reply from ${who?.username || 'an operator'} was NOT shown to any passenger ` +
    `(it answers a chat that is no longer open):\n${text}`;
  const general = () => sendTelegram(env, flag);
  await (likely
    ? sendMessageToTopic(env, likely.threadId, `${flag}\n\nIf it was for this passenger, send it here.`).catch(general)
    : general()
  ).catch(error => console.error('Telegram notice of an unrouted Autocab reply failed:', error));
  if (recent && env.AUTOCAB_USERNAME) {
    await sendOperatorMessage(env,
      '⚠️ Your last reply was NOT sent: that passenger\'s chat is no longer open here. ' +
      'If it still matters, answer in their Telegram topic.', [{ id: m.senderId }]
    ).catch(error => console.error('Autocab notice of an unrouted reply failed:', error));
  }
}

// GET lists who is online; POST { message, usernames } messages those operators.
// Staff names are not public: fail closed unless the caller presents ADMIN_KEY.
async function handleOperators(request, env, cors) {
  if (!env.ADMIN_KEY || request.headers.get('Authorization') !== `Bearer ${env.ADMIN_KEY}`) {
    return jsonResponse({ error: 'Forbidden' }, 403, cors);
  }
  if (!env.AUTOCAB_USERNAME || !env.AUTOCAB_PASSWORD) {
    return jsonResponse({ error: 'Server not configured' }, 500, cors);
  }
  try {
    if (request.method === 'GET') {
      return jsonResponse({ operators: await loggedInOperators(env) }, 200, cors);
    }
    const { message, usernames } = await request.json().catch(() => ({}));
    if (typeof message !== 'string' || !message.trim() || message.length > 500 ||
      !Array.isArray(usernames) || !usernames.length || usernames.some(name => typeof name !== 'string')) {
      return jsonResponse({ error: 'Need message (max 500 chars) and usernames' }, 400, cors);
    }
    return jsonResponse({ sentTo: await messageOperators(env, message.trim(), usernames) }, 200, cors);
  } catch (error) {
    console.error('Operators request failed:', error);
    // The message carries only an upstream status code, and the caller is an admin.
    return jsonResponse({ error: error.message }, 502, cors);
  }
}

function jsonResponse(data, status, cors) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      ...cors
    }
  });
}

// Per-booking topic deduplication. The mapping in D1 is the source of truth:
// without it, /api/arrived and /api/dispatch each call createForumTopic and
// the operator ends up with two topics per passenger.
//
// Topic naming: dispatch fires before the passenger picks a terminal, so the
// topic is often created as "BK X · Unknown". Once the terminal is known
// (via /api/arrived or any /api/chat/send), we rename the topic so the
// operator's sidebar shows "BK X · T2" instead.
/* Resolve a conversation identity from request params. A real 8-digit
   booking ID takes precedence; otherwise we accept an opaque guest token
   (generated and persisted client-side) so passengers without a booking
   can still chat. Returns null if neither is valid. */
function resolveConversation(bookingId, guestId) {
  // guestId is the browser's own random id (app.js keeps it in localStorage).
  // It becomes part of a conversation key and a Telegram topic name, so keep it
  // to a strict opaque-token shape — never arbitrary text.
  const browser = /^[A-Za-z0-9-]{8,64}$/.test(String(guestId ?? '')) ? String(guestId) : null;
  if (bookingId != null && bookingId !== '') {
    if (!/^\d{8}$/.test(String(bookingId))) return null;
    // A booking's chat belongs to the browser that started it: a booking id is
    // easy to come by, so on its own it must not open someone else's
    // conversation. Without a browser id (an arrival or dispatch notice from an
    // old page) the key is the bare booking, which no browser can read.
    const key = browser ? `booking:${bookingId}:${browser}` : `booking:${bookingId}`;
    return { kind: 'booking', key, bookingId: String(bookingId), guestId: browser };
  }
  return browser && { kind: 'guest', key: `guest:${browser}`, guestId: browser };
}

// Every passenger -> Telegram message goes through here. Operators delete
// topics once a job is done, which leaves a D1 row pointing at a topic that
// no longer exists: Telegram answers "message thread not found" and that
// conversation 502s forever. Drop the stale mapping and retry once, so the
// message simply opens a fresh topic.
//
// Messages from the deleted topic stay in `messages` under the dead
// threadId and drop out of the passenger's history, which matches what the
// operator did by deleting the topic.
async function sendToConversation(env, conv, terminal, text) {
  const threadId = await getOrCreateThread(env, conv, terminal);
  try {
    await sendMessageToTopic(env, threadId, text);
    return threadId;
  } catch (err) {
    if (!/message thread not found/i.test(String(err.message))) throw err;
  }

  await env.DB.prepare('DELETE FROM threads WHERE convKey = ?').bind(conv.key).run();
  const fresh = await getOrCreateThread(env, conv, terminal);
  await sendMessageToTopic(env, fresh, text);
  return fresh;
}

// Conversation → Telegram topic deduplication. The mapping in D1 is the
// source of truth: without it, repeat calls would each call createForumTopic
// and the operator would end up with two topics per passenger/guest.
//
// Booking topics are created before the terminal is known ("BK X · Unknown")
// and renamed once it is. Guest topics keep their name for life.
async function getOrCreateThread(env, conv, terminal) {
  const desiredName = conv.kind === 'booking'
    ? topicName(conv.bookingId, terminal)
    : guestTopicName(conv.guestId);

  let thread = await env.DB.prepare(
    'SELECT threadId, name FROM threads WHERE convKey = ?'
  ).bind(conv.key).first();

  if (!thread) {
    const topic = await createForumTopic(env, desiredName);
    await env.DB.prepare(
      `INSERT INTO threads (threadId, convKey, name) VALUES (?, ?, ?)
       ON CONFLICT(convKey) DO NOTHING`
    ).bind(topic.message_thread_id, conv.key, desiredName).run();

    // Use the persisted mapping if another request inserted first, so all
    // messages go to the same topic even when first requests overlap.
    thread = await env.DB.prepare(
      'SELECT threadId, name FROM threads WHERE convKey = ?'
    ).bind(conv.key).first();
  }

  // Never replace a known terminal with "Unknown" on a later dispatch.
  if (conv.kind === 'booking' && terminal && thread.name !== desiredName) {
    const renamed = await editForumTopicName(env, thread.threadId, desiredName);
    if (renamed) {
      await env.DB.prepare('UPDATE threads SET name = ? WHERE threadId = ?')
        .bind(desiredName, thread.threadId).run();
    }
  }
  return thread.threadId;
}

function topicName(bookingId, terminal) {
  return `BK ${bookingId} · ${terminal || 'Unknown'}`;
}

// Guests have no booking, so the topic is labelled with a short slice of
// their opaque ID — enough for operators to tell guest threads apart.
function guestTopicName(guestId) {
  return `Guest ${String(guestId).slice(0, 8)}`;
}

async function editForumTopicName(env, threadId, name) {
  const res = await fetch(
    `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/editForumTopic`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: env.CHAT_ID,
        message_thread_id: threadId,
        name
      })
    }
  );
  if (!res.ok) {
    // Non-fatal: log and carry on with the stale title rather than block
    // the caller (which is usually serving a passenger request).
    console.error('editForumTopic failed:', await res.text());
  }
  return res.ok;
}

async function createForumTopic(env, name) {

  const res = await fetch(
    `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/createForumTopic`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        chat_id: env.CHAT_ID,
        name
      })
    }
  );

  const data = await res.json();

  if (!data.ok) {
    throw new Error(JSON.stringify(data));
  }

  return data.result;
}

async function sendMessageToTopic(env, threadId, text) {

  const res = await fetch(
    `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        chat_id: env.CHAT_ID,
        message_thread_id: threadId,
        text
      })
    }
  );

  if (!res.ok) {
    throw new Error(await res.text());
  }
}
