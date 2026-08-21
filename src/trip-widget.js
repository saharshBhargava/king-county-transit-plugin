export const TRIP_WIDGET_URI = "ui://king-county/trip-card-v4.html";
export const TRIP_WIDGET_URIS = [
  TRIP_WIDGET_URI,
  "ui://king-county/trip-card-v3.html",
  "ui://king-county/trip-card-v2.html",
  "ui://king-county/trip-card-v1.html",
];

export const TRIP_WIDGET_HTML = String.raw`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <style>
    :root { color-scheme: light dark; font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    * { box-sizing: border-box; }
    body { margin: 0; padding: 12px; background: transparent; color: light-dark(#17221b, #f2f7f3); }
    .shell { display: grid; gap: 10px; }
    .hero { display: flex; justify-content: space-between; gap: 12px; align-items: flex-start; }
    .eyebrow { margin: 0 0 3px; color: light-dark(#45634d, #a8c7af); font-size: 12px; font-weight: 750; letter-spacing: .06em; text-transform: uppercase; }
    h1 { margin: 0; font-size: 19px; line-height: 1.25; }
    .subtle { margin: 4px 0 0; color: light-dark(#5a675e, #b7c1ba); font-size: 12px; }
    .live { flex: none; padding: 5px 8px; border-radius: 999px; background: light-dark(#dff5e5, #173f27); color: light-dark(#17612f, #9ae6ad); font-size: 11px; font-weight: 750; }
    .scheduled { background: light-dark(#eef0ee, #303632); color: light-dark(#59615b, #c5cbc7); }
    .alerts { padding: 9px 11px; border-radius: 10px; background: light-dark(#fff3d8, #4b3510); color: light-dark(#6d4700, #ffd98a); font-size: 12px; }
    .map { position: relative; margin: 0; overflow: hidden; border: 1px solid light-dark(#dce4de, #354139); border-radius: 14px; background: light-dark(#e8eee9, #28312b); }
    .map img { display: block; width: 100%; aspect-ratio: 35 / 12; object-fit: cover; }
    .map-route { position: absolute; top: 9px; left: 9px; z-index: 1; max-width: calc(100% - 18px); padding: 6px 9px; border-radius: 8px; background: rgba(18, 27, 21, .88); color: #f4f8f5; box-shadow: 0 2px 8px rgba(0,0,0,.2); font-size: 11px; font-weight: 750; }
    .map figcaption { display: flex; justify-content: space-between; gap: 10px; padding: 7px 10px; color: light-dark(#56635a, #b6c1b9); font-size: 10px; }
    .legend { display: flex; gap: 8px; white-space: nowrap; }
    .key { font-weight: 800; }
    .key.a { color: #176b3a; } .key.t { color: #d97706; } .key.b { color: #1d4ed8; }
    .options { display: grid; gap: 9px; }
    .card { border: 1px solid light-dark(#dce4de, #354139); border-radius: 14px; background: light-dark(#fff, #1f2521); overflow: hidden; }
    .card-head { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; gap: 10px; align-items: center; padding: 11px 12px; }
    .route { min-width: 42px; height: 42px; padding: 0 8px; border-radius: 10px; display: grid; place-items: center; background: #fdb71a; color: #151515; font-size: 16px; font-weight: 850; }
    .route.transfer { min-width: 66px; font-size: 13px; }
    .title { min-width: 0; }
    .title strong { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 14px; }
    .title span { display: block; margin-top: 2px; color: light-dark(#617067, #afbbb3); font-size: 11px; }
    .time { text-align: right; font-size: 16px; font-weight: 800; white-space: nowrap; }
    .time small { display: block; margin-top: 2px; color: light-dark(#317246, #80d398); font-size: 10px; font-weight: 750; }
    .steps { border-top: 1px solid light-dark(#edf0ed, #303a33); padding: 10px 12px; display: grid; gap: 8px; }
    .step { display: grid; grid-template-columns: 20px 1fr; gap: 7px; font-size: 12px; line-height: 1.35; }
    .step b { font-weight: 750; }
    .meta { display: flex; flex-wrap: wrap; gap: 6px; padding: 0 12px 11px 39px; }
    .pill { padding: 4px 7px; border-radius: 7px; background: light-dark(#f1f4f1, #2c342f); color: light-dark(#526158, #c0cac3); font-size: 10px; }
    a { color: light-dark(#1769aa, #79bfff); text-decoration: none; }
    .empty { padding: 18px; border: 1px dashed light-dark(#ccd5ce, #465048); border-radius: 12px; text-align: center; }
    .attribution { margin: 1px 2px 0; color: light-dark(#78837b, #8f9b92); font-size: 9px; }
  </style>
</head>
<body>
  <main id="app" class="shell" aria-live="polite"><div class="empty">Loading trip options...</div></main>
  <script>
    const app = document.getElementById("app");
    let receivedResult = false;

    function node(tag, className, text) {
      const el = document.createElement(tag);
      if (className) el.className = className;
      if (text !== undefined && text !== null) el.textContent = String(text);
      return el;
    }

    function routeName(route) {
      return route && (route.shortName || route.longName || route.description) || "Transit";
    }

    function departureFor(option) {
      const leg = option.legs && option.legs[0];
      const realtime = leg ? leg.realtime : option.realtime;
      const scheduled = leg ? leg.scheduledDeparture : option.scheduledDeparture;
      const prediction = realtime && realtime.predictedDeparture;
      return {
        time: prediction && prediction.localTime || scheduled && scheduled.localTime || "See schedule",
        label: realtime && realtime.canceled ? "Canceled"
          : prediction ? (prediction.delayMinutes > 0 ? prediction.delayMinutes + " min late"
            : prediction.delayMinutes < 0 ? Math.abs(prediction.delayMinutes) + " min early" : "Live, on time")
          : "Scheduled"
      };
    }

    function addStep(parent, icon, label, value, link) {
      const row = node("div", "step");
      row.append(node("span", "", icon));
      const copy = node("div");
      copy.append(document.createTextNode(label + " "));
      const strong = link ? node("a", "", value) : node("b", "", value);
      if (link) { strong.href = link; strong.target = "_blank"; strong.rel = "noopener noreferrer"; }
      row.append(copy);
      copy.append(strong);
      parent.append(row);
    }

    function renderOption(option, index) {
      const isTransfer = Boolean(option.legs && option.legs.length);
      const legs = isTransfer ? option.legs : [option];
      const first = legs[0];
      const last = legs[legs.length - 1];
      const routes = legs.map(function (leg) { return routeName(leg.route); }).join(" to ");
      const departure = departureFor(option);
      const card = node("article", "card");
      const head = node("div", "card-head");
      head.append(node("div", "route" + (isTransfer ? " transfer" : ""), routes));
      const title = node("div", "title");
      title.append(node("strong", "", isTransfer ? "One transfer" : "Direct trip"));
      title.append(node("span", "", first.headsign ? "Toward " + first.headsign : index === 0 ? "Recommended option" : "Alternative option"));
      head.append(title);
      const time = node("div", "time", departure.time);
      time.append(node("small", "", departure.label));
      head.append(time);
      card.append(head);

      const steps = node("div", "steps");
      if (option.walkToBoardingEstimateMeters != null) {
        addStep(steps, "Walk", "Walk about", option.walkToBoardingEstimateMeters + " m to the stop");
      }
      addStep(steps, "Board", "Board at", first.boardAt.name, first.boardAt.mapUrl);
      if (isTransfer) {
        const transfer = option.transferAt || {};
        const transferStop = transfer.boardAt || transfer.arriveAt || {};
        const walk = transfer.estimatedWalkMeters ? ", " + transfer.estimatedWalkMeters + " m between platforms" : "";
        addStep(steps, "Transfer", "Transfer to " + routeName(last.route) + " at", (transferStop.name || "transfer stop") + walk, transferStop.mapUrl);
      }
      addStep(steps, "Exit", "Exit at", last.exitAt.name, last.exitAt.mapUrl);
      card.append(steps);

      const meta = node("div", "meta");
      const minutes = isTransfer ? option.scheduledTotalMinutes : option.scheduledRideMinutes;
      if (minutes != null) meta.append(node("span", "pill", minutes + " min scheduled"));
      if (option.walkFromExitEstimateMeters != null) meta.append(node("span", "pill", option.walkFromExitEstimateMeters + " m from exit"));
      if (first.wheelchairAccessible === true) meta.append(node("span", "pill", "Wheelchair accessible trip"));
      if (isTransfer && option.connectionStatus) meta.append(node("span", "pill", "Connection: " + option.connectionStatus.replaceAll("_", " ")));
      card.append(meta);
      return card;
    }

    function render(data) {
      if (!data) return;
      receivedResult = true;
      app.replaceChildren();
      const hero = node("header", "hero");
      const heading = node("div");
      heading.append(node("p", "eyebrow", "King County Transit"));
      heading.append(node("h1", "", (data.originQuery || data.originResolution && data.originResolution.query || "Origin") + " to " + (data.destinationQuery || data.destinationResolution && data.destinationResolution.query || "Destination")));
      heading.append(node("p", "subtle", data.serviceDate ? data.serviceDate + ", Pacific Time" : "Route options"));
      hero.append(heading);
      const isLive = data.realtime && data.realtime.predictionCount > 0;
      hero.append(node("span", "live" + (isLive ? "" : " scheduled"), isLive ? "Live" : "Schedule"));
      app.append(hero);

      const alerts = data.realtime && data.realtime.alerts || [];
      if (alerts.length) app.append(node("div", "alerts", "Alert: " + (alerts[0].title || alerts[0].description || "Service alert affects this trip")));

      if (data.map && data.map.imageUrl) {
        const figure = node("figure", "map");
        figure.append(node("div", "map-route", data.map.routeExplanation || data.map.routeLabel || "Recommended option"));
        const image = node("img");
        image.src = data.map.imageUrl;
        image.alt = data.map.title || "Map of recommended transit trip stops";
        image.loading = "eager";
        figure.append(image);
        const caption = node("figcaption");
        caption.append(node("span", "", data.map.routeLabel ? data.map.routeLabel + ", stop locations" : "Recommended option, stop locations"));
        const legend = node("span", "legend");
        [["a", "A Board"], ["t", "T Transfer"], ["b", "B Exit"]].forEach(function (item) {
          if (item[0] === "t" && !(data.options && data.options[0] && data.options[0].transferAt)) return;
          legend.append(node("span", "key " + item[0], item[1]));
        });
        caption.append(legend);
        figure.append(caption);
        app.append(figure);
      }

      const options = data.options || [];
      if (!data.found || !options.length) {
        app.append(node("div", "empty", data.message || "No matching trip was found."));
      } else {
        const list = node("section", "options");
        options.slice(0, 4).forEach(function (option, index) { list.append(renderOption(option, index)); });
        app.append(list);
      }
      app.append(node("p", "attribution", data.attribution || "Transit data provided by King County"));
    }

    window.addEventListener("message", function (event) {
      if (event.source !== window.parent) return;
      const message = event.data;
      if (!message || message.jsonrpc !== "2.0") return;
      if (message.method === "ui/notifications/tool-result") render(message.params && message.params.structuredContent);
    }, { passive: true });

    window.addEventListener("openai:set_globals", function (event) {
      const globals = event.detail && event.detail.globals;
      if (globals && globals.toolOutput) render(globals.toolOutput);
    }, { passive: true });

    if (window.openai && window.openai.toolOutput) render(window.openai.toolOutput);
    let bridgeChecks = 0;
    const bridgeTimer = setInterval(function () {
      bridgeChecks += 1;
      if (receivedResult) {
        clearInterval(bridgeTimer);
      } else if (window.openai && window.openai.toolOutput) {
        clearInterval(bridgeTimer);
        render(window.openai.toolOutput);
      } else if (bridgeChecks >= 50) {
        clearInterval(bridgeTimer);
        app.replaceChildren(node("div", "empty", "Trip details could not be displayed. The text answer is still available below."));
      }
    }, 100);
  </script>
</body>
</html>`;
