import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run, stop } from '../autocab-listener.mjs';

// Lets the listener's promises run. setImmediate, so the mocked setTimeout below does not stop it.
async function until(check) {
  for (let i = 0; i < 2000 && !check(); i++) await new Promise(setImmediate);
  assert.ok(check());
}

test('posts replies to pool users only, from history and live, and reconnects when the Worker fails', async t => {
  const reply = { id: 12, senderId: 360, sentToAll: false, recipientIds: [401], message: 'Two minutes', sentTime: '2026-12-15T10:00:00+00:00' };
  const missed = { ...reply, id: 11, message: 'On his way' };
  const notForPassengers = [
    { ...reply, id: 13, sentToAll: true },          // a broadcast
    { ...reply, id: 14, recipientIds: [361] },      // one operator to another
    { ...reply, id: 15, recipientIds: [401, 361] }  // more than one recipient
  ];
  const posted = [], sockets = [];
  let searches = 0, workerUp = true;

  class FakeSocket extends EventTarget {
    constructor(url) {
      super();
      assert.match(String(url), /^wss:\/\/ghost\.test\/signalr\/connect\?.*connectionToken=ct/);
      sockets.push(this);
      setTimeout(() => this.emit({ S: 1 }), 0);
    }
    emit(frame) { this.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(frame) })); }
    close() {
      if (this.closed) return;
      this.closed = true;
      this.dispatchEvent(Object.assign(new Event('close'), { code: 1000 }));
    }
  }
  const realSocket = globalThis.WebSocket;
  globalThis.WebSocket = FakeSocket;
  t.after(() => { globalThis.WebSocket = realSocket; });
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});

  // Stands in for the Worker and Autocab: nothing here can reach either.
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    url = String(url);
    if (url.startsWith('https://worker.test/')) {
      assert.equal(options.headers.Authorization, 'Bearer admin');
      if (url.endsWith('/api/autocab/bots')) return Response.json({ userIds: [401] });
      assert.ok(url.endsWith('/api/autocab/reply'));
      if (!workerUp) return new Response('', { status: 502 });
      posted.push(JSON.parse(options.body));
      return Response.json({ stored: true });
    }
    if (url.endsWith('/login/authenticate')) return Response.json({ token: 'tok', url: 'https://ghost.test/' });
    if (url.includes('/signalr/negotiate')) return Response.json({ ConnectionToken: 'ct' });
    if (url.includes('/signalr/start') || url.includes('/signalr/ping')) return Response.json({});
    assert.ok(url.includes('/api/ghost/v1/users/messages/search'), `unexpected request: ${url.split('?')[0]}`);
    assert.deepEqual(Object.keys(JSON.parse(options.body)), ['from', 'to', 'userId']);
    return Response.json(searches++ ? { totalRecords: 0, appUsers: [] } : { totalRecords: 2, appUsers: [notForPassengers[0], missed] });
  });

  const running = run({ username: 'listener', password: 'pw', workerUrl: 'https://worker.test', adminKey: 'admin' });

  // A reply sent while nobody was listening is found in Autocab's history.
  await until(() => posted.length === 1);
  const event = message => ({ M: [{ H: 'BookingAndDispatchHub', M: 'operatorMessageReceived', A: [message] }] });
  for (const message of [...notForPassengers, reply]) sockets[0].emit(event(message));
  await until(() => posted.length === 2);
  assert.deepEqual(posted, [
    { id: 11, recipientId: 401, message: 'On his way', sentTime: reply.sentTime },
    { id: 12, recipientId: 401, message: 'Two minutes', sentTime: reply.sentTime }
  ]);
  assert.equal(searches, 3); // yesterday, today, tomorrow

  // The Worker failing ends the connection: the next one reads the history again.
  workerUp = false;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  sockets[0].emit(event({ ...reply, id: 17 }));
  await until(() => sockets[0].closed);
  stop();
  await new Promise(setImmediate);
  t.mock.timers.tick(5 * 60 * 1000); // the wait before reconnecting
  await running;
  assert.equal(sockets.length, 1);
});
