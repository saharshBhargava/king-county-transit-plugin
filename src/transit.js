import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getAlertsFor, getLiveVehicles, getRealtimeOverlay } from "./realtime.js";
import { searchMapbox } from "./mapbox.js";
import { planOneTransfer } from "./journeys.js";
import { TRIP_WIDGET_HTML, TRIP_WIDGET_URI, TRIP_WIDGET_URIS } from "./trip-widget.js";

const ATTRIBUTION =
  "Transit scheduling, geographic, and real-time data provided by permission of King County";
const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
const STREET_SUFFIXES = new Set([
  "avenue", "ave", "street", "st", "road", "rd", "boulevard", "blvd",
  "drive", "dr", "place", "pl", "lane", "ln", "way",
]);

export function normalizeSearchText(value) {
  return [...new Set(String(value || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&|\b(?:and|at)\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((token) => token && !STREET_SUFFIXES.has(token)))]
    .sort()
    .join(" ");
}

function toolResult(data) {
  const result = { ...data, attribution: ATTRIBUTION };
  return {
    content: [{
      type: "text",
      text: JSON.stringify(result, null, 2),
    }],
  };
}

function tripToolResult(data) {
  const result = { ...data, attribution: ATTRIBUTION };
  return {
    structuredContent: result,
    content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
  };
}

function notFound(message, extra = {}) {
  return toolResult({ found: false, message, ...extra });
}

function mapStop(stop) {
  return {
    stopId: stop.stop_id,
    stopCode: stop.stop_code || null,
    name: stop.stop_name,
    description: stop.stop_desc || null,
    latitude: stop.stop_lat,
    longitude: stop.stop_lon,
    wheelchairBoarding: stop.wheelchair_boarding === 1 ? true
      : stop.wheelchair_boarding === 2 ? false : null,
    routes: stop.routes ? stop.routes.split(",").filter(Boolean) : [],
    mapUrl: `https://www.google.com/maps?q=${stop.stop_lat},${stop.stop_lon}`,
  };
}

function mapRoute(route) {
  return {
    routeId: route.route_id,
    shortName: route.route_short_name || null,
    longName: route.route_long_name || null,
    description: route.route_desc || null,
    agency: route.agency_name || null,
    routeUrl: route.route_url || null,
    color: route.route_color ? `#${route.route_color}` : null,
  };
}

function escapeLike(value) {
  return value.replace(/[\\%_]/g, "\\$&");
}

export function parseServiceDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("date must use YYYY-MM-DD");
  const parsed = new Date(`${date}T12:00:00Z`);
  if (Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new Error("date must be a real calendar date");
  }
  return {
    gtfsDate: date.replaceAll("-", ""),
    weekday: ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"][parsed.getUTCDay()],
  };
}

export function parseLocalTime(time) {
  if (!/^\d{1,2}:\d{2}$/.test(time)) throw new Error("afterTime must use HH:MM");
  const [hours, minutes] = time.split(":").map(Number);
  if (hours > 23 || minutes > 59) throw new Error("afterTime must be a valid local time");
  return hours * 3600 + minutes * 60;
}

function displayGtfsTime(value) {
  if (!value) return null;
  const [rawHour, minute] = value.split(":").map(Number);
  const dayOffset = Math.floor(rawHour / 24);
  const hour = rawHour % 24;
  return {
    gtfsTime: value,
    localTime: `${hour % 12 || 12}:${String(minute).padStart(2, "0")} ${hour >= 12 ? "PM" : "AM"}`,
    serviceDayOffset: dayOffset,
  };
}

async function exactStop(db, stopId) {
  return db.prepare(
    `SELECT stop_id, stop_code, stop_name, stop_desc, stop_lat, stop_lon,
            wheelchair_boarding
     FROM stops
     WHERE stop_code = ?1 OR stop_id = ?1
     ORDER BY CASE WHEN stop_code = ?1 THEN 0 ELSE 1 END
     LIMIT 1`,
  ).bind(stopId).first();
}

async function routesForStop(db, stopId) {
  const { results } = await db.prepare(
    `SELECT r.route_id, r.route_short_name, r.route_long_name, r.route_desc,
            r.route_url, r.route_color, a.agency_name
     FROM stop_routes sr
     JOIN routes r ON r.route_id = sr.route_id
     LEFT JOIN agencies a ON a.agency_id = r.agency_id
     WHERE sr.stop_id = ?
     ORDER BY length(r.route_short_name), r.route_short_name`,
  ).bind(stopId).all();
  return results.map(mapRoute);
}

export async function searchStops(db, query, limit) {
  const normalized = normalizeSearchText(query);
  const tokens = normalized.split(" ").filter(Boolean).slice(0, 6);
  if (tokens.length === 0) return [];
  const clauses = tokens.map(() => "s.normalized_name LIKE ? ESCAPE '\\'").join(" AND ");
  const params = tokens.map((token) => `%${escapeLike(token.slice(0, 40))}%`);
  const { results } = await db.prepare(
    `SELECT s.stop_id, s.stop_code, s.stop_name, s.stop_desc, s.stop_lat, s.stop_lon,
            s.wheelchair_boarding, GROUP_CONCAT(r.route_short_name) AS routes
     FROM stops s
     LEFT JOIN stop_routes sr ON sr.stop_id = s.stop_id
     LEFT JOIN routes r ON r.route_id = sr.route_id
     WHERE ${clauses}
     GROUP BY s.stop_id
     ORDER BY CASE WHEN s.normalized_name = ? THEN 0 ELSE 1 END,
              length(s.normalized_name), s.stop_name
     LIMIT ?`,
  ).bind(...params, normalized, limit).all();
  return results;
}

export function publicStop(stop) {
  return mapStop(stop);
}

function distanceMeters(latitude, longitude, stop) {
  const lat1 = latitude * Math.PI / 180;
  const lat2 = stop.stop_lat * Math.PI / 180;
  const dLat = lat2 - lat1;
  const dLon = (stop.stop_lon - longitude) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return Math.round(12_742_000 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

export async function nearbyStopRows(db, latitude, longitude, radiusMeters = 900, limit = 8) {
  const latDelta = radiusMeters / 111_320;
  const lonDelta = radiusMeters / (111_320 * Math.max(Math.cos(latitude * Math.PI / 180), 0.01));
  const { results } = await db.prepare(
    `SELECT s.stop_id, s.stop_code, s.stop_name, s.stop_desc, s.stop_lat, s.stop_lon,
            s.wheelchair_boarding, GROUP_CONCAT(r.route_short_name) AS routes
     FROM stops s
     LEFT JOIN stop_routes sr ON sr.stop_id = s.stop_id
     LEFT JOIN routes r ON r.route_id = sr.route_id
     WHERE s.stop_lat BETWEEN ?1 AND ?2 AND s.stop_lon BETWEEN ?3 AND ?4
     GROUP BY s.stop_id
     LIMIT 100`,
  ).bind(latitude - latDelta, latitude + latDelta, longitude - lonDelta, longitude + lonDelta).all();
  return results.map((stop) => ({
    ...stop,
    distance_meters: distanceMeters(latitude, longitude, stop),
  })).filter((stop) => stop.distance_meters <= radiusMeters)
    .sort((a, b) => a.distance_meters - b.distance_meters)
    .slice(0, limit);
}

async function resolveRoute(db, query, limit = 10) {
  const normalized = normalizeSearchText(query);
  const pattern = `%${escapeLike(normalized.slice(0, 40))}%`;
  const { results } = await db.prepare(
    `SELECT r.route_id, r.route_short_name, r.route_long_name, r.route_desc,
            r.route_url, r.route_color, a.agency_name
     FROM routes r
     LEFT JOIN agencies a ON a.agency_id = r.agency_id
     WHERE lower(r.route_short_name) = lower(?1)
        OR r.route_id = ?1
        OR r.normalized_name LIKE ?2 ESCAPE '\\'
     ORDER BY CASE
       WHEN lower(r.route_short_name) = lower(?1) THEN 0
       WHEN r.route_id = ?1 THEN 1 ELSE 2 END,
       length(r.route_short_name), r.route_short_name
     LIMIT ?3`,
  ).bind(query, pattern, limit).all();
  return results;
}

function registerStopTools(server, env) {
  server.registerTool(
    "search_transit_stops",
    {
      description:
        "Search King County stops by the name or intersection a rider knows, such as '3rd and Pike'. Use this before schedule tools when the rider does not know a stop ID. Similar names may represent opposite sides or directions, so present choices instead of guessing.",
      inputSchema: {
        query: z.string().trim().min(2).max(100),
        limit: z.number().int().min(1).max(10).default(5),
      },
      annotations: READ_ONLY,
    },
    async ({ query, limit }) => {
      const matches = await searchStops(env.TRANSIT_DB, query, limit);
      if (matches.length === 0) return notFound(`No stops matched '${query}'.`);
      return toolResult({
        found: true,
        query,
        stops: matches.map(mapStop),
        note: "Multiple corners may have similar names. Ask the rider to choose when the direction is unclear.",
      });
    },
  );

  server.registerTool(
    "find_nearby_stops",
    {
      description: "Find King County transit stops near coordinates supplied by the rider or client.",
      inputSchema: {
        latitude: z.number().min(-90).max(90),
        longitude: z.number().min(-180).max(180),
        radiusMeters: z.number().int().min(50).max(5000).default(500),
        limit: z.number().int().min(1).max(10).default(5),
      },
      annotations: READ_ONLY,
    },
    async ({ latitude, longitude, radiusMeters, limit }) => {
      const latDelta = radiusMeters / 111_320;
      const lonDelta = radiusMeters / (111_320 * Math.max(Math.cos(latitude * Math.PI / 180), 0.01));
      const { results } = await env.TRANSIT_DB.prepare(
        `SELECT s.stop_id, s.stop_code, s.stop_name, s.stop_desc, s.stop_lat, s.stop_lon,
                s.wheelchair_boarding, GROUP_CONCAT(r.route_short_name) AS routes
         FROM stops s
         LEFT JOIN stop_routes sr ON sr.stop_id = s.stop_id
         LEFT JOIN routes r ON r.route_id = sr.route_id
         WHERE s.stop_lat BETWEEN ?1 AND ?2 AND s.stop_lon BETWEEN ?3 AND ?4
         GROUP BY s.stop_id
         ORDER BY ((s.stop_lat - ?5) * (s.stop_lat - ?5))
                + ((s.stop_lon - ?6) * (s.stop_lon - ?6))
         LIMIT 100`,
      ).bind(
        latitude - latDelta,
        latitude + latDelta,
        longitude - lonDelta,
        longitude + lonDelta,
        latitude,
        longitude,
      ).all();
      const nearby = results.map((stop) => {
        const lat1 = latitude * Math.PI / 180;
        const lat2 = stop.stop_lat * Math.PI / 180;
        const dLat = lat2 - lat1;
        const dLon = (stop.stop_lon - longitude) * Math.PI / 180;
        const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
        return {
          ...mapStop(stop),
          distanceMeters: Math.round(6_371_000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))),
        };
      }).filter((stop) => stop.distanceMeters <= radiusMeters)
        .sort((a, b) => a.distanceMeters - b.distanceMeters)
        .slice(0, limit);
      if (nearby.length === 0) return notFound(`No stops were found within ${radiusMeters} meters.`);
      return toolResult({ found: true, center: { latitude, longitude }, radiusMeters, stops: nearby });
    },
  );

  server.registerTool(
    "find_transit_stop",
    {
      description:
        "Get one exact stop after another tool identifies its public code or GTFS stop ID. Riders usually do not know these identifiers; prefer search_transit_stops for rider-entered names.",
      inputSchema: { stopId: z.string().trim().min(1).max(40) },
      annotations: READ_ONLY,
    },
    async ({ stopId }) => {
      const stop = await exactStop(env.TRANSIT_DB, stopId);
      if (!stop) return notFound(`No stop was found for identifier '${stopId}'.`);
      const routes = await routesForStop(env.TRANSIT_DB, stop.stop_id);
      return toolResult({
        found: true,
        stop: { ...mapStop(stop), routes: routes.map((route) => route.shortName).filter(Boolean) },
      });
    },
  );

  server.registerTool(
    "get_routes_for_stop",
    {
      description: "List the routes serving an exact stop returned by search_transit_stops.",
      inputSchema: { stopId: z.string().trim().min(1).max(40) },
      annotations: READ_ONLY,
    },
    async ({ stopId }) => {
      const stop = await exactStop(env.TRANSIT_DB, stopId);
      if (!stop) return notFound(`No stop was found for identifier '${stopId}'.`);
      return toolResult({ found: true, stop: mapStop(stop), routes: await routesForStop(env.TRANSIT_DB, stop.stop_id) });
    },
  );

  server.registerTool(
    "find_direct_routes",
    {
      description:
        "Lower-level lookup for direct routes between two exact stop IDs. Prefer plan_direct_trip for normal rider questions using place or intersection names.",
      inputSchema: {
        originStopId: z.string().trim().min(1).max(40),
        destinationStopId: z.string().trim().min(1).max(40),
      },
      annotations: READ_ONLY,
    },
    async ({ originStopId, destinationStopId }) => {
      const [origin, destination] = await Promise.all([
        exactStop(env.TRANSIT_DB, originStopId),
        exactStop(env.TRANSIT_DB, destinationStopId),
      ]);
      if (!origin || !destination) {
        return notFound("The origin or destination stop could not be found. Search for both stops again.");
      }
      const { results } = await env.TRANSIT_DB.prepare(
        `SELECT r.route_id, r.route_short_name, r.route_long_name, r.route_desc,
                r.route_url, r.route_color, a.agency_name,
                MIN(t.trip_headsign) AS example_headsign
         FROM stop_times origin_time
         JOIN stop_times destination_time
           ON destination_time.trip_id = origin_time.trip_id
          AND destination_time.stop_sequence > origin_time.stop_sequence
         JOIN trips t ON t.trip_id = origin_time.trip_id
         JOIN routes r ON r.route_id = t.route_id
         LEFT JOIN agencies a ON a.agency_id = r.agency_id
         WHERE origin_time.stop_id = ?1 AND destination_time.stop_id = ?2
         GROUP BY r.route_id
         ORDER BY length(r.route_short_name), r.route_short_name
         LIMIT 20`,
      ).bind(origin.stop_id, destination.stop_id).all();
      return toolResult({
        found: results.length > 0,
        origin: mapStop(origin),
        destination: mapStop(destination),
        message: results.length === 0
          ? "No single direct route was found between these exact stops. This tool does not plan transfers."
          : undefined,
        routes: results.map((route) => ({
          ...mapRoute(route),
          exampleHeadsign: route.example_headsign || null,
        })),
        staticScheduleOnly: true,
      });
    },
  );
}

function placeholders(count) {
  return Array.from({ length: count }, () => "?").join(", ");
}

function mapTripOption(row, includeTimes, realtime = null) {
  const stopFromRow = (prefix) => mapStop({
    stop_id: row[`${prefix}_stop_id`],
    stop_code: row[`${prefix}_stop_code`],
    stop_name: row[`${prefix}_stop_name`],
    stop_desc: row[`${prefix}_stop_desc`],
    stop_lat: row[`${prefix}_stop_lat`],
    stop_lon: row[`${prefix}_stop_lon`],
    wheelchair_boarding: row[`${prefix}_wheelchair_boarding`],
  });
  const option = {
    route: mapRoute(row),
    headsign: row.trip_headsign || row.example_headsign || null,
    boardAt: stopFromRow("origin"),
    exitAt: stopFromRow("destination"),
    stopsTraveled: Number(row.stops_traveled),
  };
  if (includeTimes) {
    option.scheduledDeparture = displayGtfsTime(row.departure_time);
    option.scheduledArrival = displayGtfsTime(row.arrival_time);
    option.scheduledRideMinutes = Math.max(0, Math.round(
      (Number(row.arrival_secs) - Number(row.departure_secs)) / 60,
    ));
    option.wheelchairAccessible = row.wheelchair_accessible === 1 ? true
      : row.wheelchair_accessible === 2 ? false : null;
    option.bikesAllowed = row.bikes_allowed === 1;
    option.realtime = realtime || {
      hasPrediction: false,
      canceled: false,
    };
  }
  return option;
}

export async function planDirectTrip(db, {
  origin, destination, date, afterTime = "00:00", arriveBy, limit = 10,
  originStops = null, destinationStops = null,
}) {
  const [originMatches, destinationMatches] = await Promise.all([
    originStops || searchStops(db, origin, 8),
    destinationStops || searchStops(db, destination, 8),
  ]);
  if (originMatches.length === 0 || destinationMatches.length === 0) {
    return {
      found: false,
      message: "The origin or destination name could not be matched to a transit stop.",
      originMatched: originMatches.length > 0,
      destinationMatched: destinationMatches.length > 0,
      options: [],
    };
  }

  const originIds = originMatches.map((stop) => stop.stop_id);
  const destinationIds = destinationMatches.map((stop) => stop.stop_id);
  const originSlots = placeholders(originIds.length);
  const destinationSlots = placeholders(destinationIds.length);
  let rows;
  if (date) {
    const { gtfsDate, weekday } = parseServiceDate(date);
    const timeThreshold = arriveBy ? parseLocalTime(arriveBy) : parseLocalTime(afterTime);
    const timeClause = arriveBy
      ? "destination_time.arrival_secs <= ?"
      : "origin_time.departure_secs >= ?";
    const timeOrder = arriveBy
      ? "origin_time.departure_secs DESC, destination_time.arrival_secs DESC"
      : "origin_time.departure_secs, destination_time.arrival_secs";
    const { results } = await db.prepare(
      `SELECT r.route_id, r.route_short_name, r.route_long_name, r.route_desc,
              r.route_url, r.route_color, a.agency_name, t.trip_id, t.trip_headsign,
              ? AS service_date, t.wheelchair_accessible, t.bikes_allowed,
              origin_time.departure_time, origin_time.departure_secs,
              destination_time.arrival_time, destination_time.arrival_secs,
              destination_time.stop_sequence - origin_time.stop_sequence AS stops_traveled,
              os.stop_id AS origin_stop_id, os.stop_code AS origin_stop_code,
              os.stop_name AS origin_stop_name, os.stop_desc AS origin_stop_desc,
              os.stop_lat AS origin_stop_lat, os.stop_lon AS origin_stop_lon,
              os.wheelchair_boarding AS origin_wheelchair_boarding,
              ds.stop_id AS destination_stop_id, ds.stop_code AS destination_stop_code,
              ds.stop_name AS destination_stop_name, ds.stop_desc AS destination_stop_desc,
              ds.stop_lat AS destination_stop_lat, ds.stop_lon AS destination_stop_lon,
              ds.wheelchair_boarding AS destination_wheelchair_boarding
       FROM stop_times origin_time
       JOIN stop_times destination_time ON destination_time.trip_id = origin_time.trip_id
         AND destination_time.stop_sequence > origin_time.stop_sequence
       JOIN trips t ON t.trip_id = origin_time.trip_id
       JOIN routes r ON r.route_id = t.route_id
       LEFT JOIN agencies a ON a.agency_id = r.agency_id
       JOIN stops os ON os.stop_id = origin_time.stop_id
       JOIN stops ds ON ds.stop_id = destination_time.stop_id
       WHERE origin_time.stop_id IN (${originSlots})
         AND destination_time.stop_id IN (${destinationSlots})
         AND ${timeClause}
         AND COALESCE(origin_time.pickup_type, 0) != 1
         AND COALESCE(destination_time.drop_off_type, 0) != 1
         AND (
           EXISTS (SELECT 1 FROM service_calendar c
             WHERE c.service_id = t.service_id AND c.start_date <= ? AND c.end_date >= ?
               AND c.${weekday} = 1
               AND NOT EXISTS (SELECT 1 FROM service_exceptions removed
                 WHERE removed.service_id = t.service_id AND removed.date = ?
                   AND removed.exception_type = 2))
           OR EXISTS (SELECT 1 FROM service_exceptions added
             WHERE added.service_id = t.service_id AND added.date = ?
               AND added.exception_type = 1)
         )
       ORDER BY ${timeOrder}
       LIMIT 100`,
    ).bind(gtfsDate, ...originIds, ...destinationIds, timeThreshold, gtfsDate, gtfsDate, gtfsDate, gtfsDate).all();
    rows = results;
  } else {
    const { results } = await db.prepare(
      `SELECT r.route_id, r.route_short_name, r.route_long_name, r.route_desc,
              r.route_url, r.route_color, a.agency_name,
              MIN(t.trip_headsign) AS example_headsign,
              MIN(destination_time.stop_sequence - origin_time.stop_sequence) AS stops_traveled,
              os.stop_id AS origin_stop_id, os.stop_code AS origin_stop_code,
              os.stop_name AS origin_stop_name, os.stop_desc AS origin_stop_desc,
              os.stop_lat AS origin_stop_lat, os.stop_lon AS origin_stop_lon,
              os.wheelchair_boarding AS origin_wheelchair_boarding,
              ds.stop_id AS destination_stop_id, ds.stop_code AS destination_stop_code,
              ds.stop_name AS destination_stop_name, ds.stop_desc AS destination_stop_desc,
              ds.stop_lat AS destination_stop_lat, ds.stop_lon AS destination_stop_lon,
              ds.wheelchair_boarding AS destination_wheelchair_boarding
       FROM stop_times origin_time
       JOIN stop_times destination_time ON destination_time.trip_id = origin_time.trip_id
         AND destination_time.stop_sequence > origin_time.stop_sequence
       JOIN trips t ON t.trip_id = origin_time.trip_id
       JOIN routes r ON r.route_id = t.route_id
       LEFT JOIN agencies a ON a.agency_id = r.agency_id
       JOIN stops os ON os.stop_id = origin_time.stop_id
       JOIN stops ds ON ds.stop_id = destination_time.stop_id
       WHERE origin_time.stop_id IN (${originSlots})
         AND destination_time.stop_id IN (${destinationSlots})
         AND COALESCE(origin_time.pickup_type, 0) != 1
         AND COALESCE(destination_time.drop_off_type, 0) != 1
       GROUP BY r.route_id, os.stop_id, ds.stop_id, t.direction_id
       ORDER BY stops_traveled, length(r.route_short_name), r.route_short_name
       LIMIT 100`,
    ).bind(...originIds, ...destinationIds).all();
    rows = results;
  }

  const realtime = date ? await getRealtimeOverlay(rows) : null;
  const options = [];
  const seen = new Set();
  for (const row of rows) {
    const key = `${row.route_id}|${row.origin_stop_id}|${row.destination_stop_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    options.push(mapTripOption(row, Boolean(date), realtime?.forRow(row)));
    if (options.length === limit) break;
  }
  return {
    found: options.length > 0,
    originQuery: origin,
    destinationQuery: destination,
    matchedOriginStops: originMatches.map(mapStop),
    matchedDestinationStops: destinationMatches.map(mapStop),
    serviceDate: date || null,
    afterTime: date && !arriveBy ? afterTime : null,
    arriveBy: date ? arriveBy || null : null,
    timezone: "America/Los_Angeles",
    realtime: date ? {
      available: realtime.available,
      error: realtime.error || null,
      feedTimestamp: realtime.feedTimestamp || null,
      feedLocalTime: realtime.feedLocalTime || null,
      feedAgeSeconds: realtime.feedAgeSeconds ?? null,
      alerts: realtime.alerts,
      alertsAvailable: realtime.alertsAvailable ?? realtime.available,
      alertsError: realtime.alertsError || null,
    } : { available: false, alerts: [] },
    needsStopNumber: false,
    message: options.length === 0
      ? "No direct static-schedule trip was found among the matched stops."
      : undefined,
    options,
  };
}

async function resolveRiderLocation(env, query) {
  const stops = await searchStops(env.TRANSIT_DB, query, 8);
  if (stops.length > 0) {
    return { query, source: "transit_stop", place: null, stops };
  }
  const places = await searchMapbox(query, env.MAPBOX_ACCESS_TOKEN, 3);
  if (places.length === 0) return { query, source: "mapbox", place: null, stops: [] };
  for (const place of places) {
    const nearby = await nearbyStopRows(env.TRANSIT_DB, place.latitude, place.longitude, 900, 8);
    if (nearby.length > 0) return { query, source: "mapbox", place, alternatives: places.slice(1), stops: nearby };
  }
  return { query, source: "mapbox", place: places[0], alternatives: places.slice(1), stops: [] };
}

export async function planGeneralTrip(env, args) {
  const [originResolution, destinationResolution] = await Promise.all([
    resolveRiderLocation(env, args.origin),
    resolveRiderLocation(env, args.destination),
  ]);
  const result = await planDirectTrip(env.TRANSIT_DB, {
    ...args,
    originStops: originResolution.stops,
    destinationStops: destinationResolution.stops,
  });
  if (result.options.length === 0 && args.date && (args.maxTransfers ?? 1) >= 1
      && originResolution.stops.length && destinationResolution.stops.length) {
    const { gtfsDate, weekday } = parseServiceDate(args.date);
    const transferResult = await planOneTransfer(env.TRANSIT_DB, {
      originStops: originResolution.stops,
      destinationStops: destinationResolution.stops,
      gtfsDate,
      weekday,
      afterSeconds: parseLocalTime(args.afterTime || "00:00"),
      arriveBySeconds: args.arriveBy ? parseLocalTime(args.arriveBy) : null,
      minimumTransferSeconds: (args.minimumTransferMinutes || 3) * 60,
      limit: Math.min(args.limit || 5, 5),
    });
    if (transferResult.options.length) {
      result.found = true;
      result.message = undefined;
      result.options = transferResult.options;
      result.journeyType = "one_transfer";
      result.realtime = transferResult.realtime ? {
        available: transferResult.realtime.available,
        error: transferResult.realtime.error || null,
        feedTimestamp: transferResult.realtime.feedTimestamp || null,
        feedLocalTime: transferResult.realtime.feedLocalTime || null,
        feedAgeSeconds: transferResult.realtime.feedAgeSeconds ?? null,
        alerts: transferResult.realtime.alerts || [],
        alertsAvailable: transferResult.realtime.alertsAvailable ?? transferResult.realtime.available,
        alertsError: transferResult.realtime.alertsError || null,
      } : result.realtime;
    }
  } else if (result.options.length) {
    result.journeyType = "direct";
  }
  if (!result.options.length && args.date && (args.maxTransfers ?? 1) >= 1) {
    result.message = "No direct or one-transfer static-schedule trip was found among the matched stops for that time.";
  }
  if (args.wheelchairRequired) {
    result.options = result.options.filter((option) => option.legs
      ? option.legs.every((tripLeg) => tripLeg.wheelchairAccessible !== false)
      : option.wheelchairAccessible !== false);
    result.found = result.options.length > 0;
    result.accessibilityFilter = "Trips explicitly marked inaccessible are excluded. A null accessibility value means the GTFS feed does not specify accessibility; verify before travel.";
    if (!result.found) result.message = "No matching trip without an explicit wheelchair-accessibility restriction was found for that time.";
  }
  const publicResolution = (resolution) => ({
    query: resolution.query,
    source: resolution.source,
    place: resolution.place,
    alternatives: resolution.alternatives || [],
    nearbyStops: resolution.stops.map((stop) => ({
      ...mapStop(stop),
      distanceMeters: stop.distance_meters ?? null,
    })),
  });
  result.originResolution = publicResolution(originResolution);
  result.destinationResolution = publicResolution(destinationResolution);
  result.locationSearchAttribution = originResolution.source === "mapbox" || destinationResolution.source === "mapbox"
    ? "Location search results copyright Mapbox and its suppliers."
    : null;
  if (originResolution.place && destinationResolution.place) {
    result.approximateStraightLineDistanceMeters = distanceMeters(
      originResolution.place.latitude,
      originResolution.place.longitude,
      {
        stop_lat: destinationResolution.place.latitude,
        stop_lon: destinationResolution.place.longitude,
      },
    );
    result.walkingMayBeSimpler = result.approximateStraightLineDistanceMeters <= 1_200;
    result.distanceIsStraightLineNotWalkingRoute = true;
  }
  for (const option of result.options || []) {
    const boardAt = option.boardAt || option.legs?.[0]?.boardAt;
    const exitAt = option.exitAt || option.legs?.at(-1)?.exitAt;
    const originStop = originResolution.stops.find((stop) => stop.stop_id === boardAt?.stopId);
    const destinationStop = destinationResolution.stops.find((stop) => stop.stop_id === exitAt?.stopId);
    option.walkToBoardingEstimateMeters = originStop?.distance_meters ?? null;
    option.walkFromExitEstimateMeters = destinationStop?.distance_meters ?? null;
  }
  const recommended = result.options?.[0];
  if (recommended && env.PUBLIC_BASE_URL) {
    const firstLeg = recommended.legs?.[0] || recommended;
    const lastLeg = recommended.legs?.at(-1) || recommended;
    const firstRoute = firstLeg.route?.shortName || firstLeg.route?.longName || "Transit";
    const lastRoute = lastLeg.route?.shortName || lastLeg.route?.longName || "Transit";
    const points = [["a", firstLeg.boardAt]];
    if (recommended.transferAt) {
      const arriveAt = recommended.transferAt.arriveAt;
      const boardAt = recommended.transferAt.boardAt;
      if (arriveAt) points.push(["t", arriveAt]);
      if (boardAt && boardAt.stopId !== arriveAt?.stopId) points.push(["t", boardAt]);
    }
    points.push(["b", lastLeg.exitAt]);
    const encodedPoints = points.filter(([, point]) =>
      Number.isFinite(point?.longitude) && Number.isFinite(point?.latitude)).map(([type, point]) =>
      `${type},${point.longitude},${point.latitude}`).join(";");
    if (encodedPoints) {
      result.map = {
        imageUrl: `${env.PUBLIC_BASE_URL}/api/trip-map?v=3&points=${encodeURIComponent(encodedPoints)}`,
        title: "Recommended trip stop locations",
        routeLabel: recommended.legs?.length ? `${firstRoute} to ${lastRoute}` : `Route ${firstRoute}`,
        routeExplanation: recommended.legs?.length
          ? `${firstRoute}: A board, T transfer to ${lastRoute}, B exit`
          : `Route ${firstRoute}: A board, B exit`,
        legend: { a: "Board", t: "Transfer", b: "Exit" },
        routeGeometryAvailable: false,
      };
    }
  }
  if (args.date && result.realtime) {
    const predictionCount = (result.options || []).reduce((count, option) => count
      + (option.legs
        ? option.legs.filter((tripLeg) => tripLeg.realtime?.hasPrediction).length
        : Number(Boolean(option.realtime?.hasPrediction))), 0);
    result.realtime.predictionCount = predictionCount;
    result.realtime.status = !result.realtime.available
      ? "feed_unavailable_use_scheduled_times"
      : predictionCount > 0
        ? "live_predictions_available_use_predicted_times"
        : "feed_available_but_no_prediction_for_these_trips";
  }
  return result;
}

function registerGeneralPlanningTool(server, env) {
  server.registerTool(
    "plan_trip",
    {
      description:
        "Primary rider journey planner for King County. Always use this first for origin-to-destination questions. Inputs may be businesses, landmarks, addresses, intersections, or stop names. Returns direct or one-transfer trips, supports depart-after and arrive-by requests, selects direction-compatible stops, and overlays live predictions, cancellations, alerts, and connection feasibility.",
      inputSchema: {
        origin: z.string().trim().min(2).max(100),
        destination: z.string().trim().min(2).max(100),
        date: z.string().optional().describe("Local service date in YYYY-MM-DD format"),
        afterTime: z.string().default("00:00").describe("Local time in HH:MM 24-hour format"),
        arriveBy: z.string().optional().describe("Optional local arrival deadline in HH:MM 24-hour format"),
        maxTransfers: z.number().int().min(0).max(1).default(1),
        minimumTransferMinutes: z.number().int().min(2).max(30).default(3),
        wheelchairRequired: z.boolean().default(false),
        limit: z.number().int().min(1).max(12).default(8),
      },
      annotations: READ_ONLY,
      _meta: {
        ui: { resourceUri: TRIP_WIDGET_URI },
        "openai/outputTemplate": TRIP_WIDGET_URI,
        "openai/toolInvocation/invoking": "Planning your King County trip...",
        "openai/toolInvocation/invoked": "Trip options ready",
      },
    },
    async (args) => tripToolResult(await planGeneralTrip(env, args)),
  );
}

function registerTripPlanningTool(server, env) {
  server.registerTool(
    "plan_direct_trip",
    {
      description:
        "Plan a direct King County transit trip from the place or intersection names a rider actually uses, such as 'Pend Oreille' to 'Rainier Vista'. Always prefer this tool for 'how do I get from X to Y?' questions. It resolves same-named platforms internally, checks travel direction, and does not require stop numbers. Provide the rider's local date and time to receive live predictions, cancellations, and relevant alerts when available, with static schedules as fallback. It does not plan transfers.",
      inputSchema: {
        origin: z.string().trim().min(2).max(100),
        destination: z.string().trim().min(2).max(100),
        date: z.string().optional().describe("Optional local service date in YYYY-MM-DD format"),
        afterTime: z.string().default("00:00").describe("Local time in HH:MM 24-hour format; used when date is provided"),
        limit: z.number().int().min(1).max(20).default(10),
      },
      annotations: READ_ONLY,
    },
    async ({ origin, destination, date, afterTime, limit }) => {
      const [originMatches, destinationMatches] = await Promise.all([
        searchStops(env.TRANSIT_DB, origin, 8),
        searchStops(env.TRANSIT_DB, destination, 8),
      ]);
      if (originMatches.length === 0 || destinationMatches.length === 0) {
        return notFound("The origin or destination name could not be matched to a transit stop.", {
          originMatched: originMatches.length > 0,
          destinationMatched: destinationMatches.length > 0,
        });
      }

      const originIds = originMatches.map((stop) => stop.stop_id);
      const destinationIds = destinationMatches.map((stop) => stop.stop_id);
      const originSlots = placeholders(originIds.length);
      const destinationSlots = placeholders(destinationIds.length);
      let rows;

      if (date) {
        const { gtfsDate, weekday } = parseServiceDate(date);
        const afterSeconds = parseLocalTime(afterTime);
        const { results } = await env.TRANSIT_DB.prepare(
          `SELECT r.route_id, r.route_short_name, r.route_long_name, r.route_desc,
                  r.route_url, r.route_color, a.agency_name, t.trip_id, t.trip_headsign,
                  ? AS service_date,
                  t.wheelchair_accessible, t.bikes_allowed,
                  origin_time.departure_time, origin_time.departure_secs,
                  destination_time.arrival_time, destination_time.arrival_secs,
                  destination_time.stop_sequence - origin_time.stop_sequence AS stops_traveled,
                  os.stop_id AS origin_stop_id, os.stop_code AS origin_stop_code,
                  os.stop_name AS origin_stop_name, os.stop_desc AS origin_stop_desc,
                  os.stop_lat AS origin_stop_lat, os.stop_lon AS origin_stop_lon,
                  os.wheelchair_boarding AS origin_wheelchair_boarding,
                  ds.stop_id AS destination_stop_id, ds.stop_code AS destination_stop_code,
                  ds.stop_name AS destination_stop_name, ds.stop_desc AS destination_stop_desc,
                  ds.stop_lat AS destination_stop_lat, ds.stop_lon AS destination_stop_lon,
                  ds.wheelchair_boarding AS destination_wheelchair_boarding
           FROM stop_times origin_time
           JOIN stop_times destination_time ON destination_time.trip_id = origin_time.trip_id
             AND destination_time.stop_sequence > origin_time.stop_sequence
           JOIN trips t ON t.trip_id = origin_time.trip_id
           JOIN routes r ON r.route_id = t.route_id
           LEFT JOIN agencies a ON a.agency_id = r.agency_id
           JOIN stops os ON os.stop_id = origin_time.stop_id
           JOIN stops ds ON ds.stop_id = destination_time.stop_id
           WHERE origin_time.stop_id IN (${originSlots})
             AND destination_time.stop_id IN (${destinationSlots})
             AND origin_time.departure_secs >= ?
             AND COALESCE(origin_time.pickup_type, 0) != 1
             AND COALESCE(destination_time.drop_off_type, 0) != 1
             AND (
               EXISTS (SELECT 1 FROM service_calendar c
                 WHERE c.service_id = t.service_id AND c.start_date <= ? AND c.end_date >= ?
                   AND c.${weekday} = 1
                   AND NOT EXISTS (SELECT 1 FROM service_exceptions removed
                     WHERE removed.service_id = t.service_id AND removed.date = ?
                       AND removed.exception_type = 2))
               OR EXISTS (SELECT 1 FROM service_exceptions added
                 WHERE added.service_id = t.service_id AND added.date = ?
                   AND added.exception_type = 1)
             )
           ORDER BY origin_time.departure_secs, destination_time.arrival_secs
           LIMIT 100`,
        ).bind(gtfsDate, ...originIds, ...destinationIds, afterSeconds, gtfsDate, gtfsDate, gtfsDate, gtfsDate).all();
        rows = results;
      } else {
        const { results } = await env.TRANSIT_DB.prepare(
          `SELECT r.route_id, r.route_short_name, r.route_long_name, r.route_desc,
                  r.route_url, r.route_color, a.agency_name,
                  MIN(t.trip_headsign) AS example_headsign,
                  MIN(destination_time.stop_sequence - origin_time.stop_sequence) AS stops_traveled,
                  os.stop_id AS origin_stop_id, os.stop_code AS origin_stop_code,
                  os.stop_name AS origin_stop_name, os.stop_desc AS origin_stop_desc,
                  os.stop_lat AS origin_stop_lat, os.stop_lon AS origin_stop_lon,
                  os.wheelchair_boarding AS origin_wheelchair_boarding,
                  ds.stop_id AS destination_stop_id, ds.stop_code AS destination_stop_code,
                  ds.stop_name AS destination_stop_name, ds.stop_desc AS destination_stop_desc,
                  ds.stop_lat AS destination_stop_lat, ds.stop_lon AS destination_stop_lon,
                  ds.wheelchair_boarding AS destination_wheelchair_boarding
           FROM stop_times origin_time
           JOIN stop_times destination_time ON destination_time.trip_id = origin_time.trip_id
             AND destination_time.stop_sequence > origin_time.stop_sequence
           JOIN trips t ON t.trip_id = origin_time.trip_id
           JOIN routes r ON r.route_id = t.route_id
           LEFT JOIN agencies a ON a.agency_id = r.agency_id
           JOIN stops os ON os.stop_id = origin_time.stop_id
           JOIN stops ds ON ds.stop_id = destination_time.stop_id
           WHERE origin_time.stop_id IN (${originSlots})
             AND destination_time.stop_id IN (${destinationSlots})
             AND COALESCE(origin_time.pickup_type, 0) != 1
             AND COALESCE(destination_time.drop_off_type, 0) != 1
           GROUP BY r.route_id, os.stop_id, ds.stop_id, t.direction_id
           ORDER BY stops_traveled, length(r.route_short_name), r.route_short_name
           LIMIT 100`,
        ).bind(...originIds, ...destinationIds).all();
        rows = results;
      }

      const realtime = date ? await getRealtimeOverlay(rows) : null;
      const options = [];
      const seen = new Set();
      for (const row of rows) {
        const key = `${row.route_id}|${row.origin_stop_id}|${row.destination_stop_id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        options.push(mapTripOption(row, Boolean(date), realtime?.forRow(row)));
        if (options.length === limit) break;
      }
      return toolResult({
        found: options.length > 0,
        originQuery: origin,
        destinationQuery: destination,
        matchedOriginStops: originMatches.map(mapStop),
        matchedDestinationStops: destinationMatches.map(mapStop),
        serviceDate: date || null,
        afterTime: date ? afterTime : null,
        timezone: "America/Los_Angeles",
        scheduledNotRealtime: true,
        realtime: date ? {
          available: realtime.available,
          error: realtime.error || null,
          feedTimestamp: realtime.feedTimestamp || null,
          feedLocalTime: realtime.feedLocalTime || null,
          feedAgeSeconds: realtime.feedAgeSeconds ?? null,
          alerts: realtime.alerts,
        } : {
          available: false,
          reason: "Provide a service date and afterTime to request realtime predictions.",
          alerts: [],
        },
        needsStopNumber: false,
        message: options.length === 0
          ? "No direct static-schedule trip was found among the matched stops. Transfer planning is not supported yet."
          : undefined,
        options,
      });
    },
  );
}

function registerRouteTools(server, env) {
  server.registerTool(
    "search_transit_routes",
    {
      description: "Find King County transit routes by route number, name, or places in the route description.",
      inputSchema: {
        query: z.string().trim().min(1).max(100),
        limit: z.number().int().min(1).max(10).default(5),
      },
      annotations: READ_ONLY,
    },
    async ({ query, limit }) => {
      const routes = await resolveRoute(env.TRANSIT_DB, query, limit);
      if (routes.length === 0) return notFound(`No routes matched '${query}'.`);
      return toolResult({ found: true, query, routes: routes.map(mapRoute) });
    },
  );

  server.registerTool(
    "get_stops_for_route",
    {
      description: "Show an ordered representative stop pattern in each direction for a route number such as '40'.",
      inputSchema: { routeQuery: z.string().trim().min(1).max(100) },
      annotations: READ_ONLY,
    },
    async ({ routeQuery }) => {
      const routes = await resolveRoute(env.TRANSIT_DB, routeQuery, 5);
      if (routes.length === 0) return notFound(`No route matched '${routeQuery}'.`);
      const exact = routes.find((route) =>
        route.route_short_name?.toLowerCase() === routeQuery.toLowerCase() || route.route_id === routeQuery,
      );
      if (!exact && routes.length > 1) {
        return toolResult({
          found: false,
          message: "The route query is ambiguous. Ask the rider to choose a route.",
          routes: routes.map(mapRoute),
        });
      }
      const route = exact || routes[0];
      const { results } = await env.TRANSIT_DB.prepare(
        `WITH representative AS (
           SELECT direction_id, MIN(trip_id) AS trip_id
           FROM trips WHERE route_id = ? GROUP BY direction_id
         )
         SELECT t.direction_id, t.trip_headsign, st.stop_sequence,
                s.stop_id, s.stop_code, s.stop_name, s.stop_lat, s.stop_lon,
                s.wheelchair_boarding
         FROM representative rep
         JOIN trips t ON t.trip_id = rep.trip_id
         JOIN stop_times st ON st.trip_id = rep.trip_id
         JOIN stops s ON s.stop_id = st.stop_id
         ORDER BY t.direction_id, st.stop_sequence`,
      ).bind(route.route_id).all();
      const directions = Object.values(results.reduce((groups, row) => {
        const key = String(row.direction_id ?? "unknown");
        groups[key] ||= { directionId: row.direction_id, headsign: row.trip_headsign || null, stops: [] };
        groups[key].stops.push({ stopSequence: row.stop_sequence, ...mapStop(row) });
        return groups;
      }, {}));
      return toolResult({
        found: true,
        route: mapRoute(route),
        note: "Representative static GTFS patterns; individual trips may vary.",
        directions,
      });
    },
  );
}

function registerScheduleTool(server, env) {
  server.registerTool(
    "get_scheduled_departures",
    {
      description:
        "Get departures from an exact stop on a local calendar date, including live predictions and cancellations when available and clearly labeled static schedules as fallback. First use search_transit_stops for a rider-entered name, then pass its stopId here. Dates and times use America/Los_Angeles.",
      inputSchema: {
        stopId: z.string().trim().min(1).max(40),
        date: z.string().describe("Local service date in YYYY-MM-DD format"),
        afterTime: z.string().default("00:00").describe("Local time in HH:MM 24-hour format"),
        route: z.string().trim().min(1).max(20).optional(),
        limit: z.number().int().min(1).max(30).default(10),
      },
      annotations: READ_ONLY,
    },
    async ({ stopId, date, afterTime, route, limit }) => {
      const stop = await exactStop(env.TRANSIT_DB, stopId);
      if (!stop) return notFound(`No stop was found for identifier '${stopId}'.`);
      const { gtfsDate, weekday } = parseServiceDate(date);
      const afterSeconds = parseLocalTime(afterTime);
      const routeClause = route
        ? "AND (lower(r.route_short_name) = lower(?5) OR r.route_id = ?5)"
        : "";
      const params = [stop.stop_id, gtfsDate, afterSeconds, limit];
      if (route) params.push(route);
      const { results } = await env.TRANSIT_DB.prepare(
        `SELECT st.departure_time, t.trip_id, ?2 AS service_date,
                st.stop_id AS origin_stop_id, st.stop_id AS destination_stop_id,
                t.trip_headsign, t.direction_id,
                t.wheelchair_accessible, t.bikes_allowed,
                r.route_id, r.route_short_name, r.route_long_name
         FROM stop_times st
         JOIN trips t ON t.trip_id = st.trip_id
         JOIN routes r ON r.route_id = t.route_id
         WHERE st.stop_id = ?1 AND st.departure_secs >= ?3
           AND (
             EXISTS (
               SELECT 1 FROM service_calendar c
               WHERE c.service_id = t.service_id
                 AND c.start_date <= ?2 AND c.end_date >= ?2
                 AND c.${weekday} = 1
                 AND NOT EXISTS (
                   SELECT 1 FROM service_exceptions removed
                   WHERE removed.service_id = t.service_id
                     AND removed.date = ?2 AND removed.exception_type = 2
                 )
             )
             OR EXISTS (
               SELECT 1 FROM service_exceptions added
               WHERE added.service_id = t.service_id
                 AND added.date = ?2 AND added.exception_type = 1
             )
           )
           ${routeClause}
         ORDER BY st.departure_secs LIMIT ?4`,
      ).bind(...params).all();
      const realtime = await getRealtimeOverlay(results);
      const departures = results.map((departure) => ({
        routeId: departure.route_id,
        route: departure.route_short_name || departure.route_long_name,
        headsign: departure.trip_headsign || null,
        directionId: departure.direction_id,
        departure: displayGtfsTime(departure.departure_time),
        wheelchairAccessible: departure.wheelchair_accessible === 1,
        bikesAllowed: departure.bikes_allowed === 1,
        realtime: realtime.forRow(departure),
      }));
      return toolResult({
        found: departures.length > 0,
        stop: mapStop(stop),
        serviceDate: date,
        afterTime,
        timezone: "America/Los_Angeles",
        scheduledNotRealtime: true,
        realtime: {
          available: realtime.available,
          error: realtime.error || null,
          feedTimestamp: realtime.feedTimestamp || null,
          feedLocalTime: realtime.feedLocalTime || null,
          feedAgeSeconds: realtime.feedAgeSeconds ?? null,
          alerts: realtime.alerts,
        },
        message: departures.length === 0
          ? "No matching scheduled departures were found in the current static feed."
          : undefined,
        departures,
      });
    },
  );
}

function realtimeSummary(realtime) {
  return {
    available: realtime.available,
    error: realtime.error || null,
    feedTimestamp: realtime.feedTimestamp || null,
    feedLocalTime: realtime.feedLocalTime || null,
    feedAgeSeconds: realtime.feedAgeSeconds ?? null,
    alerts: realtime.alerts || [],
    alertsAvailable: realtime.alertsAvailable ?? realtime.available,
    alertsError: realtime.alertsError || null,
  };
}

function registerRiderStatusTools(server, env) {
  server.registerTool(
    "get_departures_near_location",
    {
      description:
        "Get upcoming scheduled and live-predicted departures near a business, landmark, address, intersection, or stop name. Use for 'what buses are coming near me?' and next-departure questions. Resolves the place internally; never ask the rider for a stop number.",
      inputSchema: {
        location: z.string().trim().min(2).max(100),
        date: z.string().describe("Local service date in YYYY-MM-DD format"),
        afterTime: z.string().describe("Local time in HH:MM 24-hour format"),
        route: z.string().trim().min(1).max(20).optional(),
        limit: z.number().int().min(1).max(20).default(10),
      },
      annotations: READ_ONLY,
    },
    async ({ location, date, afterTime, route, limit }) => {
      const resolution = await resolveRiderLocation(env, location);
      if (!resolution.stops.length) return notFound(`Could not resolve '${location}' to nearby transit stops.`);
      const { gtfsDate, weekday } = parseServiceDate(date);
      const afterSeconds = parseLocalTime(afterTime);
      const ids = resolution.stops.map((stop) => stop.stop_id);
      const routeClause = route ? "AND (lower(r.route_short_name) = lower(?) OR r.route_id = ?)" : "";
      const params = [...ids, afterSeconds, gtfsDate, gtfsDate, gtfsDate, gtfsDate];
      if (route) params.push(route, route);
      params.push(limit);
      const { results } = await env.TRANSIT_DB.prepare(
        `SELECT st.departure_time, st.departure_secs, t.trip_id, ? AS service_date,
                st.stop_id AS origin_stop_id, st.stop_id AS destination_stop_id,
                t.trip_headsign, t.direction_id, t.wheelchair_accessible, t.bikes_allowed,
                r.route_id, r.route_short_name, r.route_long_name,
                s.stop_code, s.stop_name, s.stop_lat, s.stop_lon
         FROM stop_times st
         JOIN trips t ON t.trip_id = st.trip_id
         JOIN routes r ON r.route_id = t.route_id
         JOIN stops s ON s.stop_id = st.stop_id
         WHERE st.stop_id IN (${placeholders(ids.length)}) AND st.departure_secs >= ?
           AND (
             EXISTS (SELECT 1 FROM service_calendar c WHERE c.service_id = t.service_id
               AND c.start_date <= ? AND c.end_date >= ? AND c.${weekday} = 1
               AND NOT EXISTS (SELECT 1 FROM service_exceptions removed
                 WHERE removed.service_id = t.service_id AND removed.date = ? AND removed.exception_type = 2))
             OR EXISTS (SELECT 1 FROM service_exceptions added
               WHERE added.service_id = t.service_id AND added.date = ? AND added.exception_type = 1)
           ) ${routeClause}
         ORDER BY st.departure_secs LIMIT ?`,
      ).bind(gtfsDate, ...params).all();
      const realtime = await getRealtimeOverlay(results);
      return toolResult({
        found: results.length > 0,
        locationResolution: {
          query: location, source: resolution.source, place: resolution.place,
          nearbyStops: resolution.stops.map((stop) => ({ ...mapStop(stop), distanceMeters: stop.distance_meters ?? null })),
        },
        serviceDate: date,
        afterTime,
        timezone: "America/Los_Angeles",
        realtime: realtimeSummary(realtime),
        departures: results.map((row) => ({
          route: row.route_short_name || row.route_long_name,
          routeId: row.route_id,
          headsign: row.trip_headsign || null,
          stop: {
            stopId: row.origin_stop_id, stopCode: row.stop_code, name: row.stop_name,
            latitude: row.stop_lat, longitude: row.stop_lon,
          },
          scheduledDeparture: displayGtfsTime(row.departure_time),
          realtime: realtime.forRow(row),
          wheelchairAccessible: row.wheelchair_accessible === 1 ? true
            : row.wheelchair_accessible === 2 ? false : null,
          bikesAllowed: row.bikes_allowed === 1,
        })),
      });
    },
  );

  server.registerTool(
    "get_transit_alerts",
    {
      description:
        "Find current King County transit disruptions for a route and/or general location. Use for questions about delays, detours, closed or relocated stops, and whether a route is affected today.",
      inputSchema: {
        route: z.string().trim().min(1).max(40).optional(),
        location: z.string().trim().min(2).max(100).optional(),
      },
      annotations: READ_ONLY,
    },
    async ({ route, location }) => {
      if (!route && !location) return notFound("Provide a route or location to check for alerts.");
      const routes = route ? await resolveRoute(env.TRANSIT_DB, route, 5) : [];
      const resolution = location ? await resolveRiderLocation(env, location) : null;
      const alerts = await getAlertsFor({
        routeIds: routes.map((item) => item.route_id),
        stopIds: resolution?.stops.map((stop) => stop.stop_id) || [],
      });
      return toolResult({
        found: alerts.alerts.length > 0,
        routes: routes.map(mapRoute),
        locationResolution: resolution ? {
          query: location, source: resolution.source, place: resolution.place,
          nearbyStops: resolution.stops.map(mapStop),
        } : null,
        realtime: alerts,
        message: alerts.alerts.length ? undefined : "No matching active alerts were found in the current feed.",
      });
    },
  );

  server.registerTool(
    "locate_live_vehicles",
    {
      description:
        "Locate vehicles currently reporting on a King County transit route. Use for 'where is the bus?' questions. Returns live coordinates, direction, next stop, occupancy status when reported, and feed freshness; it does not guarantee the vehicle is the rider's intended trip.",
      inputSchema: {
        route: z.string().trim().min(1).max(40),
      },
      annotations: READ_ONLY,
    },
    async ({ route }) => {
      const matches = await resolveRoute(env.TRANSIT_DB, route, 5);
      if (!matches.length) return notFound(`No route matched '${route}'.`);
      const exact = matches.find((item) => item.route_short_name?.toLowerCase() === route.toLowerCase()
        || item.route_id === route);
      if (!exact && matches.length > 1) {
        return toolResult({ found: false, needsClarification: true, routes: matches.map(mapRoute) });
      }
      const selected = exact || matches[0];
      const live = await getLiveVehicles([selected.route_id]);
      const stopIds = [...new Set(live.vehicles.map((vehicle) => vehicle.nextStopId).filter(Boolean))];
      let stopNames = new Map();
      if (stopIds.length) {
        const { results } = await env.TRANSIT_DB.prepare(
          `SELECT stop_id, stop_name FROM stops WHERE stop_id IN (${placeholders(stopIds.length)})`,
        ).bind(...stopIds).all();
        stopNames = new Map(results.map((stop) => [String(stop.stop_id), stop.stop_name]));
      }
      return toolResult({
        found: live.vehicles.length > 0,
        route: mapRoute(selected),
        realtime: {
          available: live.available,
          error: live.error || null,
          feedTimestamp: live.feedTimestamp || null,
          feedLocalTime: live.feedLocalTime || null,
          feedAgeSeconds: live.feedAgeSeconds ?? null,
        },
        vehicles: live.vehicles.map((vehicle) => ({
          ...vehicle,
          nextStopName: stopNames.get(String(vehicle.nextStopId)) || null,
        })),
      });
    },
  );
}

export function createTransitServer(env) {
  const server = new McpServer({ name: "king-county-transit", version: "1.0.0" });
  for (const [index, widgetUri] of TRIP_WIDGET_URIS.entries()) {
    server.registerResource(
      index === 0 ? "king-county-trip-card" : `king-county-trip-card-compat-v${4 - index}`,
      widgetUri,
      { title: "King County trip card", mimeType: "text/html;profile=mcp-app" },
      async () => ({
      contents: [{
        uri: widgetUri,
        mimeType: "text/html;profile=mcp-app",
        text: TRIP_WIDGET_HTML,
        _meta: {
          ui: {
            prefersBorder: true,
            csp: {
              connectDomains: [],
              resourceDomains: ["https://delicate-lab-e795.saharsh-bhargava.workers.dev"],
            },
          },
          "openai/widgetPrefersBorder": true,
          "openai/widgetCSP": {
            connect_domains: [],
            resource_domains: ["https://delicate-lab-e795.saharsh-bhargava.workers.dev"],
          },
        },
        }],
      }),
    );
  }
  registerGeneralPlanningTool(server, env);
  registerRiderStatusTools(server, env);
  registerRouteTools(server, env);
  return server;
}
