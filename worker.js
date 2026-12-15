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
     GET  /api/chat/messages?bookingId=…  → chat history for the browser
                            ?guestId=…     (guest conversations key on guestId)
     POST /api/telegram-webhook           → operator replies inbound from Telegram,
                                            stored as 'op' rows against the topic's
                                            thread. Guarded by TELEGRAM_WEBHOOK_SECRET;
                                            registered with setWebhook (step 7 below).
     GET  /api/operators/online           → operators signed in to Autocab right now.
                                            Needs "Authorization: Bearer <ADMIN_KEY>".
     POST /api/operators/message          → { message, usernames } sent as an Autocab
                                            operator message. Same ADMIN_KEY header.
     GET  /api/autocab/bots               → Autocab user ids of the chat pool.
     POST /api/autocab/reply              → { id, recipientId, message, sentTime }: an
                                            operator's Autocab reply to a pool user,
                                            stored in that passenger's chat. Both are
                                            for autocab-listener.mjs, same ADMIN_KEY header.
     anything else                        → 404

   ============================================================
   DATA MODEL (see schemas.sql)
   ============================================================
   threads    threadId (PK) · convKey (UNIQUE) · name

     convKey is 'booking:<8-digit-id>' or 'guest:<token>', built by
     resolveConversation() — the only key shape any query should use.
     threadId is Telegram's message_thread_id, the true passenger ↔ topic
     mapping; never parse booking ids out of message text.

     The UNIQUE index on convKey is what makes the ON CONFLICT insert in
     getOrCreateThread() safe, so two simultaneous first messages cannot
     leave two rows for one conversation.

   messages   id (PK) · threadId · source ('px'|'op') · fromUser
              ('passenger'|'operator') · text · timestamp (ms since epoch)

     plus autocabId, Autocab's message id on a reply that came from Autocab
     (UNIQUE, so the same reply is never stored twice).

     Written only through putChatMessage(). One row per message means no
     read-modify-write, so passenger and operator writes cannot trample
     each other the way they could in KV. Read back by handleChatMessages(),
     which maps fromUser → `from` for the frontend.

   chat_bots  username (PK) · userId · convKey · assignedAt · lastUsed
              the Autocab chat pool: see "Autocab chat pool" below.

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
      missing tables and indexes without deleting existing data. A database
      from before Autocab replies needs this once first, as IF NOT EXISTS
      cannot add a column:
        wrangler d1 execute chat-db --remote --command "ALTER TABLE messages ADD COLUMN autocabId INTEGER"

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
      return handleBookingLookup(bookingMatch[1], env, cors);
    }

    // POST /api/callback
    if (request.method === 'POST' && url.pathname === '/api/callback') {
      return handleCallback(request, env, cors);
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

  // A marshal tapped a location button in the "Location" topic. Button taps
  // arrive as callback_query (not a message), so handle them before the
  // passenger-reply logic below.
  if (update.callback_query) {
    return handleMarshalCallback(update.callback_query, env, cors);
  }

  const message = update.message || update.edited_message;

  if (!message || message.from?.is_bot) {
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

  await putChatMessage(env, threadId, timestamp, 'op', {
    from: 'operator',
    text: message.text,
    timestamp
  });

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

  const { bookingId, guestId, terminal, message } = body || {};

  const conv = resolveConversation(bookingId, guestId);
  if (!conv) {
    return jsonResponse({ error: 'Invalid conversation' }, 400, cors);
  }
  if (!message || !String(message).trim()) {
    return jsonResponse({ error: 'Message is required' }, 400, cors);
  }

  const trimmed = String(message).trim();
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
    const pool = chatPool(env).map(name => name.toLowerCase());
    // The pool users show as signed in too; they are not operators.
    const online = (await loggedInOperators(env)).map(o => o.operator)
      .filter(name => !pool.includes(name.toLowerCase()));
    const bot = online.length ? await claimChatBot(env, conv.key) : null;
    if (bot) {
      try {
        await messageOperators(env, message, online, bot);
        return;
      } catch (error) {
        console.error('Chat pool user could not send, alerting instead:', error);
      }
    }
    await messageOperators(env, `${message} (reply in Telegram)`, online);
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

  if (!conv) {
    return jsonResponse({ error: 'Invalid conversation' }, 400, cors);
  }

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
async function handleBookingLookup(bookingId, env, cors) {
  if (!env.AUTOCAB_KEY) {
    console.error('AUTOCAB_KEY secret not set');
    return jsonResponse({ error: 'Service not configured' }, 500, cors);
  }

  try {
    // 1. Check to see if the job is Completed or Cancelled before getting the tracking link
    const bookingStatusRes = await fetch(
      `https://autocab-api.azure-api.net/booking/v1/booking/${bookingId}`,
      { headers: { 'Ocp-Apim-Subscription-Key': env.AUTOCAB_KEY } }
    );

    if (bookingStatusRes.status === 404) {
      return jsonResponse({ error: 'Booking not found' }, 404, cors);
    }
    if (!bookingStatusRes.ok) {
      return jsonResponse({ error: 'Upstream error' }, 502, cors);
    }

    const bookingStatus = await bookingStatusRes.json();

    // If Autocab has archived this booking (completed, cancelled, etc.),
    // there's no live driver to track. Tell the frontend so it can ask
    // the customer to call us. 410 Gone is the semantically-correct
    // status for "this resource existed but no longer does."
    if (bookingStatus.archivedBooking) {
      return jsonResponse({ error: 'Booking is no longer active' }, 410, cors);
    }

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

  const { bookingId, terminal } = body || {};

  // bookingId must be a real 8-digit ID — browse-mode "arrivals" are
  // walkthrough exploration, not actual passengers, so the frontend
  // shouldn't be calling this endpoint without one.
  if (!/^\d{8}$/.test(String(bookingId || ''))) {
    return jsonResponse({ error: 'Invalid booking ID' }, 400, cors);
  }

  // Forward to Telegram so the office sees the passenger is waiting.
  if (env.TELEGRAM_BOT_TOKEN && env.CHAT_ID) {
    try {
      await sendToConversation(
        env,
        bookingConversation(bookingId),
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

  const { bookingId, terminal } = body || {};

  if (!/^\d{8}$/.test(String(bookingId || ''))) {
    return jsonResponse({ error: 'Invalid booking ID' }, 400, cors);
  }

  if (env.TELEGRAM_BOT_TOKEN && env.CHAT_ID) {
    try {
      await sendToConversation(
        env,
        bookingConversation(bookingId),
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
async function handleCallback(request, env, cors) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: 'Invalid request' }, 400, cors);
  }

  const { bookingId, phone, message } = body || {};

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

  // Forward message to telegram chat
  if (env.TELEGRAM_BOT_TOKEN && env.CHAT_ID) {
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
      // Don't fail the request — we've still logged it.
    }
  }

  // Always log to Worker logs so the office can see it via `wrangler tail`
  console.log(JSON.stringify({
    type: 'callback_request',
    bookingId: hasBooking ? bookingId : null,
    phone,
    message: message || null,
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
  const res = await ghostFetch(env, '/api/ghostcompanion/v1/users');
  if (!res.ok) throw new Error(`User list failed: ${res.status}`);
  const wanted = new Set(usernames.map(name => name.toLowerCase()));
  // The user list carries staff personal details: use id and username only,
  // and never log or return the rows. Users with operator messages switched
  // off in Autocab are left out.
  const recipients = (await res.json())
    .filter(user => wanted.has(user.username.toLowerCase()) && user.receiveOperatorMessage !== false);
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
============================================================ */
const CHAT_BOT_IDLE_MS = 60 * 60 * 1000;

const chatPool = env => (env.AUTOCAB_CHAT_USERS || '').split(',').map(name => name.trim()).filter(Boolean);

// The pool user for this conversation: the one it already has, else one never
// used, else the one quiet longest if that is over an hour. Null when all
// are busy. One UPDATE, so two conversations cannot take the same user.
// ponytail: an operator answering a reused user's OLD message reaches its new
// passenger. A bigger pool or a longer CHAT_BOT_IDLE_MS makes that rarer.
async function claimChatBot(env, convKey) {
  const pool = chatPool(env);
  if (!pool.length) return null;
  const now = Date.now();
  await env.DB.prepare(
    `INSERT OR IGNORE INTO chat_bots (username, lastUsed) VALUES ${pool.map(() => '(?, 0)').join(', ')}`
  ).bind(...pool).run();
  const bot = await env.DB.prepare(
    `UPDATE chat_bots SET
       assignedAt = CASE WHEN convKey IS ?1 THEN assignedAt ELSE ?2 END,
       convKey = ?1, lastUsed = ?2
     WHERE username = (
       SELECT username FROM chat_bots
       WHERE username IN (${pool.map((_, i) => `?${i + 4}`).join(', ')})
         AND (convKey IS ?1 OR convKey IS NULL OR lastUsed < ?3)
       ORDER BY (convKey IS ?1) DESC, lastUsed LIMIT 1)
     RETURNING username`
  ).bind(convKey, now, now - CHAT_BOT_IDLE_MS, ...pool).first();
  return bot ? bot.username : null;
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

// For autocab-listener.mjs. Fails closed without ADMIN_KEY: anyone who could
// post here could put words in an operator's mouth.
async function handleAutocabChat(request, env, cors) {
  if (!env.ADMIN_KEY || request.headers.get('Authorization') !== `Bearer ${env.ADMIN_KEY}`) {
    return jsonResponse({ error: 'Forbidden' }, 403, cors);
  }
  try {
    if (request.method === 'GET') return jsonResponse({ userIds: await chatBotIds(env) }, 200, cors);

    // One operator message, as Autocab gave it.
    const m = await request.json().catch(() => null);
    const sent = Date.parse(m?.sentTime);
    if (!Number.isSafeInteger(m?.id) || !Number.isSafeInteger(m.recipientId) ||
        typeof m.message !== 'string' || !m.message.trim() || Number.isNaN(sent)) {
      return jsonResponse({ error: 'Need id, recipientId, message and sentTime' }, 400, cors);
    }
    const text = m.message.trim();
    // Stored in the conversation its pool user holds, unless it was sent before
    // the user was given that conversation (an old reply found in history; a
    // minute's grace for the two clocks). The unique index on autocabId makes a
    // repeat a no-op, so the listener may send the same reply again and again.
    const stored = await env.DB.prepare(
      `INSERT OR IGNORE INTO messages (threadId, source, fromUser, text, timestamp, autocabId)
       SELECT t.threadId, 'op', 'operator', ?, ?, ?
       FROM chat_bots b JOIN threads t ON t.convKey = b.convKey
       WHERE b.userId = ? AND b.assignedAt <= ?
       RETURNING threadId`
    ).bind(text, Date.now(), m.id, m.recipientId, sent + 60000).first();
    if (stored) {
      // Show it in the Telegram topic too, so nobody there answers a second time.
      await sendMessageToTopic(env, stored.threadId, `↩️ Autocab reply: ${text}`)
        .catch(error => console.error('Telegram copy of Autocab reply failed:', error));
    }
    return jsonResponse({ stored: Boolean(stored) }, 200, cors);
  } catch (error) {
    console.error('Autocab chat request failed:', error);
    return jsonResponse({ error: error.message }, 502, cors);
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
  if (bookingId != null && bookingId !== '') {
    if (!/^\d{8}$/.test(String(bookingId))) return null;
    return { kind: 'booking', key: `booking:${bookingId}`, bookingId: String(bookingId) };
  }
  if (guestId != null && guestId !== '') {
    // This value becomes part of a conversation key and a Telegram topic name, so
    // keep it to a strict opaque-token shape — never arbitrary text.
    if (!/^[A-Za-z0-9-]{8,64}$/.test(String(guestId))) return null;
    return { kind: 'guest', key: `guest:${guestId}`, guestId: String(guestId) };
  }
  return null;
}

// Booking-keyed conversation, for the arrival/dispatch callers that hold a
// booking ID rather than a resolved conversation.
function bookingConversation(bookingId) {
  return { kind: 'booking', key: `booking:${bookingId}`, bookingId: String(bookingId) };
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
