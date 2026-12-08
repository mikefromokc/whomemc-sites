-- Notes (D1 database `notes`, binding DB). Apply with:
--   npx wrangler d1 execute notes --remote --file schema.sql
-- Safe to re-run (IF NOT EXISTS everywhere).

CREATE TABLE IF NOT EXISTS users (
  email   TEXT PRIMARY KEY,           -- lower-case, the Google account used to sign in
  name    TEXT NOT NULL,
  admin   INTEGER NOT NULL DEFAULT 0,
  tz      TEXT NOT NULL DEFAULT 'America/Chicago',
  created INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);

-- A folder holds both notes and reminders. shared = 1 → every user sees and edits it.
CREATE TABLE IF NOT EXISTS folders (
  id      TEXT PRIMARY KEY,
  owner   TEXT NOT NULL,
  name    TEXT NOT NULL,
  shared  INTEGER NOT NULL DEFAULT 0,
  color   TEXT NOT NULL DEFAULT 'blue',
  sort    INTEGER NOT NULL DEFAULT 0,
  created INTEGER NOT NULL,
  updated INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS folders_owner ON folders(owner);

-- body = JSON array of blocks: {t:'p'|'h'|'li'|'check', x:text, d?:bool (checked), r?:reminder id}
-- text = plain text of the title + body for search; tags = ' tag1 tag2 ' from #hashtags.
CREATE TABLE IF NOT EXISTS notes (
  id         TEXT PRIMARY KEY,
  owner      TEXT NOT NULL,
  folder_id  TEXT,
  title      TEXT NOT NULL DEFAULT '',
  body       TEXT NOT NULL DEFAULT '[]',
  text       TEXT NOT NULL DEFAULT '',
  tags       TEXT NOT NULL DEFAULT '',
  pinned     INTEGER NOT NULL DEFAULT 0,
  created    INTEGER NOT NULL,
  updated    INTEGER NOT NULL,
  edited_by  TEXT,
  deleted_at INTEGER,
  source     TEXT                      -- 'apple' for imported notes
);
CREATE INDEX IF NOT EXISTS notes_owner ON notes(owner, deleted_at, updated);
CREATE INDEX IF NOT EXISTS notes_folder ON notes(folder_id, deleted_at);

-- due_at = UTC ms (NULL = no date). all_day = date only (alert at 9:00 local).
-- repeat: '' | 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'yearly', every = interval.
CREATE TABLE IF NOT EXISTS reminders (
  id          TEXT PRIMARY KEY,
  owner       TEXT NOT NULL,
  folder_id   TEXT,
  note_id     TEXT,                    -- the note it came from (a checklist line or "remind me about this note")
  title       TEXT NOT NULL,
  notes       TEXT NOT NULL DEFAULT '',
  due_at      INTEGER,
  all_day     INTEGER NOT NULL DEFAULT 0,
  repeat      TEXT NOT NULL DEFAULT '',
  every       INTEGER NOT NULL DEFAULT 1,
  repeat_end  INTEGER,
  tz          TEXT NOT NULL DEFAULT 'America/Chicago',
  flagged     INTEGER NOT NULL DEFAULT 0,
  priority    INTEGER NOT NULL DEFAULT 0,
  tags        TEXT NOT NULL DEFAULT '',
  done_at     INTEGER,
  notified_at INTEGER,
  created     INTEGER NOT NULL,
  updated     INTEGER NOT NULL,
  edited_by   TEXT,
  deleted_at  INTEGER,
  source      TEXT
);
CREATE INDEX IF NOT EXISTS rem_owner ON reminders(owner, deleted_at, done_at);
CREATE INDEX IF NOT EXISTS rem_due ON reminders(due_at) WHERE done_at IS NULL AND deleted_at IS NULL AND notified_at IS NULL;

-- iPhone / browser push subscriptions (Web Push).
CREATE TABLE IF NOT EXISTS push_subs (
  endpoint TEXT PRIMARY KEY,
  email    TEXT NOT NULL,
  p256dh   TEXT NOT NULL,
  auth     TEXT NOT NULL,
  label    TEXT NOT NULL DEFAULT '',
  created  INTEGER NOT NULL,
  last_ok  INTEGER
);
CREATE INDEX IF NOT EXISTS push_email ON push_subs(email);
