import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker.js';

// Autocab user ids: the worker's own user, an operator, and the two pool users.
const IDS = { bot: 300, Amjid: 360, chat1: 401, chat2: 402 };
const BROWSER = 'browser-0001';

async function setup(t, pool) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(readFileSync(new URL('../schemas.sql', import.meta.url), 'utf8'));
  const env = {
    TELEGRAM_BOT_TOKEN: 'test-token', CHAT_ID: 'test-chat', ADMIN_KEY: 'admin', AUTOCAB_KEY: 'key',
    AUTOCAB_USERNAME: 'bot', AUTOCAB_PASSWORD: 'pw', AUTOCAB_CHAT_USERS: pool, AUTOCAB_CHAT_PASSWORD: 'chat-pw',
    DB: { prepare(sql) {
      const statement = db.prepare(sql);
      const bind = (...params) => ({
        async run() { return statement.run(...params); },
        async first() { return statement.get(...params) ?? null; },
        async all() { return { results: statement.all(...params) }; }
      });
      return { bind, ...bind() }; // D1 also runs a statement that was never bound
    } }
  };
  const autocab = [], telegram = [], finished = new Set();
  let topics = 9000;
  // Stands in for Telegram and Autocab: nothing here can reach either.
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    // Every booking here is live, until a test says it has finished.
    if (url.includes('/booking/v1/booking/')) return Response.json(finished.has(url.slice(-8)) ? { archivedBooking: {} } : {});
    if (url.includes('api.telegram.org')) {
      if (url.endsWith('/createForumTopic')) return Response.json({ ok: true, result: { message_thread_id: ++topics } });
      telegram.push(JSON.parse(options.body).text);
      return Response.json({ ok: true, result: {} });
    }
    if (url.endsWith('/login/authenticate')) {
      assert.equal(options.headers.password, options.headers.username === 'bot' ? 'pw' : 'chat-pw');
      return Response.json({ token: `h.${btoa(JSON.stringify({ aud: IDS[options.headers.username] }))}.s`, url: 'https://ghost.test' });
    }
    if (url.includes('operatortotalsreport')) return Response.json([
      { operator: 'Amjid', status: 'Open', login: '2026-12-14T14:08:20+00:00' },
      { operator: 'Ilyas', status: 'Open', login: '2026-12-14T14:08:20+00:00' },
      // The worker's user and the listener's show as signed in, and so does a
      // pool user once it has been used. None of them is an operator.
      { operator: 'bot', status: 'Open', login: '2026-12-14T14:00:00+00:00' },
      { operator: 'Listener', status: 'Open', login: '2026-12-14T14:00:00+00:00' },
      ...(pool ? [{ operator: 'chat1', status: 'Open', login: '2026-12-14T14:00:00+00:00' }] : [])
    ]);
    if (url.endsWith('/v1/users')) return Response.json([
      { id: 360, username: 'Amjid', receiveOperatorMessage: true },
      { id: 361, username: 'Ilyas', receiveOperatorMessage: false }, // has operator messages switched off
      { id: 300, username: 'bot', receiveOperatorMessage: true },
      { id: 399, username: 'listener', receiveOperatorMessage: true },
      { id: 401, username: 'chat1', receiveOperatorMessage: true }
    ]);
    const { message, recipientIds } = JSON.parse(options.body);
    autocab.push({ from: Number(url.match(/users\/(\d+)\/messages$/)[1]), message, recipientIds });
    return Response.json({});
  });
  const call = (path, body, key = 'admin') => worker.fetch(new Request(`https://test${path}`, {
    method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), headers: key ? { Authorization: `Bearer ${key}` } : {}
  }), env);
  const send = async (bookingId, message) => assert.equal((await call('/api/chat/send', { bookingId, guestId: BROWSER, terminal: 'T2', message })).status, 200);
  const history = async bookingId => (await (await call(`/api/chat/messages?bookingId=${bookingId}&guestId=${BROWSER}`)).json()).messages.map(m => m.text);
  // Sent by Amjid unless the test says otherwise.
  const reply = async (m, key) => {
    const res = await call('/api/autocab/reply', { sentTime: new Date().toISOString(), senderId: 360, ...m }, key);
    return res.ok ? (await res.json()).stored : res.status;
  };
  // What the listener does each time it connects: it names its own Autocab user.
  assert.equal((await call('/api/autocab/bots?listener=listener')).status, 200);
  return { env, db, autocab, telegram, finished, call, send, history, reply };
}

test('each conversation has its own pool user, and an Autocab reply reaches that passenger once', async t => {
  const { env, db, autocab, telegram, call, send, history, reply } = await setup(t, 'chat1, chat2');

  await send('18777900', 'Where is my driver?');
  await send('18777901', 'I am at T2');
  await send('18777900', 'Hello?');
  // Only Amjid gets them: Ilyas has operator messages switched off, and the
  // worker's, listener's and pool users are not operators.
  assert.deepEqual(autocab, [
    { from: 401, message: '💬 BK 18777900 · T2: Where is my driver?', recipientIds: [360] },
    { from: 402, message: '💬 BK 18777901 · T2: I am at T2', recipientIds: [360] },
    { from: 401, message: '💬 BK 18777900 · T2: Hello?', recipientIds: [360] }
  ]);

  // Both pool users are busy: the third passenger is an alert from the worker's own user.
  await send('18777902', 'Anyone there?');
  assert.deepEqual(autocab[3], { from: 300, message: '💬 BK 18777902 · T2: Anyone there? (reply in Telegram)', recipientIds: [360] });

  // The operator clicks Reply on the second passenger's message.
  assert.equal(await reply({ id: 70, recipientId: 402, message: 'Two minutes' }), true);
  assert.deepEqual(await history('18777901'), ['I am at T2', 'Two minutes']);
  assert.deepEqual(await history('18777900'), ['Where is my driver?', 'Hello?']);

  // The listener sends every reply again whenever it reconnects.
  assert.equal(await reply({ id: 70, recipientId: 402, message: 'Two minutes' }), false);
  assert.deepEqual(await history('18777901'), ['I am at T2', 'Two minutes']);
  assert.equal(telegram.filter(text => text === '↩️ Autocab reply: Two minutes').length, 1);

  assert.equal(db.prepare('SELECT senderId FROM messages WHERE autocabId = 70').get().senderId, 360);
  assert.deepEqual(await (await call('/api/autocab/reply', { id: 70, senderId: 360, recipientId: 402, message: 'Two minutes', sentTime: new Date().toISOString() })).json(),
    { id: 70, stored: false });

  // Only someone the passenger's messages went to can answer them.
  assert.equal(await reply({ id: 74, recipientId: 402, senderId: 361, message: 'From someone who never saw it' }), false);
  assert.equal(await reply({ id: 75, recipientId: 402, message: 'No sender' , senderId: undefined }), 400);
  assert.deepEqual(await history('18777901'), ['I am at T2', 'Two minutes']);


  assert.equal(await reply({ id: 71, recipientId: 999, message: 'Not to a pool user' }), false);
  assert.equal(await reply({ id: 72, recipientId: 402 }), 400);
  assert.equal(await reply({ id: 73, recipientId: 402, message: 'No key' }, null), 403);
  assert.equal(await reply({ id: 73, recipientId: 402, message: 'Wrong key' }, 'wrong'), 403);
  assert.equal((await call('/api/autocab/bots', null, null)).status, 403);
  assert.deepEqual((await (await call('/api/autocab/bots')).json()).userIds.sort(), [401, 402]);

  // With a key of its own, the listener's key opens the listener's routes and nothing else.
  env.LISTENER_KEY = 'listener-key';
  assert.equal((await call('/api/autocab/bots', null, 'admin')).status, 403);
  assert.equal((await call('/api/autocab/bots', null, 'listener-key')).status, 200);
  assert.equal(await reply({ id: 76, recipientId: 402, message: 'On his way' }, 'listener-key'), true);
  assert.equal((await call('/api/operators/online', null, 'listener-key')).status, 403);
  assert.equal((await call('/api/operators/online', null, 'admin')).status, 200);
});

test('a pool user moves on only when its passenger is done with, and plain Reply then reaches the new one', async t => {
  const { db, autocab, telegram, finished, send, history, reply } = await setup(t, 'chat1');
  const hoursAgo = hours => new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
  const quietForAnHour = () => db.exec(`UPDATE chat_bots SET lastUsed = lastUsed - ${90 * 60 * 1000}`);
  const flags = () => telegram.filter(text => text.includes('NOT shown to any passenger'));
  const notes = () => autocab.filter(m => m.from === 300 && m.message.includes('NOT sent'));

  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });

  await send('18777910', 'First passenger');
  await send('18777911', 'Second passenger');
  assert.deepEqual(autocab.map(m => m.from), [401, 300]); // chat1 is busy with the first
  assert.equal(await reply({ id: 79, recipientId: 401, message: 'Straight away' }), true);

  // Quiet for an hour is not enough while the first passenger's job is still live:
  // a reply to chat1 could still be meant for them.
  quietForAnHour();
  await send('18777911', 'Still here');
  assert.equal(autocab.at(-1).from, 300);
  assert.equal(await reply({ id: 80, recipientId: 401, message: 'Driver is outside' }), true);
  assert.deepEqual(await history('18777910'), ['First passenger', 'Straight away', 'Driver is outside']);

  // The first job is completed in Autocab, and an hour passes: chat1 moves to the second passenger.
  finished.add('18777910');
  quietForAnHour();
  t.mock.timers.tick(3 * 60 * 1000); // the worker remembers a booking's status for two minutes
  await send('18777911', 'Hello?');
  assert.deepEqual({ from: autocab.at(-1).from, message: autocab.at(-1).message }, { from: 401, message: '💬 BK 18777911 · T2: Hello?' });

  // Just Reply, no code: it reaches the passenger chat1 speaks for now.
  assert.equal(await reply({ id: 81, recipientId: 401, message: 'Two minutes' }), true);
  assert.deepEqual(await history('18777911'), ['Second passenger', 'Still here', 'Hello?', 'Two minutes']);

  // A reply written before chat1 moved on, found in history only now, reaches nobody. It is
  // flagged in Telegram by name; it is too old to be worth telling its writer about in Autocab.
  assert.equal(await reply({ id: 82, recipientId: 401, message: 'For the first passenger', sentTime: hoursAgo(1) }), false);
  assert.match(flags()[0], /from Amjid .*\nFor the first passenger/s);
  assert.equal(notes().length, 0);

  // The listener sends everything again whenever it reconnects: nothing is delivered or flagged twice.
  for (const id of [79, 80, 81, 82]) assert.equal(await reply({ id, recipientId: 401, message: 'Again' }), false);
  assert.equal(flags().length, 1);
  assert.deepEqual(await history('18777911'), ['Second passenger', 'Still here', 'Hello?', 'Two minutes']);
});

test('without a chat pool the alert is the old one', async t => {
  const { autocab, send } = await setup(t, undefined);

  await send('18777900', 'Where is my driver?');
  assert.deepEqual(autocab, [{ from: 300, message: '💬 BK 18777900 · T2: Where is my driver? (reply in Telegram)', recipientIds: [360] }]);
});

// A callback is the office ringing back, not a chat: it must not open a topic,
// claim a pool user or put the passenger in a conversation nobody will answer.
test('a callback request alerts operators without claiming a pool user', async t => {
  const { db, autocab, telegram, call } = await setup(t, 'chat1, chat2');

  const callback = (body) => call('/api/callback', body, null);

  assert.equal((await callback({ guestId: BROWSER, message: 'Test Callback Message', phone: '07415440806' })).status, 200);
  assert.equal((await callback({ bookingId: '18777900', guestId: BROWSER, terminal: 'T2', phone: '07415440806' })).status, 200);
  assert.equal((await callback({ bookingId: '18777901', guestId: BROWSER, message: 'No terminal yet' })).status, 200);

  // From the worker's own user (300), never a pool user, and with no
  // "(reply in Telegram)" tail: there is nothing to reply to.
  assert.deepEqual(autocab, [
    { from: 300, message: '📞 Guest: Please call me on 07415440806 - Test Callback Message', recipientIds: [360] },
    { from: 300, message: '📞 BK 18777900 · T2: Please call me on 07415440806', recipientIds: [360] },
    { from: 300, message: '📞 BK 18777901: No terminal yet', recipientIds: [360] }
  ]);

  // Telegram gets the group notice only: no topic was created for any of them.
  assert.equal(telegram.filter(text => text.startsWith('📞 Callback request')).length, 3);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM threads').get().count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM chat_bots WHERE convKey IS NOT NULL').get().count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM chat_audience').get().count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM messages').get().count, 0);
});
