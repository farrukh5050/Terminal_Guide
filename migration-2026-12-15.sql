-- For a database created before 15 Dec 2026. Run once, then schemas.sql again
-- (which adds the new tables and index). Adds columns only: no message, thread
-- or setting is changed.
--   npx wrangler d1 execute chat-db --remote --file=migration-2026-12-15.sql
--   npx wrangler d1 execute chat-db --remote --file=schemas.sql
ALTER TABLE messages ADD COLUMN senderId INTEGER;
ALTER TABLE messages ADD COLUMN telegramId INTEGER;
-- DEFAULT 1 marks every pool user that already exists as reused, which they
-- are: a reply to one needs its # code from now on.
ALTER TABLE chat_bots ADD COLUMN reused INTEGER NOT NULL DEFAULT 1;
