CREATE TABLE IF NOT EXISTS stops (
  stop_id TEXT PRIMARY KEY,
  stop_code TEXT,
  stop_name TEXT NOT NULL,
  stop_desc TEXT,
  stop_lat REAL NOT NULL,
  stop_lon REAL NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_stops_stop_code ON stops(stop_code);
CREATE INDEX IF NOT EXISTS idx_stops_name ON stops(stop_name);

CREATE TABLE IF NOT EXISTS feed_metadata (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
