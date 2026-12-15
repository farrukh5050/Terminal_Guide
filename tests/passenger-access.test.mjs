import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker.js';

// Stands in for Autocab's booking API and Telegram: nothing here can reach either.
// A booking id starting 404 does not exist, one starting 410 has finished, any other is live.
// The worker remembers a booking's status for two minutes, so each test uses ids of its own.
function setup(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(readFileSync(new URL('../schemas.sql', import.meta.url), 'utf8'));
  const env = {
    AUTOCAB_KEY: 'key', TELEGRAM_BOT_TOKEN: 'test-token', CHAT_ID: '-100123', TELEGRAM_WEBHOOK_SECRET: 'test-secret',
    DB: { prepare(sql) {
      const statement = db.prepare(sql);
      return { bind: (...params) => ({
        async run() { return statement.run(...params); },
        async first() { return statement.get(...params) ?? null; },
        async all() { return { results: statement.all(...params) }; }
      }) };
    } }
  };
  const autocab = [], telegram = [];
  let topics = 9000;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const booking = url.match(/\/booking\/v1\/booking\/(\d+)$/);
    if (booking) {
      autocab.push(booking[1]);
      if (booking[1].startsWith('404')) return new Response('', { status: 404 });
      return Response.json(booking[1].startsWith('410') ? { archivedBooking: { reason: 'Completed' } } : {});
    }
    if (url.includes('/trackingLink/')) return Response.json({ url: 'https://track.test/live' });
    assert.ok(url.startsWith('https://api.telegram.org/'), `unexpected request: ${url}`);
    if (url.endsWith('/createForumTopic')) return Response.json({ ok: true, result: { message_thread_id: ++topics } });
    const { message_thread_id: thread, text } = JSON.parse(options.body);
    if (url.endsWith('/sendMessage')) telegram.push({ thread, text });
    return Response.json({ ok: true, result: {} });
  });
  t.mock.method(console, 'log', () => {});

  const call = (path, body, ip = '198.51.100.1', headers = {}) => worker.fetch(new Request(`https://test${path}`, {
    method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), headers: { 'CF-Connecting-IP': ip, ...headers }
  }), env);
  const status = async (...args) => (await call(...args)).status;
  const history = async (guestId, bookingId) => {
    const res = await call(`/api/chat/messages?guestId=${guestId}${bookingId ? `&bookingId=${bookingId}` : ''}`);
    return res.ok ? (await res.json()).messages.map(m => m.text) : res.status;
  };
  const webhook = update => call('/api/telegram-webhook', update, undefined, { 'X-Telegram-Bot-Api-Secret-Token': 'test-secret' });
  return { db, autocab, telegram, call, status, history, webhook };
}

const A = 'browser-aaaaaaaa', B = 'browser-bbbbbbbb';

test('a booking id alone opens everything for a live booking, and nothing for an unknown or finished one', async t => {
  const { autocab, telegram, call, status, history } = setup(t);

  const found = await call('/api/booking/20000001');
  assert.equal(found.status, 200);
  assert.deepEqual(await found.json(), {
    valid: true, bookingId: '20000001', passengerName: '', terminal: null,
    driver: { status: 'pending', message: 'Driver will be dispatched soon' }, trackingUrl: 'https://track.test/live'
  });
  assert.equal(await status('/api/dispatch', { bookingId: '20000001', guestId: A }), 200);
  assert.equal(await status('/api/arrived', { bookingId: '20000001', guestId: A, terminal: 'T2' }), 200);
  assert.equal(await status('/api/chat/send', { bookingId: '20000001', guestId: A, terminal: 'T2', message: 'Where is my driver?' }), 200);
  assert.equal(await status('/api/callback', { bookingId: '20000001', phone: '07700 900123' }), 200);
  assert.equal(await status('/api/callback', { message: 'No booking yet, please call' }), 200); // browse mode
  for (let poll = 0; poll < 10; poll++) assert.deepEqual(await history(A, '20000001'), ['Where is my driver?']);
  // All of that asked Autocab about the booking once.
  assert.deepEqual(autocab, ['20000001']);
  assert.equal(telegram.length, 5);

  for (const [bookingId, refused] of [['40400001', 404], ['41000001', 410]]) {
    assert.equal(await status(`/api/booking/${bookingId}`), refused);
    assert.equal(await status('/api/dispatch', { bookingId, guestId: A }), refused);
    assert.equal(await status('/api/arrived', { bookingId, guestId: A }), refused);
    assert.equal(await status('/api/chat/send', { bookingId, guestId: A, message: 'Hello' }), refused);
    assert.equal(await status('/api/callback', { bookingId, phone: '07700 900123' }), refused);
    assert.equal(await history(A, bookingId), refused);
  }
  assert.equal(await status('/api/booking/1234'), 404); // not a booking id at all
  assert.equal(telegram.length, 5);
});

test('guest chat works, and one browser cannot read the chat another browser has under the same booking', async t => {
  const { db, telegram, status, history, webhook } = setup(t);
  const operatorSays = (thread, text) => webhook({ update_id: thread, message: { chat: { id: -100123 }, message_thread_id: thread, text } });

  assert.equal(await status('/api/chat/send', { guestId: A, message: 'Do you go to Leeds?' }), 200);
  await operatorSays(telegram[0].thread, 'We do');
  assert.deepEqual(await history(A), ['Do you go to Leeds?', 'We do']);
  assert.deepEqual(await history(B), []);

  assert.equal(await status('/api/chat/send', { bookingId: '20000002', guestId: A, message: 'I am at arrivals' }), 200);
  await operatorSays(telegram[1].thread, 'Driver is two minutes away');
  assert.deepEqual(await history(A, '20000002'), ['I am at arrivals', 'Driver is two minutes away']);

  // Someone else types the same booking id: an empty chat of their own, in its own topic.
  assert.deepEqual(await history(B, '20000002'), []);
  assert.equal(await status('/api/chat/send', { bookingId: '20000002', guestId: B, message: 'Where is he?' }), 200);
  assert.notEqual(telegram[2].thread, telegram[1].thread);
  await operatorSays(telegram[2].thread, 'Who is this?');
  assert.deepEqual(await history(B, '20000002'), ['Where is he?', 'Who is this?']);
  assert.deepEqual(await history(A, '20000002'), ['I am at arrivals', 'Driver is two minutes away']);

  // A booking id with no browser id reads and writes no chat.
  assert.equal(await status('/api/chat/messages?bookingId=20000002'), 400);
  assert.equal(await status('/api/chat/send', { bookingId: '20000002', message: 'Hello' }), 400);
  assert.equal(await status('/api/chat/send', { bookingId: '20000002', guestId: 'short', message: 'Hello' }), 400);

  // A conversation from before browsers had ids stays in the database, and no browser is shown it.
  db.exec(`INSERT INTO threads (threadId, convKey, name) VALUES (77, 'booking:20000003', 'BK 20000003 · T2');
           INSERT INTO messages (threadId, source, fromUser, text, timestamp) VALUES (77, 'px', 'passenger', 'An old message', 1)`);
  assert.deepEqual(await history(A, '20000003'), []);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE threadId = 77').get().n, 1);
});

test('rate limits stop a flood, repeated notices and booking guessing, and leave ordinary use alone', async t => {
  const { db, telegram, status } = setup(t);

  // One conversation: 20 messages in five minutes, then no more. Others carry on.
  for (let i = 0; i < 20; i++) assert.equal(await status('/api/chat/send', { guestId: A, message: `Message ${i}` }), 200);
  assert.equal(await status('/api/chat/send', { guestId: A, message: 'One too many' }), 429);
  assert.equal(await status('/api/chat/send', { guestId: B, message: 'Someone else on the same Wi-Fi' }), 200);
  assert.equal(telegram.length, 21);

  // The passenger reloads and confirms again and again: every time succeeds, the office hears three times.
  for (let i = 0; i < 6; i++) assert.equal(await status('/api/dispatch', { bookingId: '20000004', guestId: A }), 200);
  assert.equal(telegram.filter(m => m.text.includes('DISPATCH CAR')).length, 3);

  // Trying ids until one works: after 20 misses in ten minutes that address gets no more answers.
  const guesser = '203.0.113.9';
  assert.equal(await status('/api/booking/40400002', null, guesser), 404);
  assert.equal(await status('/api/booking/20000005', null, guesser), 200); // a mistyped id, then the right one
  for (let i = 0; i < 20; i++) assert.equal(await status(`/api/booking/404001${String(i).padStart(2, '0')}`, null, guesser), 404);
  assert.equal(await status('/api/booking/20000006', null, guesser), 429);
  assert.equal(await status('/api/chat/messages?bookingId=20000006&guestId=' + A, null, guesser), 429);
  assert.equal(await status('/api/booking/20000006', null, '203.0.113.10'), 200); // another address is not affected

  // Ten minutes on, the address is welcome again.
  db.exec(`UPDATE rate_limits SET windowStart = windowStart - ${11 * 60 * 1000}`);
  assert.equal(await status('/api/booking/20000007', null, guesser), 200);
  assert.equal(await status('/api/chat/send', { guestId: A, message: 'Later' }), 200);
});

test('Telegram replies count only from the operators\' group, in a passenger\'s topic, and once', async t => {
  const { db, telegram, status, history, webhook } = setup(t);

  assert.equal(await status('/api/chat/send', { guestId: A, message: 'Hello' }), 200);
  const thread = telegram[0].thread;
  const update = (update_id, message) => webhook({ update_id, message: { chat: { id: -100123 }, message_thread_id: thread, text: 'On his way', ...message } });

  assert.equal((await update(1, { chat: { id: -100999 }, text: 'From another group' })).status, 200);
  assert.equal((await update(2, { message_thread_id: 4242, text: 'In the Location topic' })).status, 200);
  assert.equal((await update(3, { message_thread_id: undefined, text: 'In General' })).status, 200);
  assert.equal((await update(4, { from: { is_bot: true }, text: 'From a bot' })).status, 200);
  assert.deepEqual(await history(A), ['Hello']);

  assert.equal((await update(5)).status, 200);
  assert.equal((await update(5)).status, 200); // Telegram sends an update again when the answer was slow
  assert.deepEqual(await history(A), ['Hello', 'On his way']);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 2);

  assert.equal(await status('/api/telegram-webhook', { update_id: 6, message: { chat: { id: -100123 }, message_thread_id: thread, text: 'No secret' } }), 403);
});
