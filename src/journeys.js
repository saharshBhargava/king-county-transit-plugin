import { getRealtimeOverlay } from "./realtime.js";

function slots(count) {
  return Array.from({ length: count }, () => "?").join(", ");
}

function activeServiceSql(weekday) {
  return `(
    EXISTS (SELECT 1 FROM service_calendar c
      WHERE c.service_id = t.service_id AND c.start_date <= ? AND c.end_date >= ?
        AND c.${weekday} = 1
        AND NOT EXISTS (SELECT 1 FROM service_exceptions removed
          WHERE removed.service_id = t.service_id AND removed.date = ? AND removed.exception_type = 2))
    OR EXISTS (SELECT 1 FROM service_exceptions added
      WHERE added.service_id = t.service_id AND added.date = ? AND added.exception_type = 1)
  )`;
}

function clock(value) {
  if (!value) return null;
  const [rawHour, minute] = value.split(":").map(Number);
  const hour = rawHour % 24;
  return {
    gtfsTime: value,
    localTime: `${hour % 12 || 12}:${String(minute).padStart(2, "0")} ${hour >= 12 ? "PM" : "AM"}`,
    serviceDayOffset: Math.floor(rawHour / 24),
  };
}

function stop(row, prefix) {
  const latitude = row[`${prefix}_lat`];
  const longitude = row[`${prefix}_lon`];
  return {
    stopId: row[`${prefix}_id`],
    stopCode: row[`${prefix}_code`] || null,
    name: row[`${prefix}_name`],
    latitude,
    longitude,
    mapUrl: `https://www.google.com/maps?q=${latitude},${longitude}`,
  };
}

function distanceMeters(a, b) {
  const radians = (degrees) => degrees * Math.PI / 180;
  const lat1 = radians(Number(a.latitude));
  const lat2 = radians(Number(b.latitude));
  const deltaLat = lat2 - lat1;
  const deltaLon = radians(Number(b.longitude) - Number(a.longitude));
  const value = Math.sin(deltaLat / 2) ** 2
    + Math.cos(lat1) * Math.cos(lat2) * Math.sin(deltaLon / 2) ** 2;
  return 6_371_000 * 2 * Math.atan2(Math.sqrt(value), Math.sqrt(1 - value));
}

function leg(row, prefix, realtime) {
  return {
    route: {
      routeId: row[`${prefix}_route_id`],
      shortName: row[`${prefix}_route_short_name`] || null,
      longName: row[`${prefix}_route_long_name`] || null,
      description: row[`${prefix}_route_desc`] || null,
      agency: row[`${prefix}_agency_name`] || null,
    },
    headsign: row[`${prefix}_headsign`] || null,
    boardAt: stop(row, `${prefix}_origin`),
    exitAt: stop(row, `${prefix}_destination`),
    scheduledDeparture: clock(row[`${prefix}_departure_time`]),
    scheduledArrival: clock(row[`${prefix}_arrival_time`]),
    scheduledRideMinutes: Math.max(0, Math.round(
      (row[`${prefix}_arrival_secs`] - row[`${prefix}_departure_secs`]) / 60,
    )),
    wheelchairAccessible: row[`${prefix}_wheelchair_accessible`] === 1 ? true
      : row[`${prefix}_wheelchair_accessible`] === 2 ? false : null,
    realtime,
  };
}

export async function planOneTransfer(db, {
  originStops, destinationStops, gtfsDate, weekday, afterSeconds, arriveBySeconds, limit = 5,
  minimumTransferSeconds = 180, maximumTransferWalkMeters = 350,
}) {
  const originIds = originStops.map((item) => item.stop_id);
  const destinationIds = destinationStops.map((item) => item.stop_id);
  const serviceSql = activeServiceSql(weekday);
  const firstTimeClause = arriveBySeconds == null
    ? "origin_time.departure_secs >= ?"
    : "origin_time.departure_secs <= ?";
  const firstThreshold = arriveBySeconds ?? afterSeconds;
  const { results: firstRows } = await db.prepare(
    `SELECT t.trip_id AS first_trip_id, t.trip_headsign AS first_headsign,
            r.route_id AS first_route_id, r.route_short_name AS first_route_short_name,
            r.route_long_name AS first_route_long_name, r.route_desc AS first_route_desc,
            a.agency_name AS first_agency_name,
            t.wheelchair_accessible AS first_wheelchair_accessible,
            origin_time.departure_time AS first_departure_time,
            origin_time.departure_secs AS first_departure_secs,
            transfer_time.arrival_time AS first_arrival_time,
            transfer_time.arrival_secs AS first_arrival_secs,
            os.stop_id AS first_origin_id, os.stop_code AS first_origin_code,
            os.stop_name AS first_origin_name, os.stop_lat AS first_origin_lat, os.stop_lon AS first_origin_lon,
            xs.stop_id AS first_destination_id, xs.stop_code AS first_destination_code,
            xs.stop_name AS first_destination_name, xs.stop_lat AS first_destination_lat,
            xs.stop_lon AS first_destination_lon
     FROM stop_times origin_time
     JOIN stop_times transfer_time ON transfer_time.trip_id = origin_time.trip_id
       AND transfer_time.stop_sequence > origin_time.stop_sequence
     JOIN trips t ON t.trip_id = origin_time.trip_id
     JOIN routes r ON r.route_id = t.route_id
     LEFT JOIN agencies a ON a.agency_id = r.agency_id
     JOIN stops os ON os.stop_id = origin_time.stop_id
     JOIN stops xs ON xs.stop_id = transfer_time.stop_id
     WHERE origin_time.stop_id IN (${slots(originIds.length)})
       AND ${firstTimeClause}
       AND COALESCE(origin_time.pickup_type, 0) != 1
       AND COALESCE(transfer_time.drop_off_type, 0) != 1
       AND ${serviceSql}
     ORDER BY origin_time.departure_secs ${arriveBySeconds == null ? "ASC" : "DESC"}
     LIMIT 800`,
  ).bind(...originIds, firstThreshold, gtfsDate, gtfsDate, gtfsDate, gtfsDate).all();
  if (firstRows.length === 0) return { options: [], realtime: null };

  const transferIds = new Set(firstRows.map((row) => String(row.first_destination_id)));
  const minimumTransferDeparture = Math.min(...firstRows.map((row) => row.first_arrival_secs))
    + minimumTransferSeconds;
  const secondArrivalClause = arriveBySeconds == null ? "" : "AND destination_time.arrival_secs <= ?";
  const secondParams = [
    ...destinationIds, minimumTransferDeparture,
    ...(arriveBySeconds == null ? [] : [arriveBySeconds]),
    gtfsDate, gtfsDate, gtfsDate, gtfsDate,
  ];
  const { results: secondRows } = await db.prepare(
    `SELECT t.trip_id AS second_trip_id, t.trip_headsign AS second_headsign,
            r.route_id AS second_route_id, r.route_short_name AS second_route_short_name,
            r.route_long_name AS second_route_long_name, r.route_desc AS second_route_desc,
            a.agency_name AS second_agency_name,
            t.wheelchair_accessible AS second_wheelchair_accessible,
            transfer_time.departure_time AS second_departure_time,
            transfer_time.departure_secs AS second_departure_secs,
            destination_time.arrival_time AS second_arrival_time,
            destination_time.arrival_secs AS second_arrival_secs,
            xs.stop_id AS second_origin_id, xs.stop_code AS second_origin_code,
            xs.stop_name AS second_origin_name, xs.stop_lat AS second_origin_lat, xs.stop_lon AS second_origin_lon,
            ds.stop_id AS second_destination_id, ds.stop_code AS second_destination_code,
            ds.stop_name AS second_destination_name, ds.stop_lat AS second_destination_lat,
            ds.stop_lon AS second_destination_lon
     FROM stop_times transfer_time
     JOIN stop_times destination_time ON destination_time.trip_id = transfer_time.trip_id
       AND destination_time.stop_sequence > transfer_time.stop_sequence
     JOIN trips t ON t.trip_id = transfer_time.trip_id
     JOIN routes r ON r.route_id = t.route_id
     LEFT JOIN agencies a ON a.agency_id = r.agency_id
     JOIN stops xs ON xs.stop_id = transfer_time.stop_id
     JOIN stops ds ON ds.stop_id = destination_time.stop_id
     WHERE destination_time.stop_id IN (${slots(destinationIds.length)})
       AND transfer_time.departure_secs >= ? ${secondArrivalClause}
       AND COALESCE(transfer_time.pickup_type, 0) != 1
       AND COALESCE(destination_time.drop_off_type, 0) != 1
       AND ${serviceSql}
     ORDER BY destination_time.arrival_secs
     LIMIT 800`,
  ).bind(...secondParams).all();

  console.info({
    message: "One-transfer candidate search",
    firstLegRows: firstRows.length,
    transferAlightStops: transferIds.size,
    secondLegRows: secondRows.length,
  });

  const pairs = [];
  for (const first of firstRows) {
    for (const second of secondRows) {
      const meters = Math.round(distanceMeters(
        { latitude: first.first_destination_lat, longitude: first.first_destination_lon },
        { latitude: second.second_origin_lat, longitude: second.second_origin_lon },
      ));
      if (meters > maximumTransferWalkMeters) continue;
      const link = { meters };
      if (first.first_trip_id === second.second_trip_id) continue;
      if (first.first_route_id === second.second_route_id) continue;
      const waitSeconds = second.second_departure_secs - first.first_arrival_secs;
      const walkingSeconds = Math.ceil(link.meters / 1.2);
      if (waitSeconds < minimumTransferSeconds + walkingSeconds || waitSeconds > 3_600) continue;
      if (arriveBySeconds != null && second.second_arrival_secs > arriveBySeconds) continue;
      pairs.push({
        ...first, ...second, waitSeconds, transferLink: link, walkingSeconds,
        totalSeconds: second.second_arrival_secs - first.first_departure_secs,
      });
    }
  }
  pairs.sort((a, b) => arriveBySeconds == null
    ? a.second_arrival_secs - b.second_arrival_secs || a.totalSeconds - b.totalSeconds
    : b.first_departure_secs - a.first_departure_secs || a.totalSeconds - b.totalSeconds);
  const chosen = [];
  const seen = new Set();
  for (const pair of pairs) {
    const key = `${pair.first_route_id}|${pair.second_route_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    chosen.push(pair);
    if (chosen.length === limit) break;
  }
  const overlayRows = chosen.flatMap((pair) => [{
    trip_id: pair.first_trip_id, route_id: pair.first_route_id,
    origin_stop_id: pair.first_origin_id, destination_stop_id: pair.first_destination_id,
    service_date: gtfsDate,
  }, {
    trip_id: pair.second_trip_id, route_id: pair.second_route_id,
    origin_stop_id: pair.second_origin_id, destination_stop_id: pair.second_destination_id,
    service_date: gtfsDate,
  }]);
  const realtime = chosen.length ? await getRealtimeOverlay(overlayRows) : null;
  const options = chosen.map((pair) => {
    const firstRealtime = realtime.forRow(overlayRows.find((row) => row.trip_id === pair.first_trip_id));
    const secondRealtime = realtime.forRow(overlayRows.find((row) => row.trip_id === pair.second_trip_id));
    const predictedArrival = firstRealtime.predictedArrival?.unixTimestamp;
    const predictedDeparture = secondRealtime.predictedDeparture?.unixTimestamp;
    const liveBufferSeconds = predictedArrival && predictedDeparture
      ? predictedDeparture - predictedArrival : null;
    const canceled = firstRealtime.canceled || secondRealtime.canceled;
    return {
      transfers: 1,
      legs: [leg(pair, "first", firstRealtime), leg(pair, "second", secondRealtime)],
      transferAt: {
        arriveAt: stop(pair, "first_destination"),
        boardAt: stop(pair, "second_origin"),
        estimatedWalkMeters: pair.transferLink.meters,
        estimatedWalkMinutes: Math.max(1, Math.ceil(pair.walkingSeconds / 60)),
        distanceIsStraightLineEstimate: true,
      },
      scheduledTransferMinutes: Math.round(pair.waitSeconds / 60),
      liveTransferMinutes: liveBufferSeconds == null ? null : Math.round(liveBufferSeconds / 60),
      connectionStatus: canceled ? "canceled"
        : liveBufferSeconds != null && liveBufferSeconds < 120 ? "likely_missed"
          : liveBufferSeconds != null && liveBufferSeconds < 300 ? "tight"
            : "feasible",
      scheduledTotalMinutes: Math.round(pair.totalSeconds / 60),
    };
  });
  return { options, realtime };
}
