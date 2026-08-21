# King County Transit

A Cloudflare Workers MCP server for planning King County transit trips. It combines static GTFS schedules stored in D1 with real-time arrivals, service alerts, stop search, and optional Mapbox location search and trip maps.

## Requirements

- Node.js 22.18 or newer
- A Cloudflare account
- A D1 database
- King County Metro GTFS data
- An optional Mapbox access token

## Local setup

Install dependencies:

```sh
npm ci
```

Update the D1 database details and Worker URL in `wrangler.jsonc`, then generate the Worker types:

```sh
npx wrangler types
```

Create the local database and import current schedule data:

```sh
npm run db:migrate:local
npm run gtfs:build
npm run db:import:local
```

To enable Mapbox-backed place search and maps, create `.dev.vars` with:

```dotenv
MAPBOX_ACCESS_TOKEN=your_token
```

Start the MCP server:

```sh
npm run dev
```

## Validation

```sh
npm run check
```

## Deployment

Apply the migrations and GTFS import to the remote D1 database, configure `MAPBOX_ACCESS_TOKEN` as a Worker secret if needed, and deploy:

```sh
npm run db:migrate:remote
npm run db:import:remote
npx wrangler secret put MAPBOX_ACCESS_TOKEN
npm run deploy
```

## Data and attribution

Transit scheduling, geographic, and real-time data is provided by permission of King County. Mapbox search results and maps are subject to Mapbox terms. This independent service is not an official King County service.
