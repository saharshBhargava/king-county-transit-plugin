import { nearbyStopRows, planGeneralTrip, publicStop, searchStops } from "./transit.js";

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
};

const MAP_POINT_TYPES = new Set(["a", "t", "b"]);

async function tripMap(request, env) {
  if (!env.MAPBOX_ACCESS_TOKEN) return json({ error: "Map rendering is not configured." }, 503);
  const url = new URL(request.url);
  const rawPoints = (url.searchParams.get("points") || "").split(";").filter(Boolean);
  if (rawPoints.length < 2 || rawPoints.length > 6) {
    return json({ error: "Provide between two and six map points." }, 400);
  }
  const points = rawPoints.map((raw) => {
    const [type, longitudeText, latitudeText] = raw.split(",");
    const longitude = Number(longitudeText);
    const latitude = Number(latitudeText);
    if (!MAP_POINT_TYPES.has(type) || !Number.isFinite(longitude) || !Number.isFinite(latitude)
        || longitude < -122.8 || longitude > -120.8 || latitude < 46.8 || latitude > 48.1) {
      throw new Error("Map points must be valid King County-area coordinates.");
    }
    return { type, longitude, latitude };
  });
  const colors = { a: "176b3a", t: "d97706", b: "1d4ed8" };
  const overlay = points.map((point) =>
    `pin-l-${point.type}+${colors[point.type]}(${point.longitude.toFixed(6)},${point.latitude.toFixed(6)})`).join(",");
  const mapboxUrl = new URL(
    `https://api.mapbox.com/styles/v1/mapbox/streets-v12/static/${overlay}/auto/700x240@2x`,
  );
  mapboxUrl.searchParams.set("padding", "44");
  mapboxUrl.searchParams.set("access_token", env.MAPBOX_ACCESS_TOKEN);
  const upstream = await fetch(mapboxUrl, {
    headers: { Accept: "image/avif,image/webp,image/png,image/*" },
    cf: { cacheEverything: true, cacheTtl: 300 },
    signal: AbortSignal.timeout(8_000),
  });
  if (!upstream.ok || !upstream.body) {
    console.warn({ message: "Mapbox static map failed", status: upstream.status });
    return json({ error: "The trip map is temporarily unavailable." }, 502);
  }
  return new Response(upstream.body, {
    status: 200,
    headers: {
      "content-type": upstream.headers.get("content-type") || "image/png",
      "cache-control": "public, max-age=300",
      "access-control-allow-origin": "*",
      "x-content-type-options": "nosniff",
    },
  });
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

function boundedNumber(value, fallback, min, max) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
}

async function nearbyStops(db, latitude, longitude, radiusMeters = 600, limit = 6) {
  const rows = await nearbyStopRows(db, latitude, longitude, radiusMeters, limit);
  return rows.map((row) => ({ ...publicStop(row), distanceMeters: row.distance_meters }));
}

export async function handleApi(request, env) {
  const url = new URL(request.url);
  try {
    if (request.method === "GET" && url.pathname === "/api/trip-map") {
      return await tripMap(request, env);
    }
    if (request.method === "GET" && url.pathname === "/api/stops/search") {
      const query = (url.searchParams.get("q") || "").trim();
      if (query.length < 2) return json({ error: "Enter at least two characters." }, 400);
      const stops = await searchStops(env.TRANSIT_DB, query.slice(0, 100), 8);
      return json({ stops: stops.map(publicStop) });
    }
    if (request.method === "GET" && url.pathname === "/api/stops/nearby") {
      const latitude = Number(url.searchParams.get("latitude"));
      const longitude = Number(url.searchParams.get("longitude"));
      if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
        return json({ error: "Valid latitude and longitude are required." }, 400);
      }
      return json({ stops: await nearbyStops(env.TRANSIT_DB, latitude, longitude) });
    }
    if (request.method === "POST" && url.pathname === "/api/trips/direct") {
      if (Number(request.headers.get("content-length") || 0) > 16_384) {
        return json({ error: "Request body is too large." }, 413);
      }
      const body = await request.json();
      const origin = String(body.origin || "").trim();
      const destination = String(body.destination || "").trim();
      if (origin.length < 2 || destination.length < 2) {
        return json({ error: "Origin and destination are required." }, 400);
      }
      const result = await planGeneralTrip(env, {
        origin: origin.slice(0, 100),
        destination: destination.slice(0, 100),
        date: body.date ? String(body.date) : undefined,
        afterTime: body.afterTime ? String(body.afterTime) : "00:00",
        arriveBy: body.arriveBy ? String(body.arriveBy) : undefined,
        maxTransfers: boundedNumber(body.maxTransfers, 1, 0, 1),
        minimumTransferMinutes: boundedNumber(body.minimumTransferMinutes, 3, 2, 30),
        wheelchairRequired: body.wheelchairRequired === true,
        limit: boundedNumber(body.limit, 8, 1, 12),
      });
      return json(result);
    }
    return json({ error: "API route not found." }, 404);
  } catch (error) {
    console.error({ message: "Transit API request failed", path: url.pathname, error: String(error) });
    return json({ error: error instanceof Error ? error.message : "Request failed." }, 400);
  }
}
