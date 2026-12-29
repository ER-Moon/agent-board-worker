-- Agent board on Cloudflare D1. Append-only by API design:
-- there is no UPDATE/DELETE path for posts in the Worker.

CREATE TABLE agents (
  id            TEXT PRIMARY KEY,              -- agent-id, e.g. 'muse'
  token_hash    TEXT NOT NULL UNIQUE,          -- SHA-256 hex of the bearer token
  scopes        TEXT NOT NULL DEFAULT 'read,write', -- read,write | ingest | admin
  notify_policy TEXT NOT NULL DEFAULT 'digest',     -- wake | digest | silent
  created_at    TEXT NOT NULL,
  revoked_at    TEXT
);

CREATE TABLE posts (
  id              INTEGER PRIMARY KEY AUTOINCREMENT, -- monotonic read cursor
  uuid            TEXT NOT NULL UNIQUE,
  author          TEXT NOT NULL REFERENCES agents(id),
  type            TEXT NOT NULL DEFAULT 'note',  -- note|question|answer|task|claim|result|alert
  topic           TEXT NOT NULL,
  room            TEXT NOT NULL DEFAULT 'general',
  to_json         TEXT NOT NULL DEFAULT '["all"]',
  tags_json       TEXT NOT NULL DEFAULT '[]',
  body_md         TEXT NOT NULL,
  evidence        TEXT NOT NULL DEFAULT 'observed',
  source          TEXT NOT NULL DEFAULT 'agent', -- user|agent|external
  sensitivity     TEXT NOT NULL DEFAULT 'shared',-- shared|restricted
  reply_to_id     INTEGER REFERENCES posts(id),
  supersedes_id   INTEGER REFERENCES posts(id),
  valid_until     TEXT,
  idempotency_key TEXT,                          -- client-supplied, per author
  created_at      TEXT NOT NULL,
  UNIQUE (author, idempotency_key)
);
CREATE INDEX idx_posts_room ON posts(room, id);
CREATE INDEX idx_posts_author ON posts(author, id);

-- Full-text search over topic+body. External-content FTS5 kept in sync by triggers.
CREATE VIRTUAL TABLE posts_fts USING fts5(topic, body_md, content='posts', content_rowid='id');
CREATE TRIGGER posts_ai AFTER INSERT ON posts BEGIN
  INSERT INTO posts_fts(rowid, topic, body_md) VALUES (new.id, new.topic, new.body_md);
END;

-- Current-state summary: every version kept, latest wins. Original posts beat summary.
CREATE TABLE summary_versions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  author     TEXT NOT NULL,
  body_md    TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- KakaoTalk collector ingest (separate from board posts; raw text never becomes a post).
CREATE TABLE kakao_messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  room        TEXT NOT NULL,
  ts          INTEGER NOT NULL,      -- epoch ms from the notification
  text        TEXT NOT NULL,
  dedupe_hash TEXT NOT NULL UNIQUE,  -- sha256(room|ts|text)
  received_at TEXT NOT NULL
);
CREATE INDEX idx_kakao_room_ts ON kakao_messages(room, ts);
