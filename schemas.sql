CREATE TABLE IF NOT EXISTS threads (
  threadId INTEGER PRIMARY KEY,
  convKey TEXT NOT NULL,       -- booking:12345678 or guest:abcd1234
  name TEXT NOT NULL           -- topic name
);

CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  threadId INTEGER NOT NULL,
  source TEXT NOT NULL,        -- 'px' or 'op'
  fromUser TEXT NOT NULL,      -- 'passenger' or 'operator'
  text TEXT NOT NULL,
  timestamp INTEGER NOT NULL,  -- ms since epoch
  autocabId INTEGER            -- Autocab's message id, on a reply that came from Autocab
);

-- The Autocab chat pool: one Autocab user speaks for one conversation at a time.
CREATE TABLE IF NOT EXISTS chat_bots (
  username   TEXT PRIMARY KEY, -- an Autocab user named in AUTOCAB_CHAT_USERS
  userId     INTEGER,          -- its Autocab id, learned when it first logs in
  convKey    TEXT,             -- the conversation it speaks for now
  assignedAt INTEGER,          -- when it was given that conversation (ms)
  lastUsed   INTEGER NOT NULL  -- when a passenger message last went out from it (ms)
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
