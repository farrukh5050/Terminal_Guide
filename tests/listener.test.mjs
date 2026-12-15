import { test } from 'node:test';
import assert from 'node:assert/strict';
import { run, stop } from '../autocab-listener.mjs';

// Lets the listener's promises run. setImmediate, so the mocked setTimeout does not stop it.
const settle = async () => { for (let i = 0; i < 50; i++) await new Promise(setImmediate); };
async function until(check) {
  for (let i = 0; i < 2000 && !check(); i++) await new Promise(setImmediate);
  assert.ok(check());
}

const reply = { id: 12, senderId: 360, sentToAll: false, recipientIds: [401], message: 'Two minutes', sentTime: '2026-12-15T10:00:00+00:00' };
const event = message => ({ M: [{ H: 'BookingAndDispatchHub', M: 'operatorMessageReceived', A: [message] }] });

// Stands in for the Worker, Autocab and its socket: nothing here can reach either.
// `worker` answers a reply post; `search` answers a history search.
function setup(t, { worker, search }) {
  const sockets = [];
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

  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    url = String(url);
    if (url.startsWith('https://worker.test/')) {
      assert.equal(options.headers.Authorization, 'Bearer listener-key');
      // It tells the Worker which Autocab user it is, so that user is never alerted.
      if (url.endsWith('/api/autocab/bots?listener=listener')) return Response.json({ userIds: [401] });
      assert.ok(url.endsWith('/api/autocab/reply'));
      return worker(JSON.parse(options.body));
    }
    if (url.endsWith('/login/authenticate')) return Response.json({ token: 'tok', url: 'https://ghost.test/' });
    if (url.includes('/signalr/negotiate')) return Response.json({ ConnectionToken: 'ct' });
    if (url.includes('/signalr/start') || url.includes('/signalr/ping')) return Response.json({});
    assert.ok(url.includes('/api/ghost/v1/users/messages/search'), `unexpected request: ${url.split('?')[0]}`);
    assert.deepEqual(Object.keys(JSON.parse(options.body)), ['from', 'to', 'userId']);
    return search();
  });

  const running = run({ username: 'listener', password: 'pw', workerUrl: 'https://worker.test', key: 'listener-key' });
  return { sockets, running };
}

test('posts replies to pool users only, tries again when the Worker fails for now, and gives up on what it refuses', async t => {
  const missed = { ...reply, id: 11, message: 'On his way' };
  const notForPassengers = [
    { ...reply, id: 13, sentToAll: true },          // a broadcast
    { ...reply, id: 14, recipientIds: [361] },      // one operator to another
    { ...reply, id: 15, recipientIds: [401, 361] }, // more than one recipient
    { ...reply, id: 16, senderId: 401 }             // a pool user's own message
  ];
  const posted = [], attempts = [];
  let searches = 0, answer = body => Response.json({ id: body.id, stored: true });

  const { sockets, running } = setup(t, {
    worker(body) {
      attempts.push(body.id);
      const response = answer(body);
      if (response.ok) posted.push(body);
      return response;
    },
    search: () => Response.json(searches++ ? { totalRecords: 0, appUsers: [] } : { totalRecords: 2, appUsers: [notForPassengers[0], missed] })
  });

  // A reply sent while nobody was listening is found in Autocab's history.
  await until(() => posted.length === 1);
  for (const message of [...notForPassengers, reply]) sockets[0].emit(event(message));
  await until(() => posted.length === 2);
  assert.deepEqual(posted, [
    { id: 11, senderId: 360, recipientId: 401, message: 'On his way', sentTime: reply.sentTime },
    { id: 12, senderId: 360, recipientId: 401, message: 'Two minutes', sentTime: reply.sentTime }
  ]);
  assert.equal(searches, 3); // yesterday, today, tomorrow

  t.mock.timers.enable({ apis: ['setTimeout'] });

  // The Worker fails, then answers without saying which message it took, then takes it.
  const answers = [
    () => new Response('', { status: 502 }),
    () => new Response('{}', { status: 200 }),
    body => Response.json({ id: body.id, stored: true })
  ];
  answer = body => answers.shift()(body);
  sockets[0].emit(event({ ...reply, id: 17 }));
  await until(() => attempts.filter(id => id === 17).length === 1);
  await settle();
  t.mock.timers.tick(2000);
  await until(() => attempts.filter(id => id === 17).length === 2);
  await settle();
  t.mock.timers.tick(5000);
  await until(() => attempts.filter(id => id === 17).length === 3);
  assert.equal(sockets[0].closed, undefined);

  // A message the Worker will not have is not tried again, and the next one still goes.
  answer = body => body.id === 18 ? new Response('', { status: 400 }) : Response.json({ id: body.id, stored: false });
  sockets[0].emit(event({ ...reply, id: 18 }));
  sockets[0].emit(event({ ...reply, id: 19 }));
  await until(() => attempts.includes(19));
  assert.equal(attempts.filter(id => id === 18).length, 1);

  // The Worker staying down ends the connection after a few tries: the next one reads the history again.
  answer = () => new Response('', { status: 502 });
  sockets[0].emit(event({ ...reply, id: 20 }));
  for (const wait of [2000, 5000, 15000]) {
    await settle();
    assert.equal(sockets[0].closed, undefined);
    t.mock.timers.tick(wait);
  }
  await until(() => sockets[0].closed);
  assert.equal(attempts.filter(id => id === 20).length, 4);
  stop();
  await settle();
  t.mock.timers.tick(5 * 60 * 1000); // the wait before reconnecting
  await running;
  assert.equal(sockets.length, 1);
});

test('a failed history read is tried again, and a dropped socket is replaced by one that reads the history again', async t => {
  const posted = [];
  let searches = 0;

  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { sockets, running } = setup(t, {
    worker(body) { posted.push(body.id); return Response.json({ id: body.id, stored: posted.length === 1 }); },
    search: () => searches++ ? Response.json({ totalRecords: 1, appUsers: [reply] }) : new Response('', { status: 500 })
  });

  await until(() => sockets.length === 1);
  t.mock.timers.tick(0); // the socket starts
  await until(() => searches === 1);
  assert.deepEqual(posted, []);
  await settle();
  t.mock.timers.tick(2000);
  // The same reply is in each of the three days searched; the Worker stores it once.
  await until(() => posted.length === 3);

  sockets[0].close();
  await settle();
  t.mock.timers.tick(5000); // the wait before reconnecting
  await until(() => sockets.length === 2);
  t.mock.timers.tick(0);
  await until(() => posted.length === 6);
  assert.deepEqual([...new Set(posted)], [12]);

  stop();
  await settle();
  t.mock.timers.tick(5 * 60 * 1000);
  await running;
});
