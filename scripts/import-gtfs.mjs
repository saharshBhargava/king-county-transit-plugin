import { createWriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import { once } from "node:events";
import { dirname, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { parse } from "csv-parse";
import unzipper from "unzipper";

const DEFAULT_GTFS_URL = "https://metro.kingcounty.gov/GTFS/google_transit.zip";
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dataDirectory = resolve(projectRoot, "data");
const archivePath = resolve(dataDirectory, "google_transit.zip");
const outputPath = resolve(dataDirectory, "gtfs.sql");
const gtfsUrl = process.env.GTFS_URL || DEFAULT_GTFS_URL;
const tripRoutes = new Map();
const stopRoutes = new Set();
const counts = {};

function sqlString(value) {
  if (value === undefined || value === null || value === "") return "NULL";
  return `'${String(value).replaceAll("'", "''")}'`;
}

function sqlInteger(value, fallback = "NULL") {
  if (value === undefined || value === null || value === "") return fallback;
  const number = Number.parseInt(value, 10);
  if (!Number.isFinite(number)) throw new Error(`Invalid integer: ${value}`);
  return String(number);
}

function sqlNumber(value, field, rowId) {
  const number = Number(value);
  if (!Number.isFinite(number)) throw new Error(`Invalid ${field} for row ${rowId || "unknown"}`);
  return String(number);
}

function timeToSeconds(value) {
  if (!value) return null;
  const match = /^(\d{1,2}):(\d{2}):(\d{2})$/.exec(value);
  if (!match) throw new Error(`Invalid GTFS time: ${value}`);
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}

function normalizeSearchText(value) {
  const suffixes = new Set([
    "avenue", "ave", "street", "st", "road", "rd", "boulevard", "blvd",
    "drive", "dr", "place", "pl", "lane", "ln", "way",
  ]);
  return [...new Set(String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&|\b(?:and|at)\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((token) => token && !suffixes.has(token)))]
    .sort()
    .join(" ");
}

async function writeChunk(stream, chunk) {
  if (!stream.write(chunk)) await once(stream, "drain");
}

async function downloadFeed() {
  console.log(`Downloading King County GTFS from ${gtfsUrl}`);
  const response = await fetch(gtfsUrl, {
    headers: { "user-agent": "king-county-transit-mcp/0.3" },
    redirect: "follow",
  });
  if (!response.ok || !response.body) {
    throw new Error(`GTFS download failed: ${response.status} ${response.statusText}`);
  }
  await pipeline(Readable.fromWeb(response.body), createWriteStream(archivePath));
}

async function openCsv(archive, fileName) {
  const entry = archive.files.find((file) => file.path === fileName);
  if (!entry) throw new Error(`The GTFS archive does not contain ${fileName}`);
  return entry.stream().pipe(parse({
    bom: true,
    columns: true,
    skip_empty_lines: true,
    relax_column_count: true,
    trim: true,
  }));
}

async function writeTable({ archive, stream, fileName, table, columns, transform }) {
  let batch = [];
  let count = 0;
  const flush = async () => {
    if (batch.length === 0) return;
    await writeChunk(stream, `INSERT INTO ${table} (${columns.join(", ")}) VALUES\n${batch.join(",\n")};\n`);
    batch = [];
  };
  for await (const row of await openCsv(archive, fileName)) {
    const values = transform(row);
    if (!values) continue;
    batch.push(`(${values.join(", ")})`);
    count += 1;
    if (batch.length === 100) await flush();
  }
  await flush();
  counts[table] = count;
  console.log(`${table}: ${count.toLocaleString()} rows`);
}

await mkdir(dataDirectory, { recursive: true });
await downloadFeed();
const archive = await unzipper.Open.file(archivePath);
const output = createWriteStream(outputPath, { encoding: "utf8" });

await writeChunk(output, [
  "PRAGMA defer_foreign_keys = TRUE;",
  "DELETE FROM stop_routes;", "DELETE FROM stop_times;", "DELETE FROM trips;",
  "DELETE FROM service_exceptions;", "DELETE FROM service_calendar;",
  "DELETE FROM routes;", "DELETE FROM agencies;", "DELETE FROM stops;", "",
].join("\n"));

await writeTable({
  archive, stream: output, fileName: "agency.txt", table: "agencies",
  columns: ["agency_id", "agency_name", "agency_url", "agency_timezone", "agency_phone"],
  transform: (row) => [sqlString(row.agency_id), sqlString(row.agency_name), sqlString(row.agency_url), sqlString(row.agency_timezone), sqlString(row.agency_phone)],
});

await writeTable({
  archive, stream: output, fileName: "stops.txt", table: "stops",
  columns: ["stop_id", "stop_code", "stop_name", "stop_desc", "stop_lat", "stop_lon", "normalized_name", "tts_stop_name", "location_type", "parent_station", "stop_timezone", "wheelchair_boarding"],
  transform: (row) => {
    if (!row.stop_id || !row.stop_name) throw new Error("A stop is missing its ID or name");
    return [
      sqlString(row.stop_id), sqlString(row.stop_code), sqlString(row.stop_name), sqlString(row.stop_desc),
      sqlNumber(row.stop_lat, "stop_lat", row.stop_id), sqlNumber(row.stop_lon, "stop_lon", row.stop_id),
      sqlString(normalizeSearchText(row.stop_name)), sqlString(row.tts_stop_name),
      sqlInteger(row.location_type, "0"), sqlString(row.parent_station), sqlString(row.stop_timezone),
      sqlInteger(row.wheelchair_boarding, "0"),
    ];
  },
});

await writeTable({
  archive, stream: output, fileName: "routes.txt", table: "routes",
  columns: ["route_id", "agency_id", "route_short_name", "route_long_name", "route_desc", "route_type", "route_url", "route_color", "route_text_color", "normalized_name"],
  transform: (row) => [
    sqlString(row.route_id), sqlString(row.agency_id), sqlString(row.route_short_name),
    sqlString(row.route_long_name), sqlString(row.route_desc), sqlInteger(row.route_type, "3"),
    sqlString(row.route_url), sqlString(row.route_color), sqlString(row.route_text_color),
    sqlString(normalizeSearchText([row.route_short_name, row.route_long_name, row.route_desc].filter(Boolean).join(" "))),
  ],
});

await writeTable({
  archive, stream: output, fileName: "calendar.txt", table: "service_calendar",
  columns: ["service_id", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday", "start_date", "end_date"],
  transform: (row) => [
    sqlString(row.service_id), sqlInteger(row.monday, "0"), sqlInteger(row.tuesday, "0"),
    sqlInteger(row.wednesday, "0"), sqlInteger(row.thursday, "0"), sqlInteger(row.friday, "0"),
    sqlInteger(row.saturday, "0"), sqlInteger(row.sunday, "0"), sqlString(row.start_date), sqlString(row.end_date),
  ],
});

await writeTable({
  archive, stream: output, fileName: "calendar_dates.txt", table: "service_exceptions",
  columns: ["service_id", "date", "exception_type"],
  transform: (row) => [sqlString(row.service_id), sqlString(row.date), sqlInteger(row.exception_type)],
});

await writeTable({
  archive, stream: output, fileName: "trips.txt", table: "trips",
  columns: ["trip_id", "route_id", "service_id", "trip_headsign", "direction_id", "wheelchair_accessible", "bikes_allowed"],
  transform: (row) => {
    tripRoutes.set(row.trip_id, row.route_id);
    return [
      sqlString(row.trip_id), sqlString(row.route_id), sqlString(row.service_id), sqlString(row.trip_headsign),
      sqlInteger(row.direction_id), sqlInteger(row.wheelchair_accessible, "0"), sqlInteger(row.bikes_allowed, "0"),
    ];
  },
});

await writeTable({
  archive, stream: output, fileName: "stop_times.txt", table: "stop_times",
  columns: ["trip_id", "stop_sequence", "stop_id", "arrival_time", "departure_time", "arrival_secs", "departure_secs", "stop_headsign", "pickup_type", "drop_off_type"],
  transform: (row) => {
    const routeId = tripRoutes.get(row.trip_id);
    if (!routeId) throw new Error(`Unknown trip ${row.trip_id} in stop_times.txt`);
    stopRoutes.add(`${row.stop_id}\u0000${routeId}`);
    return [
      sqlString(row.trip_id), sqlInteger(row.stop_sequence), sqlString(row.stop_id),
      sqlString(row.arrival_time), sqlString(row.departure_time),
      timeToSeconds(row.arrival_time) ?? "NULL", timeToSeconds(row.departure_time) ?? "NULL",
      sqlString(row.stop_headsign), sqlInteger(row.pickup_type), sqlInteger(row.drop_off_type),
    ];
  },
});

let stopRouteBatch = [];
for (const pair of stopRoutes) {
  const [stopId, routeId] = pair.split("\u0000");
  stopRouteBatch.push(`(${sqlString(stopId)}, ${sqlString(routeId)})`);
  if (stopRouteBatch.length === 100) {
    await writeChunk(output, `INSERT INTO stop_routes (stop_id, route_id) VALUES\n${stopRouteBatch.join(",\n")};\n`);
    stopRouteBatch = [];
  }
}
if (stopRouteBatch.length > 0) {
  await writeChunk(output, `INSERT INTO stop_routes (stop_id, route_id) VALUES\n${stopRouteBatch.join(",\n")};\n`);
}
counts.stop_routes = stopRoutes.size;

const metadata = {
  source_url: gtfsUrl,
  imported_at: new Date().toISOString(),
  ...Object.fromEntries(Object.entries(counts).map(([key, value]) => [`${key}_count`, value])),
};
for (const [key, value] of Object.entries(metadata)) {
  await writeChunk(output, `INSERT INTO feed_metadata (key, value) VALUES (${sqlString(key)}, ${sqlString(value)}) ON CONFLICT(key) DO UPDATE SET value = excluded.value;\n`);
}
output.end();
await once(output, "finish");
console.log(`stop_routes: ${stopRoutes.size.toLocaleString()} rows`);
console.log(`Wrote static GTFS import to ${outputPath}`);
