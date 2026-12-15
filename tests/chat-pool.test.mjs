import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../worker.js';

// Autocab user ids: the worker's own user, an operator, and the two pool users.
const IDS = { bot: 300, Amjid: 360, chat1: 401, chat2: 402 };

function setup(t, pool) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(readFileSync(new URL('../schemas.sql', import.meta.url), 'utf8'));
  const env = {
    TELEGRAM_BOT_TOKEN: 'test-token', CHAT_ID: 'test-chat', ADMIN_KEY: 'admin',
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
      // A pool user shows as signed in once it has been used; it is not an operator.
      ...(pool ? [{ operator: 'chat1', status: 'Open', login: '2026-12-14T14:00:00+00:00' }] : [])
    ]);
    if (url.endsWith('/v1/users')) return Response.json([
      { id: 360, username: 'Amjid', receiveOperatorMessage: true },
      { id: 361, username: 'Ilyas', receiveOperatorMessage: false }, // has operator messages switched off
      { id: 401, username: 'chat1', receiveOperatorMessage: true }
    ]);
    const { message, recipientIds } = JSON.parse(options.body);
    autocab.push({ from: Number(url.match(/users\/(\d+)\/messages$/)[1]), message, recipientIds });
    return Response.json({});
  });
  const call = (path, body, key = 'admin') => worker.fetch(new Request(`https://test${path}`, {
    method: body ? 'POST' : 'GET', body: body && JSON.stringify(body), headers: key ? { Authorization: `Bearer ${key}` } : {}
  }), env);
  const send = async (bookingId, message) => assert.equal((await call('/api/chat/send', { bookingId, terminal: 'T2', message })).status, 200);
  const history = async bookingId => (await (await call(`/api/chat/messages?bookingId=${bookingId}`)).json()).messages.map(m => m.text);
  const reply = async (m, key) => {
    const res = await call('/api/autocab/reply', { sentTime: new Date().toISOString(), ...m }, key);
    return res.ok ? (await res.json()).stored : res.status;
  };
  return { db, autocab, telegram, call, send, history, reply };
}

test('each conversation has its own pool user, and an Autocab reply reaches that passenger once', async t => {
  const { autocab, telegram, call, send, history, reply } = setup(t, 'chat1, chat2');

  await send('18777900', 'Where is my driver?');
  await send('18777901', 'I am at T2');
  await send('18777900', 'Hello?');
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

  assert.equal(await reply({ id: 71, recipientId: 999, message: 'Not to a pool user' }), false);
  assert.equal(await reply({ id: 72, recipientId: 402 }), 400);
  assert.equal(await reply({ id: 73, recipientId: 402, message: 'No key' }, null), 403);
  assert.equal(await reply({ id: 73, recipientId: 402, message: 'Wrong key' }, 'wrong'), 403);
  assert.equal((await call('/api/autocab/bots', null, null)).status, 403);
  assert.deepEqual((await (await call('/api/autocab/bots')).json()).userIds.sort(), [401, 402]);
});

test('a pool user quiet for two hours moves to the next passenger, and an old reply does not follow it', async t => {
  const { db, autocab, send, history, reply } = setup(t, 'chat1');
  const hoursAgo = hours => new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();

  await send('18777900', 'First passenger');
  await send('18777901', 'Second passenger');
  assert.deepEqual(autocab.map(m => m.from), [401, 300]); // chat1 is still busy with the first

  db.exec(`UPDATE chat_bots SET lastUsed = lastUsed - ${3 * 60 * 60 * 1000}`);
  await send('18777901', 'Still here');
  assert.equal(autocab[2].from, 401);

  // A reply to the first passenger, written before chat1 moved on and only now found in history.
  assert.equal(await reply({ id: 80, recipientId: 401, message: 'For the first passenger', sentTime: hoursAgo(1) }), false);
  assert.equal(await reply({ id: 81, recipientId: 401, message: 'For the second passenger' }), true);
  assert.deepEqual(await history('18777900'), ['First passenger']);
  assert.deepEqual(await history('18777901'), ['Second passenger', 'Still here', 'For the second passenger']);
});

test('without a chat pool the alert is the old one', async t => {
  const { autocab, send } = setup(t, undefined);

  await send('18777900', 'Where is my driver?');
  assert.deepEqual(autocab, [{ from: 300, message: '💬 BK 18777900 · T2: Where is my driver? (reply in Telegram)', recipientIds: [360] }]);
});
