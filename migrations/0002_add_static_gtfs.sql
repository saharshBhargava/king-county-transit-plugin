ALTER TABLE stops ADD COLUMN normalized_name TEXT NOT NULL DEFAULT '';
ALTER TABLE stops ADD COLUMN tts_stop_name TEXT;
ALTER TABLE stops ADD COLUMN location_type INTEGER NOT NULL DEFAULT 0;
ALTER TABLE stops ADD COLUMN parent_station TEXT;
ALTER TABLE stops ADD COLUMN stop_timezone TEXT;
ALTER TABLE stops ADD COLUMN wheelchair_boarding INTEGER NOT NULL DEFAULT 0;

CREATE INDEX idx_stops_normalized_name ON stops(normalized_name);
CREATE INDEX idx_stops_coordinates ON stops(stop_lat, stop_lon);

CREATE TABLE agencies (
  agency_id TEXT PRIMARY KEY,
  agency_name TEXT NOT NULL,
  agency_url TEXT,
  agency_timezone TEXT NOT NULL,
  agency_phone TEXT
);

CREATE TABLE routes (
  route_id TEXT PRIMARY KEY,
  agency_id TEXT,
  route_short_name TEXT,
  route_long_name TEXT,
  route_desc TEXT,
  route_type INTEGER NOT NULL,
  route_url TEXT,
  route_color TEXT,
  route_text_color TEXT,
  normalized_name TEXT NOT NULL
);
CREATE INDEX idx_routes_short_name ON routes(route_short_name);
CREATE INDEX idx_routes_normalized_name ON routes(normalized_name);

CREATE TABLE trips (
  trip_id TEXT PRIMARY KEY,
  route_id TEXT NOT NULL,
  service_id TEXT NOT NULL,
  trip_headsign TEXT,
  direction_id INTEGER,
  wheelchair_accessible INTEGER NOT NULL DEFAULT 0,
  bikes_allowed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_trips_route_direction ON trips(route_id, direction_id);
CREATE INDEX idx_trips_service ON trips(service_id);

CREATE TABLE stop_times (
  trip_id TEXT NOT NULL,
  stop_sequence INTEGER NOT NULL,
  stop_id TEXT NOT NULL,
  arrival_time TEXT,
  departure_time TEXT,
  arrival_secs INTEGER,
  departure_secs INTEGER,
  stop_headsign TEXT,
  pickup_type INTEGER,
  drop_off_type INTEGER,
  PRIMARY KEY (trip_id, stop_sequence)
) WITHOUT ROWID;
CREATE INDEX idx_stop_times_stop_departure ON stop_times(stop_id, departure_secs, trip_id);

CREATE TABLE service_calendar (
  service_id TEXT PRIMARY KEY,
  monday INTEGER NOT NULL,
  tuesday INTEGER NOT NULL,
  wednesday INTEGER NOT NULL,
  thursday INTEGER NOT NULL,
  friday INTEGER NOT NULL,
  saturday INTEGER NOT NULL,
  sunday INTEGER NOT NULL,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL
);

CREATE TABLE service_exceptions (
  service_id TEXT NOT NULL,
  date TEXT NOT NULL,
  exception_type INTEGER NOT NULL,
  PRIMARY KEY (service_id, date)
) WITHOUT ROWID;
CREATE INDEX idx_service_exceptions_date ON service_exceptions(date, service_id, exception_type);

CREATE TABLE stop_routes (
  stop_id TEXT NOT NULL,
  route_id TEXT NOT NULL,
  PRIMARY KEY (stop_id, route_id)
) WITHOUT ROWID;
CREATE INDEX idx_stop_routes_route ON stop_routes(route_id, stop_id);
