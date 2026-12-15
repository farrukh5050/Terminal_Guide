/* ============================================================
   Autocab reply listener

   Holds Autocab's SignalR socket open (a Cloudflare Worker cannot) and posts
   every operator reply addressed to a chat pool user to the Worker, which
   puts it in that passenger's chat.

   Run ONE copy, from this folder, and keep it running:
       node --env-file=.env.listener autocab-listener.mjs

   .env.listener (not committed):
       AUTOCAB_USERNAME=   an Autocab user no person works as (the Worker's
       AUTOCAB_PASSWORD=   own will do): it only reads, and is never alerted
       WORKER_URL=         https://api-manair.bshire.co.uk
       LISTENER_KEY=       the Worker's LISTENER_KEY secret (or ADMIN_KEY=,
                           while the Worker has no LISTENER_KEY)

   It keeps nothing on disk. Every time it connects it also reads the last
   couple of days of Autocab's message history and posts the pool replies
   again: the Worker ignores a message id it already has, so nothing shows
   twice, and replies sent while this was down or the Worker was failing
   are picked up. A reply the Worker cannot take just now is tried a few
   more times. When that is not enough, the socket goes quiet or a ping
   fails (which is also how an expired login shows), it closes the
   connection and starts again from the login.
============================================================ */
import { pathToFileURL } from 'node:url';

const COMPANY_ID = '3162';
const CLIENT_PROTOCOL = '2.1';
const HUB = JSON.stringify([{ name: 'bookinganddispatchhub' }]);
const DAY_MS = 24 * 60 * 60 * 1000;

let config;          // { username, password, workerUrl, key }
let bots = new Set(); // Autocab user ids of the chat pool
let socket = null;
let stopped = false;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const timeout = () => AbortSignal.timeout(30000);
// How long to wait before each further try at something that failed for now.
const RETRY_WAITS = [2000, 5000, 15000];

function worker(path, body) {
    return fetch(config.workerUrl + path, {
        method: body ? 'POST' : 'GET',
        headers: { 'Authorization': `Bearer ${config.key}`, 'Content-Type': 'application/json' },
        body: body && JSON.stringify(body),
        signal: timeout()
    });
}

// Post one operator message to the Worker, if it is a reply to a pool user.
// The hub and the history carry every operator's messages: the rest are dropped here.
// A broadcast, or a message to several people, is never a reply to a passenger.
// When the Worker cannot take it for now, it is tried a few more times; then
// this throws, which ends the connection, and the next one finds the reply
// again in Autocab's history.
async function forward(message) {
    const to = message?.recipientIds;

    if (message?.sentToAll !== false || to?.length !== 1 || !bots.has(to[0]) || bots.has(message.senderId)) {
        return;
    }

    for (let attempt = 0; ; attempt++) {
        let failure;

        try {
            const response = await worker('/api/autocab/reply', {
                id: message.id,
                senderId: message.senderId,
                recipientId: to[0],
                message: message.message,
                sentTime: message.sentTime
            });

            if (response.ok) {
                // Delivered only when the Worker says so, about this very message.
                const ack = await response.json().catch(() => null);

                if (ack?.id === message.id && typeof ack.stored === 'boolean') {
                    return;
                }

                failure = 'Worker did not acknowledge';
            } else if (response.status >= 500 || response.status === 429) {
                failure = `Worker failed: ${response.status}`;
            } else {
                // A wrong key or a message the Worker will not have: trying again changes nothing.
                console.error(`Worker refused Autocab message ${message.id}: ${response.status}`);
                return;
            }
        } catch (error) {
            failure = `Worker unreachable: ${error.message}`;
        }

        if (attempt >= RETRY_WAITS.length) {
            throw new Error(failure);
        }

        await sleep(RETRY_WAITS[attempt]);
    }
}

// Login with the listener's own Autocab user: gives the token and the company's API address.
async function login() {
    const response = await fetch('https://portal.autocab365.com/api/v1/login/authenticate', {
        method: 'POST',
        headers: {
            'Accept': 'application/json',
            'Content-Type': 'text/plain',
            'User-Agent': 'Mozilla/5.0',
            'companyid': COMPANY_ID,
            'username': config.username,
            'password': config.password
        },
        signal: timeout()
    });

    if (!response.ok) {
        throw new Error(`Login failed: ${response.status}`);
    }

    const data = await response.json();

    console.log('Autocab login successful');

    return { token: data.token, baseUrl: data.url.replace(/\/+$/, '') };
}

// The token travels in these URLs, so a URL is never logged.
function signalrUrl(session, path, params) {
    const url = new URL(path, session.baseUrl);

    for (const [key, value] of Object.entries({ ...params, token: session.token })) {
        url.searchParams.set(key, value);
    }

    return url;
}

async function signalr(session, path, params, failure) {
    const response = await fetch(signalrUrl(session, path, { ...params, _: Date.now() }), { signal: timeout() });

    if (!response.ok) {
        throw new Error(`${failure}: ${response.status}`);
    }

    return response;
}

// Every operator message of yesterday, today and tomorrow (in case Autocab's
// day is not UTC's), oldest first. This is the search the dispatch screen's
// own "Operator Messages" window runs: one whole day at a time, 100 a page.
async function history(session) {
    const found = [];

    for (const offset of [-1, 0, 1]) {
        const date = new Date(Date.now() + offset * DAY_MS).toISOString().slice(0, 10);

        for (let page = 1; ; page++) {
            const response = await fetch(
                `${session.baseUrl}/api/ghost/v1/users/messages/search?pageno=${page}&pagesize=100&sortorder=desc`,
                {
                    method: 'POST',
                    headers: {
                        'Accept': 'application/json',
                        'Content-Type': 'application/json',
                        'Authentication-Token': session.token
                    },
                    body: JSON.stringify({ from: `${date}T00:00:00.000Z`, to: `${date}T23:59:59.999Z`, userId: null }),
                    signal: timeout()
                }
            );

            if (!response.ok) {
                throw new Error(`Message history failed: ${response.status}`);
            }

            const { appUsers = [], totalRecords = 0 } = await response.json();

            found.push(...appUsers);

            if (!appUsers.length || page * 100 >= totalRecords) {
                break;
            }
        }
    }

    return found.sort((a, b) => a.id - b.id);
}

// One connection, from open to close. Resolves with how long it lasted.
function connect(session, connectionToken) {
    const shared = { clientProtocol: CLIENT_PROTOCOL, connectionData: HUB, transport: 'webSockets', connectionToken };
    const url = signalrUrl(session, '/signalr/connect', { ...shared, tid: Math.floor(Math.random() * 11) });

    url.protocol = 'wss:';

    return new Promise(resolve => {
        const opened = Date.now();
        const ws = new WebSocket(url);
        const timers = [];

        let started = false;
        let closed = false;
        let lastFrame = Date.now();
        // One at a time, so replies reach the passenger in the order they were written.
        let sending = Promise.resolve();

        socket = ws;

        const close = reason => {
            console.log(reason);
            ws.close();
        };
        const send = message => {
            sending = sending.then(() => forward(message)).catch(error => close(error.message));
        };
        // Replies sent while nobody was listening. A failed read is tried again
        // while this connection lasts; the live replies do not wait for it.
        const recover = async () => {
            for (let attempt = 0; !closed; attempt++) {
                try {
                    (await history(session)).forEach(send);
                    return;
                } catch (error) {
                    if (attempt >= RETRY_WAITS.length) {
                        console.error(`${error.message}: replies sent while disconnected were not recovered`);
                        return;
                    }

                    await sleep(RETRY_WAITS[attempt]);
                }
            }
        };

        // A dead socket does not always say so: no frame for a minute (Autocab
        // sends a keep-alive every few seconds), or no start within 10 seconds.
        timers.push(setInterval(() => {
            if (Date.now() - lastFrame > (started ? 60000 : 10000)) {
                close('Connection timed out');
            }
        }, 5000));

        ws.addEventListener('message', async (event) => {
            lastFrame = Date.now();

            let frame;

            try {
                frame = JSON.parse(event.data);
            } catch {
                return;
            }

            if (frame.S === 1 && !started) {
                started = true;

                try {
                    await signalr(session, '/signalr/start', shared, 'SignalR start failed');

                    if (closed) {
                        return;
                    }

                    console.log('Listening for operator messages...');

                    timers.push(setInterval(() => {
                        signalr(session, '/signalr/ping', {}, 'Ping failed').catch(error => close(error.message));
                    }, 30000));

                    recover();
                } catch (error) {
                    close(error.message);
                }
            }

            for (const call of Array.isArray(frame.M) ? frame.M : []) {
                if (call.H?.toLowerCase() === 'bookinganddispatchhub' && call.M === 'operatorMessageReceived') {
                    send(call.A?.[0]);
                }
            }
        });

        ws.addEventListener('error', () => close('WebSocket connection error'));

        ws.addEventListener('close', (event) => {
            closed = true;
            timers.forEach(clearInterval);
            socket = null;

            console.log('WebSocket disconnected:', event.code);

            resolve(Date.now() - opened);
        });
    });
}

// One connection after another, never two at once. Waits 5 seconds between
// failures, doubling to 5 minutes, so a bad password cannot hammer Autocab.
export async function run(settings) {
    config = settings;
    stopped = false;

    let failures = 0;

    while (!stopped) {
        try {
            // Asked on every connect, so a pool user added later is picked up. It
            // also tells the Worker which user this is, so it is never alerted.
            const pool = await worker(`/api/autocab/bots?listener=${encodeURIComponent(config.username)}`);

            if (!pool.ok) {
                throw new Error(`Worker pool lookup failed: ${pool.status}`);
            }

            bots = new Set((await pool.json()).userIds);

            console.log('Chat pool users:', bots.size);

            const session = await login();
            const negotiation = await signalr(session, '/signalr/negotiate',
                { clientProtocol: CLIENT_PROTOCOL, connectionData: HUB }, 'Negotiation failed');
            const lasted = await connect(session, (await negotiation.json()).ConnectionToken);

            failures = lasted > 60000 ? 0 : failures + 1;
        } catch (error) {
            failures++;
            console.error('Connection failed:', error.message);
        }

        if (stopped) {
            break;
        }

        const wait = Math.min(5 * 60000, 5000 * 2 ** Math.max(failures - 1, 0));

        console.log(`Reconnecting in ${Math.round(wait / 1000)} seconds...`);

        await sleep(wait);
    }
}

export function stop() {
    stopped = true;
    socket?.close();
}

// Only when run as a program, so the test can import run() and stop().
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const { AUTOCAB_USERNAME, AUTOCAB_PASSWORD, WORKER_URL } = process.env;
    const key = process.env.LISTENER_KEY || process.env.ADMIN_KEY;

    if (!AUTOCAB_USERNAME || !AUTOCAB_PASSWORD || !WORKER_URL || !key) {
        console.error('Need AUTOCAB_USERNAME, AUTOCAB_PASSWORD, WORKER_URL and LISTENER_KEY');
        process.exitCode = 1;
    } else {
        run({
            username: AUTOCAB_USERNAME,
            password: AUTOCAB_PASSWORD,
            workerUrl: WORKER_URL.replace(/\/+$/, ''),
            key
        });
    }
}
