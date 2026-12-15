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
  const autocab = [], telegram = [];
  let topics = 9000;
  // Stands in for Telegram and Autocab: nothing here can reach either.
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.includes('/booking/v1/booking/')) return Response.json({}); // every booking here is live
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
  return { env, db, autocab, telegram, call, send, history, reply };
}

test('each conversation has its own pool user, and an Autocab reply reaches that passenger once', async t => {
  const { env, db, autocab, telegram, call, send, history, reply } = await setup(t, 'chat1, chat2');

  await send('18777900', 'Where is my driver?');
  await send('18777901', 'I am at T2');
  await send('18777900', 'Hello?');
  // Each leads with its conversation's code. Only Amjid gets them: Ilyas has operator
  // messages switched off, and the worker's, listener's and pool users are not operators.
  assert.deepEqual(autocab, [
    { from: 401, message: '#1 💬 BK 18777900 · T2: Where is my driver?', recipientIds: [360] },
    { from: 402, message: '#2 💬 BK 18777901 · T2: I am at T2', recipientIds: [360] },
    { from: 401, message: '#1 💬 BK 18777900 · T2: Hello?', recipientIds: [360] }
  ]);

  // Both pool users are busy: the third passenger is an alert from the worker's own user.
  await send('18777902', 'Anyone there?');
  assert.deepEqual(autocab[3], { from: 300, message: '💬 BK 18777902 · T2: Anyone there? (reply in Telegram)', recipientIds: [360] });

  // The operator clicks Reply on the second passenger's message. chat2 has only
  // ever spoken for that passenger, so the reply needs no code.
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

  // Only someone the passenger's messages went to can answer them, code or no code.
  assert.equal(await reply({ id: 74, recipientId: 402, senderId: 361, message: 'From someone who never saw it' }), false);
  assert.equal(await reply({ id: 77, recipientId: 402, senderId: 361, message: '#2 With the code, even' }), false);
  assert.equal(await reply({ id: 75, recipientId: 402, message: 'No sender' , senderId: undefined }), 400);
  assert.deepEqual(await history('18777901'), ['I am at T2', 'Two minutes']);

  // A code decides, whichever pool user the reply was sent to, and is not shown to the passenger.
  assert.equal(await reply({ id: 78, recipientId: 402, message: '#1 Driver is outside' }), true);
  assert.equal(await reply({ id: 79, recipientId: 401, message: '# 2: He has your name on a board' }), true);
  assert.deepEqual(await history('18777900'), ['Where is my driver?', 'Hello?', 'Driver is outside']);
  assert.deepEqual(await history('18777901'), ['I am at T2', 'Two minutes', 'He has your name on a board']);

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

test('once a pool user has moved to another passenger, only a reply with a code reaches anyone', async t => {
  const { db, autocab, telegram, send, history, reply } = await setup(t, 'chat1');
  const hoursAgo = hours => new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
  const flags = () => telegram.filter(text => text.includes('NOT shown to any passenger'));
  const notes = () => autocab.filter(m => m.from === 300 && m.message.includes('NOT sent to the passenger'));

  await send('18777900', 'First passenger');
  await send('18777901', 'Second passenger');
  assert.deepEqual(autocab.map(m => m.from), [401, 300]); // chat1 is still busy with the first
  assert.equal(await reply({ id: 79, recipientId: 401, message: 'Straight away' }), true); // not yet reused

  db.exec(`UPDATE chat_bots SET lastUsed = lastUsed - ${90 * 60 * 1000}`);
  await send('18777901', 'Still here');
  assert.deepEqual({ from: autocab[2].from, message: autocab[2].message }, { from: 401, message: '#2 💬 BK 18777901 · T2: Still here' });

  // chat1 now speaks for the second passenger. A reply with no code could be answering either
  // one's popup, whenever it was written: it reaches neither.
  assert.equal(await reply({ id: 80, recipientId: 401, message: 'Written before chat1 moved on', sentTime: hoursAgo(1) }), false);
  assert.equal(await reply({ id: 81, recipientId: 401, message: 'Written just now' }), false);
  assert.deepEqual(await history('18777900'), ['First passenger', 'Straight away']);
  assert.deepEqual(await history('18777901'), ['Second passenger', 'Still here']);

  // Both are flagged in Telegram, by name. Only the fresh one is worth telling its writer about in Autocab.
  assert.equal(flags().length, 2);
  assert.match(flags()[1], /from Amjid .*\nWritten just now/s);
  assert.deepEqual(notes().map(m => m.recipientIds), [[360]]);

  // With its code each reply reaches its own passenger, the late one to the first passenger included.
  assert.equal(await reply({ id: 82, recipientId: 401, message: '#2 For the second passenger' }), true);
  assert.equal(await reply({ id: 83, recipientId: 401, message: '#1 Sorry for the wait' }), true);
  assert.deepEqual(await history('18777900'), ['First passenger', 'Straight away', 'Sorry for the wait']);
  assert.deepEqual(await history('18777901'), ['Second passenger', 'Still here', 'For the second passenger']);

  // A code nobody has, or a code and nothing else, is no reply either.
  assert.equal(await reply({ id: 84, recipientId: 401, message: '#99 Hello' }), false);
  assert.equal(await reply({ id: 85, recipientId: 401, message: '#2' }), false);
  assert.equal(flags().length, 4);

  // The listener sends everything again whenever it reconnects: nothing is flagged or delivered twice,
  // and a reply once refused stays refused even after chat1 returns to the first passenger.
  db.exec(`UPDATE chat_bots SET lastUsed = lastUsed - ${90 * 60 * 1000}`);
  await send('18777900', 'Back again');
  for (const id of [80, 81, 82, 83, 84, 85]) assert.equal(await reply({ id, recipientId: 401, message: 'Written just now' }), false);
  assert.equal(await reply({ id: 86, recipientId: 401, message: 'Still no code' }), false);
  assert.equal(flags().length, 5);
  assert.equal(notes().length, 4);
  assert.deepEqual(await history('18777900'), ['First passenger', 'Straight away', 'Sorry for the wait', 'Back again']);
  assert.deepEqual(await history('18777901'), ['Second passenger', 'Still here', 'For the second passenger']);
});

test('without a chat pool the alert is the old one', async t => {
  const { autocab, send } = await setup(t, undefined);

  await send('18777900', 'Where is my driver?');
  assert.deepEqual(autocab, [{ from: 300, message: '💬 BK 18777900 · T2: Where is my driver? (reply in Telegram)', recipientIds: [360] }]);
});
