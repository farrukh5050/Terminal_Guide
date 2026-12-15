CREATE TABLE IF NOT EXISTS threads (
  threadId INTEGER PRIMARY KEY,
  convKey TEXT NOT NULL,       -- booking:12345678:<browser id> or guest:<browser id>
  name TEXT NOT NULL           -- topic name
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  threadId INTEGER NOT NULL,
  source TEXT NOT NULL,        -- 'px' or 'op'; 'unrouted' (threadId 0) is an Autocab reply shown to nobody
  fromUser TEXT NOT NULL,      -- 'passenger' or 'operator'
  text TEXT NOT NULL,
  timestamp INTEGER NOT NULL,  -- ms since epoch
  autocabId INTEGER,           -- Autocab's message id, on a reply that came from Autocab
  senderId INTEGER,            -- the Autocab user who wrote that reply
  telegramId INTEGER           -- Telegram's update id, on a reply that came from Telegram
);

-- The Autocab chat pool: one Autocab user speaks for one conversation at a time.
CREATE TABLE IF NOT EXISTS chat_bots (
  username   TEXT PRIMARY KEY, -- an Autocab user named in AUTOCAB_CHAT_USERS
  userId     INTEGER,          -- its Autocab id, learned when it first logs in
  convKey    TEXT,             -- the conversation it speaks for now
  assignedAt INTEGER,          -- when it was given that conversation (ms)
  lastUsed   INTEGER NOT NULL, -- when a passenger message last went out from it (ms)
  reused     INTEGER NOT NULL DEFAULT 0 -- 1 once it has spoken for a second conversation:
                               -- a reply to it then counts only if it starts with a code
);

-- Each conversation's code, the "#412" its Autocab messages start with. Never reused.
CREATE TABLE IF NOT EXISTS chat_refs (
  ref     INTEGER PRIMARY KEY AUTOINCREMENT,
  convKey TEXT NOT NULL UNIQUE
);

-- Who each conversation's Autocab messages were sent to: only they may answer it.
CREATE TABLE IF NOT EXISTS chat_audience (
  convKey TEXT NOT NULL,
  userId  INTEGER NOT NULL,    -- an operator's Autocab id
  username TEXT,               -- and name, for the notice when a reply of theirs is not delivered
  PRIMARY KEY (convKey, userId)
);

-- Rate limits: how many of one kind of request one caller has made in the current window.
CREATE TABLE IF NOT EXISTS rate_limits (
  key         TEXT PRIMARY KEY, -- kind:caller, e.g. guess:203.0.113.7 or chat:guest:abcd1234
  windowStart INTEGER NOT NULL, -- ms since epoch
  count       INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key       TEXT PRIMARY KEY,
  value     TEXT NOT NULL,
  updatedAt INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_threads_convkey ON threads(convKey);
CREATE INDEX IF NOT EXISTS idx_msg_thread ON messages(threadId, timestamp);
-- The same Autocab reply is never stored twice. An existing database needs
-- "ALTER TABLE messages ADD COLUMN autocabId INTEGER" once before this line works.
CREATE UNIQUE INDEX IF NOT EXISTS idx_msg_autocab ON messages(autocabId);
-- Nor the same Telegram update. An existing database needs migration-2026-12-15.sql
-- once before this line works.
CREATE UNIQUE INDEX IF NOT EXISTS idx_msg_telegram ON messages(telegramId);
