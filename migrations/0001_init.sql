-- keywatch schema. All times are ISO-8601 UTC text. Hours are 'YYYY-MM-DDTHH'.

-- One row per vendor, key, model and hour. kind = 'usage' (vendor API) or
-- 'charge' (a billing mail: a receipt or an auto top-up).
-- Retention: retention.readings_days (default 180).
CREATE TABLE readings (
  vendor     TEXT NOT NULL,
  key_id     TEXT NOT NULL DEFAULT '',
  model      TEXT NOT NULL DEFAULT '',
  hour       TEXT NOT NULL,
  kind       TEXT NOT NULL DEFAULT 'usage',
  spend_usd  REAL NOT NULL DEFAULT 0,
  requests   INTEGER NOT NULL DEFAULT 0,
  ref        TEXT NOT NULL DEFAULT '',
  -- hour leads: every read and the retention delete are a range on hour.
  PRIMARY KEY (hour, vendor, key_id, model, kind, ref)
);

-- Key inventory, as the vendor reports it. Never holds a key value: `tail` is
-- the last 4 characters at most. Retention: a key the vendor stops listing is
-- marked gone and deleted after retention.readings_days.
CREATE TABLE keys (
  vendor       TEXT NOT NULL,
  key_id       TEXT NOT NULL,
  label        TEXT NOT NULL DEFAULT '',
  tail         TEXT NOT NULL DEFAULT '',
  disabled     INTEGER NOT NULL DEFAULT 0,
  limit_usd    REAL,
  cum_usd      REAL,
  created_at   TEXT,
  last_used_at TEXT,
  first_seen   TEXT NOT NULL,
  last_seen    TEXT NOT NULL,
  PRIMARY KEY (vendor, key_id)
);

-- First and last sighting of a model or a caller IP for a key.
-- Retention: retention.ip_days (default 180) for dim = 'ip'.
CREATE TABLE seen (
  vendor     TEXT NOT NULL,
  key_id     TEXT NOT NULL,
  dim        TEXT NOT NULL,
  value      TEXT NOT NULL,
  first_seen TEXT NOT NULL,
  last_seen  TEXT NOT NULL,
  PRIMARY KEY (vendor, key_id, dim, value)
);
CREATE INDEX seen_last ON seen (dim, last_seen);

-- Alerts. `dedup` is the once-ledger: one alert per dedup value, for ever.
-- Retention: retention.alerts_days (default 365).
CREATE TABLE alerts (
  dedup      TEXT PRIMARY KEY,
  rule       TEXT NOT NULL,
  vendor     TEXT NOT NULL,
  key_id     TEXT NOT NULL DEFAULT '',
  title      TEXT NOT NULL,
  body       TEXT NOT NULL,
  created_at TEXT NOT NULL,
  sent_at    TEXT
);
CREATE INDEX alerts_unsent ON alerts (created_at) WHERE sent_at IS NULL;

-- Thresholds and switches. A row here overrides the default in src/settings.ts.
-- Name forms, most specific wins: 'name', 'name@vendor', 'name@vendor/key_id'.
CREATE TABLE settings (
  name  TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
