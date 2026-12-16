-- Fantasy Football GM — Cloudflare D1 schema
-- All timestamps are ISO-8601 UTC strings.

-- Small key/value store: settings, Sleeper user, NFL state, job bookkeeping,
-- and chunked JSON blobs (player database, weekly projections/stats).
CREATE TABLE IF NOT EXISTS kv (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- People who use this deployment. The owner (id 'owner', is_admin = 1) signs in
-- with the ACCESS_TOKEN secret; everyone else with a personal token stored only
-- as a SHA-256 hash. settings/sleeper_user are JSON.
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  token_hash TEXT UNIQUE,
  name TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0,
  sleeper_user TEXT,
  settings TEXT NOT NULL DEFAULT '{}',
  email TEXT,
  discord_webhook TEXT,
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  disabled INTEGER NOT NULL DEFAULT 0
);

-- Which leagues each person follows. A league is synced while at least one
-- enabled user follows it.
CREATE TABLE IF NOT EXISTS user_leagues (
  user_id TEXT NOT NULL,
  league_id TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (user_id, league_id)
);
CREATE INDEX IF NOT EXISTS idx_user_leagues_league ON user_leagues (league_id);

-- Global registry of leagues anyone follows (shared league data is keyed by league_id).
CREATE TABLE IF NOT EXISTS leagues (
  league_id TEXT PRIMARY KEY,
  season TEXT NOT NULL,
  name TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

-- Latest successful snapshot per league + kind (league, rosters, users,
-- matchups, transactions, brackets, traded_picks, schedule...). A failed
-- fetch never overwrites a row, so last-good data always survives.
CREATE TABLE IF NOT EXISTS snapshots (
  league_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  data TEXT NOT NULL,
  digest TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (league_id, kind)
);

-- Alert history with dedupe. dedupe_key identifies the subject
-- (e.g. injury:league:player:week); fingerprint identifies its state
-- (e.g. "Out"). Same key + same fingerprint = suppressed duplicate.
CREATE TABLE IF NOT EXISTS alerts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  severity TEXT NOT NULL,          -- critical | important | info
  category TEXT NOT NULL,          -- injury | lineup | waiver | transaction | system
  league_id TEXT,
  league_name TEXT,
  title TEXT NOT NULL,
  body TEXT NOT NULL,              -- JSON: what_changed, why, action, deadline, source, link, player
  status TEXT NOT NULL DEFAULT 'new', -- new | read | acknowledged | dismissed | completed | expired (closed automatically)
  simulated INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  notified_at TEXT,
  notify_state TEXT                -- sent | queued_digest | suppressed_quiet | disabled | failed:<msg>
);
CREATE INDEX IF NOT EXISTS idx_alerts_key ON alerts (user_id, dedupe_key, created_at);
CREATE INDEX IF NOT EXISTS idx_alerts_created ON alerts (user_id, created_at);

-- Every scheduled/manual job run, success or failure. user_id is NULL for
-- global (cron) runs.
CREATE TABLE IF NOT EXISTS refresh_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT,
  job TEXT NOT NULL,
  trigger TEXT NOT NULL,           -- cron | manual | setup | test
  started_at TEXT NOT NULL,
  finished_at TEXT,
  ok INTEGER,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_refresh_started ON refresh_log (started_at);

-- Notification delivery attempts (all channels).
CREATE TABLE IF NOT EXISTS deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  kind TEXT NOT NULL,              -- alert | digest | test
  ref TEXT,
  attempted_at TEXT NOT NULL,
  ok INTEGER NOT NULL,
  detail TEXT
);

-- Daily briefings, one per person per local date. emailed_at makes delivery idempotent.
CREATE TABLE IF NOT EXISTS briefings (
  user_id TEXT NOT NULL,
  local_date TEXT NOT NULL,
  data TEXT NOT NULL,
  created_at TEXT NOT NULL,
  emailed_at TEXT,
  PRIMARY KEY (user_id, local_date)
);

-- Historical recommendation tracking (what was recommended, when).
CREATE TABLE IF NOT EXISTS recommendations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  league_id TEXT NOT NULL,
  season TEXT NOT NULL,
  week INTEGER NOT NULL,
  kind TEXT NOT NULL,              -- lineup | waiver | trade
  fingerprint TEXT NOT NULL,
  data TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_reco_unique ON recommendations (user_id, league_id, week, kind, fingerprint);
