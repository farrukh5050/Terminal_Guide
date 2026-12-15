import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../worker.js';

function setup(t) {
  const settings = new Map(); // stands in for the D1 settings table
  const env = {
    ADMIN_KEY: 'admin', AUTOCAB_USERNAME: 'bot', AUTOCAB_PASSWORD: 'pw',
    DB: { prepare(sql) {
      return { bind(key, value) {
        return {
          async first() { return settings.has(key) ? { value: settings.get(key) } : null; },
          async run() { assert.match(sql, /INSERT INTO settings/); settings.set(key, value); }
        };
      } };
    } }
  };
  const state = { logins: 0, validToken: 'tok-1' };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/login/authenticate')) {
      assert.equal(options.headers.username, 'bot');
      state.logins++;
      return Response.json({ token: state.validToken, url: 'https://ghost.test:29003/' });
    }
    assert.ok(url.startsWith('https://ghost.test:29003/api/ghost/v1/operatortotalsreport'));
    if (options.headers['Authentication-Token'] !== state.validToken) return new Response('', { status: 401 });
    return Response.json([
      { operator: 'Amjid', status: 'Closed', login: '2026-12-14T06:00:00+00:00', logout: '2026-12-14T07:00:00+00:00' },
      { operator: 'Amjid', status: 'Open', login: '2026-12-14T14:08:20+00:00', logout: null },
      { operator: 'Amjid', status: 'Open', login: '2026-12-14T09:00:00+00:00', logout: null },
      { operator: 'Ilyas', status: 'Open', login: '2026-12-14T06:08:32+00:00', logout: null }
    ]);
  });
  const get = (key = 'admin') => worker.fetch(new Request('https://test/api/operators/online', {
    headers: key ? { Authorization: `Bearer ${key}` } : {}
  }), env);
  return { env, state, get };
}

test('a changed AUTOCAB_USERNAME signs in afresh, not with the old user\'s session', async t => {
  const { env, get } = setup(t);
  const logins = [];
  globalThis.fetch.mock.mockImplementation(async (url, options) => {
    if (!url.endsWith('/login/authenticate')) return Response.json([]);
    logins.push(options.headers.username);
    return Response.json({ token: 'tok-1', url: 'https://ghost.test:29003/' });
  });

  await get();
  await get();
  env.AUTOCAB_USERNAME = 'other';
  await get();
  assert.deepEqual(logins, ['bot', 'other']);
});

test('operators lookup is closed without the admin key', async t => {
  const { env, state, get } = setup(t);
  assert.equal((await get(null)).status, 403);
  assert.equal((await get('wrong')).status, 403);
  delete env.ADMIN_KEY;
  assert.equal((await get('undefined')).status, 403);
  assert.equal(state.logins, 0);
});

test('returns open sessions once per operator, reusing the stored token', async t => {
  const { state, get } = setup(t);
  const expected = { operators: [
    { operator: 'Amjid', login: '2026-12-14T14:08:20+00:00' },
    { operator: 'Ilyas', login: '2026-12-14T06:08:32+00:00' }
  ] };
  assert.deepEqual(await (await get()).json(), expected);
  assert.deepEqual(await (await get()).json(), expected);
  assert.equal(state.logins, 1);
});

test('a rejected stored token triggers one fresh login; a failing login is a 502', async t => {
  const { state, get } = setup(t);
  await get();
  state.validToken = 'tok-2'; // Autocab expired the stored one
  const res = await get();
  assert.equal(res.status, 200);
  assert.equal((await res.json()).operators.length, 2);
  assert.equal(state.logins, 2);

  t.mock.method(console, 'error', () => {});
  state.validToken = 'tok-3';
  globalThis.fetch.mock.mockImplementation(async () => new Response('', { status: 403 }));
  const failed = await get();
  assert.equal(failed.status, 502);
  assert.match((await failed.json()).error, /403/);
});

test('operator messages go from the worker user to the named usernames only', async t => {
  const { env } = setup(t);
  const token = `h.${btoa(JSON.stringify({ aud: 300 }))}.s`;
  const posts = [];
  globalThis.fetch.mock.mockImplementation(async (url, options) => {
    if (url.endsWith('/login/authenticate')) return Response.json({ token, url: 'https://ghost.test:29003' });
    if (url.endsWith('/v1/users')) return Response.json([
      { id: 360, username: 'Amjid' }, { id: 361, username: 'Ilyas' }, { id: 362, username: 'SAM' }
    ]);
    posts.push({ url, body: JSON.parse(options.body) });
    return Response.json({});
  });
  const post = (body, key = 'admin') => worker.fetch(new Request('https://test/api/operators/message', {
    method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: JSON.stringify(body)
  }), env);

  assert.equal((await post({ message: 'hi', usernames: ['Amjid'] }, 'wrong')).status, 403);
  assert.equal((await post({ message: ' ', usernames: ['Amjid'] })).status, 400);
  assert.equal((await post({ message: 'hi', usernames: [] })).status, 400);
  assert.equal(posts.length, 0);

  const res = await post({ message: ' Passenger at T2 ', usernames: ['amjid', 'SAM', 'nobody'] });
  assert.deepEqual(await res.json(), { sentTo: ['Amjid', 'SAM'] });
  assert.deepEqual(posts, [{
    url: 'https://ghost.test:29003/api/ghostcompanion/v1/users/300/messages',
    body: { message: 'Passenger at T2', recipientIds: [360, 362], sentToAll: false }
  }]);

  assert.deepEqual(await (await post({ message: 'hi', usernames: ['nobody'] })).json(), { sentTo: [] });
  assert.equal(posts.length, 1);
});

test('more than ten recipients go out ten at a time, which is the most Autocab takes', async t => {
  const { env } = setup(t);
  const staff = Array.from({ length: 23 }, (_, i) => ({ id: 500 + i, username: `op${i}` }));
  const sizes = [];
  globalThis.fetch.mock.mockImplementation(async (url, options) => {
    if (url.endsWith('/login/authenticate')) return Response.json({ token: `h.${btoa(JSON.stringify({ aud: 300 }))}.s`, url: 'https://ghost.test' });
    if (url.endsWith('/v1/users')) return Response.json(staff);
    sizes.push(JSON.parse(options.body).recipientIds.length);
    return Response.json({});
  });
  const res = await worker.fetch(new Request('https://test/api/operators/message', {
    method: 'POST', headers: { Authorization: 'Bearer admin' },
    body: JSON.stringify({ message: 'hi', usernames: staff.map(user => user.username) })
  }), env);

  assert.equal((await res.json()).sentTo.length, 23);
  assert.deepEqual(sizes, [10, 10, 3]);
});

test('a passenger chat message also alerts signed-in operators, and survives Autocab failing', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const { readFileSync } = await import('node:fs');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(readFileSync(new URL('../schemas.sql', import.meta.url), 'utf8'));
  const env = {
    TELEGRAM_BOT_TOKEN: 'test-token', CHAT_ID: 'test-chat', AUTOCAB_USERNAME: 'bot', AUTOCAB_PASSWORD: 'pw', AUTOCAB_KEY: 'key',
    DB: { prepare(sql) {
      const statement = db.prepare(sql);
      return { bind(...params) {
        return {
          async run() { return statement.run(...params); },
          async first() { return statement.get(...params) ?? null; }
        };
      } };
    } }
  };
  let autocabUp = true;
  const telegram = [], alerts = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.includes('api.telegram.org')) {
      telegram.push(url.split('/').pop());
      return Response.json({ ok: true, result: { message_thread_id: 9001 } });
    }
    if (!autocabUp) return new Response('', { status: 500 });
    if (url.includes('/booking/v1/booking/')) return Response.json({}); // a live booking
    if (url.endsWith('/login/authenticate')) {
      return Response.json({ token: `h.${btoa(JSON.stringify({ aud: 300 }))}.s`, url: 'https://ghost.test:29003' });
    }
    if (url.includes('operatortotalsreport')) return Response.json([
      { operator: 'Amjid', status: 'Open', login: '2026-12-14T14:08:20+00:00' },
      { operator: 'Ilyas', status: 'Closed', login: '2026-12-14T06:08:32+00:00' }
    ]);
    if (url.endsWith('/v1/users')) return Response.json([{ id: 360, username: 'Amjid' }, { id: 361, username: 'Ilyas' }]);
    alerts.push(JSON.parse(options.body));
    return Response.json({});
  });
  const send = message => worker.fetch(new Request('https://test/api/chat/send', {
    method: 'POST', body: JSON.stringify({ bookingId: '18777900', guestId: 'browser-0001', terminal: 'T2', message })
  }), env);

  assert.equal((await send('Where is my driver?')).status, 200);
  assert.ok(telegram.includes('sendMessage'));
  assert.deepEqual(alerts, [{
    message: '💬 BK 18777900 · T2: Where is my driver? (reply in Telegram)', recipientIds: [360], sentToAll: false
  }]);

  autocabUp = false;
  db.exec("DELETE FROM settings WHERE key LIKE 'ghost:session%'"); // force a login, which now fails
  t.mock.method(console, 'error', () => {});
  assert.equal((await send('Hello?')).status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 2);
  assert.equal(alerts.length, 1);
});
