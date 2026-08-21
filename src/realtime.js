const TRIP_UPDATES_URL =
  "https://s3.amazonaws.com/kcm-alerts-realtime-prod/tripupdates_enhanced.json";
const ALERTS_URL =
  "https://s3.amazonaws.com/kcm-alerts-realtime-prod/alerts_enhanced.json";
const VEHICLE_POSITIONS_URL =
  "https://s3.amazonaws.com/kcm-alerts-realtime-prod/vehiclepositions_enhanced.json";
const MAX_FEED_BYTES = 12_000_000;

async function fetchFeed(url) {
  let lastError;
  for (const timeoutMs of [7_500, 4_500]) {
    try {
      const response = await fetch(url, {
        headers: { Accept: "application/json" },
        cf: { cacheEverything: true, cacheTtl: 20 },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) throw new Error(`Realtime feed returned HTTP ${response.status}`);
      const length = Number(response.headers.get("content-length") || 0);
      if (length > MAX_FEED_BYTES) throw new Error("Realtime feed exceeded the size limit");
      return await response.json();
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

function englishText(field) {
  const translations = field?.translation;
  if (!Array.isArray(translations)) return null;
  return translations.find((item) => item.language === "en")?.text
    || translations[0]?.text
    || null;
}

function localTime(timestamp) {
  if (!timestamp) return null;
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(Number(timestamp) * 1000));
}

function prediction(event, feedTimestamp) {
  if (!event?.time) return null;
  return {
    source: "realtime",
    unixTimestamp: Number(event.time),
    localTime: localTime(event.time),
    delaySeconds: Number(event.delay || 0),
    delayMinutes: Math.round(Number(event.delay || 0) / 60),
    feedTimestamp: Number(feedTimestamp),
  };
}

export async function getRealtimeOverlay(rows) {
  try {
    const [tripResult, alertResult] = await Promise.allSettled([
      fetchFeed(TRIP_UPDATES_URL),
      fetchFeed(ALERTS_URL),
    ]);
    if (tripResult.status === "rejected") throw tripResult.reason;
    const tripFeed = tripResult.value;
    const alertFeed = alertResult.status === "fulfilled" ? alertResult.value : { entity: [] };
    const updates = new Map(
      (tripFeed.entity || [])
        .filter((entity) => entity.trip_update?.trip?.trip_id)
        .map((entity) => [String(entity.trip_update.trip.trip_id), entity.trip_update]),
    );
    const nowSeconds = Math.floor(Date.now() / 1000);
    const feedTimestamp = Number(tripFeed.header?.timestamp || 0);
    const rowTripIds = new Set(rows.map((row) => String(row.trip_id)));
    const routeIds = new Set(rows.map((row) => String(row.route_id)));
    const stopIds = new Set(rows.flatMap((row) => [
      String(row.origin_stop_id), String(row.destination_stop_id),
    ]));
    const alerts = (alertFeed.entity || []).filter((entity) => {
      const alert = entity.alert;
      if (!alert) return false;
      const active = !alert.active_period?.length || alert.active_period.some((period) =>
        (!period.start || Number(period.start) <= nowSeconds)
        && (!period.end || Number(period.end) >= nowSeconds));
      if (!active) return false;
      return (alert.informed_entity || []).some((informed) => {
        const identifiers = [
          informed.trip?.trip_id ? rowTripIds.has(String(informed.trip.trip_id)) : null,
          informed.route_id ? routeIds.has(String(informed.route_id)) : null,
          informed.stop_id ? stopIds.has(String(informed.stop_id)) : null,
        ].filter((matched) => matched !== null);
        return identifiers.length > 0 && identifiers.every(Boolean);
      });
    }).map((entity) => ({
      id: entity.id,
      severity: entity.alert.severity_level || null,
      effect: entity.alert.effect_detail || entity.alert.effect || null,
      title: englishText(entity.alert.header_text) || englishText(entity.alert.short_header_text),
      description: englishText(entity.alert.description_text),
      timeframe: englishText(entity.alert.timeframe_text),
      url: englishText(entity.alert.url),
    }));

    return {
      available: true,
      feedTimestamp,
      feedLocalTime: localTime(feedTimestamp),
      feedAgeSeconds: feedTimestamp ? Math.max(0, nowSeconds - feedTimestamp) : null,
      alerts,
      alertsAvailable: alertResult.status === "fulfilled",
      alertsError: alertResult.status === "rejected"
        ? "Service alerts are temporarily unavailable; trip predictions are still live."
        : null,
      forRow(row) {
        const update = updates.get(String(row.trip_id));
        if (!update || (update.trip.start_date && update.trip.start_date !== row.service_date)) {
          return { hasPrediction: false, canceled: false };
        }
        const canceled = update.trip.schedule_relationship === "CANCELED";
        const stopUpdates = update.stop_time_update || [];
        const origin = stopUpdates.find((item) => String(item.stop_id) === String(row.origin_stop_id));
        const destination = stopUpdates.find((item) =>
          String(item.stop_id) === String(row.destination_stop_id));
        return {
          hasPrediction: Boolean(origin?.departure?.time || destination?.arrival?.time),
          canceled,
          originStopSkipped: origin?.schedule_relationship === "SKIPPED",
          destinationStopSkipped: destination?.schedule_relationship === "SKIPPED",
          predictedDeparture: prediction(origin?.departure || origin?.arrival, feedTimestamp),
          predictedArrival: prediction(destination?.arrival || destination?.departure, feedTimestamp),
        };
      },
    };
  } catch (error) {
    console.warn({ message: "King County realtime feed unavailable", error: String(error) });
    return {
      available: false,
      error: "Realtime data is temporarily unavailable; scheduled times are still shown.",
      alerts: [],
      forRow() {
        return { hasPrediction: false, canceled: false };
      },
    };
  }
}

export async function getLiveVehicles(routeIds) {
  try {
    const feed = await fetchFeed(VEHICLE_POSITIONS_URL);
    const routeSet = new Set(routeIds.map(String));
    const nowSeconds = Math.floor(Date.now() / 1000);
    const feedTimestamp = Number(feed.header?.timestamp || 0);
    return {
      available: true,
      feedTimestamp,
      feedLocalTime: localTime(feedTimestamp),
      feedAgeSeconds: feedTimestamp ? Math.max(0, nowSeconds - feedTimestamp) : null,
      vehicles: (feed.entity || []).filter((entity) =>
        routeSet.has(String(entity.vehicle?.trip?.route_id))).map((entity) => {
        const vehicle = entity.vehicle;
        return {
          vehicleId: vehicle.vehicle?.id || null,
          label: vehicle.vehicle?.label || null,
          tripId: vehicle.trip?.trip_id || null,
          directionId: vehicle.trip?.direction_id ?? null,
          latitude: vehicle.position?.latitude,
          longitude: vehicle.position?.longitude,
          currentStatus: vehicle.current_status || null,
          nextStopId: vehicle.stop_id || null,
          occupancyStatus: vehicle.occupancy_status || null,
          vehicleTimestamp: Number(vehicle.timestamp || 0),
          vehicleLocalTime: localTime(vehicle.timestamp),
          mapUrl: vehicle.position
            ? `https://www.google.com/maps?q=${vehicle.position.latitude},${vehicle.position.longitude}`
            : null,
        };
      }),
    };
  } catch (error) {
    return { available: false, error: String(error), vehicles: [] };
  }
}

export async function getAlertsFor({ routeIds = [], stopIds = [] }) {
  try {
    const feed = await fetchFeed(ALERTS_URL);
    const routes = new Set(routeIds.map(String));
    const stops = new Set(stopIds.map(String));
    const nowSeconds = Math.floor(Date.now() / 1000);
    const alerts = (feed.entity || []).filter((entity) => {
      const alert = entity.alert;
      const active = alert && (!alert.active_period?.length || alert.active_period.some((period) =>
        (!period.start || Number(period.start) <= nowSeconds)
        && (!period.end || Number(period.end) >= nowSeconds)));
      if (!active) return false;
      return (alert.informed_entity || []).some((item) =>
        (item.route_id && routes.has(String(item.route_id)))
        || (item.stop_id && stops.has(String(item.stop_id))));
    }).map((entity) => ({
      id: entity.id,
      severity: entity.alert.severity_level || null,
      effect: entity.alert.effect_detail || entity.alert.effect || null,
      title: englishText(entity.alert.header_text) || englishText(entity.alert.short_header_text),
      description: englishText(entity.alert.description_text),
      timeframe: englishText(entity.alert.timeframe_text),
      url: englishText(entity.alert.url),
    }));
    const timestamp = Number(feed.header?.timestamp || 0);
    return { available: true, feedTimestamp: timestamp, feedAgeSeconds: timestamp ? nowSeconds - timestamp : null, alerts };
  } catch (error) {
    return { available: false, error: String(error), alerts: [] };
  }
}
