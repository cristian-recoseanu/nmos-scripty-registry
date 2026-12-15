# nmos-scripty-registry

[![Unit Tests](https://github.com/cristian-recoseanu/nmos-scripty-registry/actions/workflows/unit_tests.yml/badge.svg)](https://github.com/cristian-recoseanu/nmos-scripty-registry/actions/workflows/unit_tests.yml)
[![NMOS API Tests](https://github.com/cristian-recoseanu/nmos-scripty-registry/actions/workflows/nmos_api_tests.yml/badge.svg)](https://github.com/cristian-recoseanu/nmos-scripty-registry/actions/workflows/nmos_api_tests.yml)

An [NMOS IS-04](https://specs.amwa.tv/is-04/) registry: **Registration API** and **Query API**. Persistence targets **[ScyllaDB](https://www.scylladb.com/)** via the Cassandra protocol (`cassandra-driver`).  
mDNS is out of scope for this codebase.

For DNS-SD follow the guide available in [AMWA INFO-004](https://specs.amwa.tv/info-004/) in order to set up the correct entries in your preferred DNS server.

---

## Architectural decisions

### Shared cluster state (high availability)

Multiple registry **processes** can run behind a load balancer. They do **not** share memory; they share **one Scylla keyspace**. Any instance can serve Registration or Query HTTP traffic; all instances observe the same data after Scylla replicates writes.

This matches IS-04’s guidance that several Registration or Query API instances may sit in front of a **common registry** ([Load balancing & redundancy](https://specs.amwa.tv/is-04/releases/v1.3.3/docs/APIs_-_Load_Balancing_&_Redundancy.html)).

### API stack

- **Fastify** for HTTP performance and clear plugin boundaries.
- **`@fastify/websocket`** for subscription transports.
- **TypeScript**, **ESM**, **Node 22+**.

---

## Major building blocks

```mermaid
flowchart LR
  subgraph clients [Clients]
    Node[NMOS Node]
    Controller[Controller / Query client]
  end

  subgraph any_instance [Any registry instance]
    Reg[Registration routes]
    Query[Query routes]
    Subs[Subscription manager]
    Poller[Change poller]
    WS["/ws WebSocket"]
  end

  Scylla[(ScyllaDB)]

  Node -->|POST /resource etc.| Reg
  Controller -->|GET query + POST subscriptions| Query
  Query -->|ws_href| Controller
  Controller -->|uid| WS

  Reg --> Scylla
  Query --> Scylla
  Subs --> Scylla
  Poller -->|read change_log| Scylla
  Poller -->|dispatch| Subs
  Subs -->|grains| WS
```

---

## Query API features

All query features from [IS-04 APIs - Query Parameters](https://specs.amwa.tv/is-04/) are supported on collection endpoints:

| Feature       | Parameters                                                               | Notes                                                                                                                                                                                                               |
| ------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pagination    | `paging.since`, `paging.until`, `paging.limit`, `paging.order`           | Default limit 50; `X-Paging-*` and `Link` headers.                                                                                                                                                                  |
| Downgrade     | `query.downgrade`                                                        | Minor versions within the path's major version only. Also supported in WebSocket subscriptions.                                                                                                                     |
| Basic queries | `?attr=value`                                                            | Dotted paths into objects and arrays (`services.type`, `tags.studio`). Duplicate parameters return `400`.                                                                                                           |
| RQL           | `query.rql`                                                              | `and`, `or`, `not`, `eq`, `ne`, `gt`, `ge`, `lt`, `le`, `in`, `out`, plus the extension `like` (see below). Other operators return `501`, malformed or over-complex queries `400`. Also supported in subscriptions. |
| Ancestry      | `query.ancestry_id`, `query.ancestry_type`, `query.ancestry_generations` | Sources and Flows (v1.1+). Max 32 generations (`400` above); `X-Ancestry-Generations` header. Not supported in subscriptions (`501`).                                                                               |

Filters are applied before paging.

### Finding text within a value: `like`

`eq` and basic queries match a whole value exactly. To find a string _within_ a value, use the RQL extension `like(attribute,pattern)` (the IS-04 spec lets implementations add operators beyond its suggested set). It ignores case, and the whole value must match the pattern:

| Pattern             | Matches                                                             |
| ------------------- | ------------------------------------------------------------------- |
| `like(label,*cam*)` | any label containing "cam" (Studio Camera, camera, SCAM)            |
| `like(label,cam*)`  | labels starting with "cam"                                          |
| `like(label,*-01)`  | labels ending in "-01"                                              |
| `like(label,cam-?)` | "cam-" followed by exactly one character                            |
| `like(label,cam)`   | only the label "cam" (in any case): no wildcard means no "contains" |

`*` matches any run of characters (including none) and `?` exactly one. To match a literal `*`, `?` or `\`, put a backslash before it (`\*`; in a URL `%5C*`). Like the other operators it reaches into objects and arrays (`like(services.type,*tally*)`), matches numbers and booleans by their text, never matches objects or missing values, and combines freely: `and(like(label,*cam*),not(like(hostname,*test*)))`. It works in WebSocket subscriptions too. Matching is linear in the pattern and value lengths, so a pattern full of `*` cannot make the server stall.

In a browser, collection pages have a **Search label** box: type `cam` and press Enter. It writes `like(label,*cam*)` for you (escaping anything special you typed), shows it in the "Query &amp; paging" panel, keeps your other filters and page size, and fills the box again when you come back to the page.

### Testing

- `npm test` runs the unit tests; the ScyllaDB integration and store-contract tests run too when `SCYLLA_TEST_HOST` points at a database (`docker compose -f docker-compose-scylla.yml up -d`).
- `npm run test:coverage` adds a coverage report (`coverage/`) and fails below the floor set in `vitest.config.ts`. Without a database it reports about 88% of lines; with ScyllaDB available, about 92%.
- `npm run test:ha` builds a stack of two registries behind nginx on one ScyllaDB, then checks that state and events cross instances and that clients keep working while one registry is stopped and after it returns (`docker-compose-ha-test.yml`, `ha-test/`). It needs Docker and takes a few minutes.
- The GitHub "NMOS API Tests" workflow runs the AMWA nmos-testing IS-04-02 suite against a pinned commit, on v1.2 and v1.3; `nmos-testing-configuration/check-results.sh` fails it on any failure, warning or unexpected "Could Not Test".

### Running in production

- **Container.** The image runs as the unprivileged `node` user and has a `HEALTHCHECK` on `GET /healthz`, which answers `{"status":"ok"}` while the HTTP server is up (it does not probe ScyllaDB). The sample compose files also run the registries with a read-only filesystem, all capabilities dropped and `no-new-privileges`.
- **Readiness.** `GET /readyz` answers `200 {"status":"ready"}` only while ScyllaDB answers a trivial query (within 2 s) and the registry is not shutting down, otherwise `503` with the reason. Point load-balancer or orchestrator _readiness_ checks at it, so traffic stops while the database is unreachable or an instance is draining. Keep container _restart_ checks on `/healthz`: restarting a registry does not bring the database back. Neither endpoint is rate-limited.
- **Configuration is checked at start-up.** Every invalid setting is reported in one error rather than one restart at a time.
- **Shutdown.** On `SIGTERM`/`SIGINT` the registry stops its background loops (waiting for any query in flight), closes WebSocket clients with code 1001 so they reconnect, finishes in-flight HTTP requests, then closes the database connection. It exits 0 when that all succeeded, and 1 if a step failed or `SHUTDOWN_TIMEOUT_SECONDS` ran out. A second signal exits immediately.
- **Logging.** Registration bodies are logged only at `LOG_LEVEL=debug`; at `info` only the resource type and id are.
- **Reverse proxy.** Behind nginx or similar, set `TRUST_PROXY` and have the proxy _overwrite_ `X-Forwarded-For` (the sample uses `$remote_addr`) so clients cannot forge their address. There is no authentication on any API yet; keep the registry on a trusted network.

### WebSocket behaviour

The registry pings every WebSocket each `WS_PING_INTERVAL_SECONDS` and drops clients that do not answer, so vanished clients do not hold subscriptions and memory forever. A client that stops reading is dropped once more than `WS_MAX_BUFFERED_BYTES` is queued for it (it receives no close frame, because the frame would queue behind the backlog). Behind a proxy, keep the proxy's read timeout above the ping interval.

On connect a client receives the current resources as a sync grain. For a registry larger than `WS_SNAPSHOT_CHUNK_SIZE` that state is sent as several consecutive grains rather than one; clients that assume the first message is complete should raise the setting (or use `0`). Live changes that arrive during the snapshot are delivered after it, once.

### Read model and garbage collection

Each instance keeps an in-memory copy of every resource. Query API lists, WebSocket snapshots and cascade deletes are served from it, so they do not read ScyllaDB. It is loaded at start-up and kept current from the change log the instance already polls, so a write on one instance is visible on the others after about `CHANGE_POLL_MS`. Every refresh re-reads the one resource from the database, and a periodic reconcile (`READ_MODEL_RECONCILE_SECONDS`) repairs anything an event missed, so the database stays the source of truth. Expect roughly 1–3 KB of memory per resource.

Registering a Node counts as its first heartbeat. Garbage collection reads only the `node_health` table, runs twice a second (a silent Node is collected within about half a second of its timeout, which the IS-04 conformance suite requires), and re-checks a Node's health immediately before deleting it. Nodes registered by an older version get a health record at start-up.

### Consistency between instances

- **Lists can lag by one poll.** A Query API list or WebSocket snapshot comes from the instance's read model, so a resource written on another instance appears after about `CHANGE_POLL_MS`; a single-resource `GET` reads the database and sees it at once. A client that registers on one instance and immediately lists through a load balancer may need to retry.
- **Creates racing across instances.** Two instances creating the same resource at the same instant both answer `201` and both log a create (ScyllaDB tablets keyspaces offer no lightweight transactions, so there is no atomic "create if absent"). Subscribers still hear one `ADDED` followed by a `MODIFIED`: the change poller passes a second create for a resource, with no delete in between, on as an update. The late loser's HTTP `201` is the only visible trace.
- **Late events.** A change event whose database write becomes visible after its id was assigned (a slow write, or an instance with a lagging clock) is delivered if it shows up within 2 s of the newest event, and otherwise by a wider re-read every 30 s covering the last 2 minutes. Such an event can arrive up to 30 s late and after newer events for the same resource; one delayed more than 2 minutes is not guaranteed to be delivered.
- **Orphans.** Cascade deletes remove children one write at a time, so a registry that stops part-way can leave children whose parent is gone. Every `ORPHAN_SWEEP_SECONDS` each instance looks for these and deletes them, but only when a resource was an orphan on two consecutive sweeps and its parent is still missing when read directly. `0` turns the sweep off.

### Registration validation and version translation

Resources posted to the Registration API are validated against the AMWA IS-04 JSON schemas for the API version in the URL. The schemas are vendored, unmodified, in [`schemas/is04/`](schemas/is04/README.md) for v1.0–v1.3 (API versions without a schema set are accepted unvalidated, with a startup warning). Re-registering a resource under a different parent (a Device with another `node_id`, or a Source, Flow, Sender or Receiver with another `device_id`) is refused with `400`: register it under a new id instead. Invalid resources get `400` with the failing paths in `debug`; this includes ids that are not lower-case UUIDs, so a resource cannot exist under two spellings of its id. Set `VALIDATE_REGISTRATIONS=false` to accept non-conformant Nodes.

A Query API request for an older minor version than a resource was registered with (the URL version, or `query.downgrade`) receives the resource with the keys added in between removed, following the translation tables of the IS-04 [Upgrade Path](https://specs.amwa.tv/is-04/) document one minor version at a time (v1.3→v1.2→v1.1→v1.0). The same translation is applied to WebSocket subscription events.

### Browsing from a web browser

Requests whose `Accept` header prefers `text/html` (i.e. a browser) get an HTML view of `GET /` and of any `GET` under `/x-nmos`; every other client (no `Accept`, `*/*`, `application/json`) still gets JSON, and responses carry `Vary: Accept`. The HTML views provide:

- a landing page at `/` listing the hosted services (today NMOS: the Query and Registration APIs for every supported version, with one-click links to each collection). For API clients `GET /` returns `["x-nmos/"]`. Every page's "Home" breadcrumb links back to it
- index pages with links to API versions and collections
- Query API collections with a "Per page" selector beside the paging buttons. The choice is remembered in the browser (local storage) and applied to later collection pages that do not set `paging.limit`; it carries your filters and RQL along, and also works without JavaScript through an "Apply" button. Other paging controls are in the "Query &amp; paging" panel: order, `paging.since`/`until`, previous/next/first/last buttons, downgrade, attribute filters, an RQL box with examples and ancestry controls (Sources and Flows), pre-filled from the current URL
- formatted, collapsible JSON where `http(s)` URLs (e.g. Node `href`s, `api.endpoints` hosts, Device `controls`) and references to other resources (`node_id`, `device_id`, `parents`, ...) are clickable
- "Raw JSON" and "Copy JSON" buttons, and errors rendered as readable pages

All resource data is HTML-escaped and pages are served with a nonce-based Content-Security-Policy.

## Build and run

### Prerequisites

- **Node.js 22+**
- **ScyllaDB** (or Cassandra) reachable on the CQL port (default **9042**)

### Install and compile

```bash
npm install
npm run build
```

Artifacts go to `dist/`. Run compiled output with:

```bash
npm start
```

### Development (TypeScript directly)

```bash
npm run dev
```

### Linter checks

```bash
npm run lint
```

### Tests

```bash
npm test
```

[Vitest](https://vitest.dev/) runs all `src/**/*.test.ts` files.

```bash
npm run test:watch
```

keeps Vitest in watch mode during development.

### Run using Docker

The repo includes a minimal Compose file:

```bash
EXTERNAL_HOST=YOUR_EXTERNAL_IP docker compose up -d --build
```

or you run the one with the load balancer

```bash
EXTERNAL_HOST=192.100.200.1 LB_PORT=8082 HEARTBEAT_GC_INTERVAL_SECONDS=12 docker compose -f docker-compose-cluster.yml up --build
```

and shutdown

```bash
docker compose -f docker-compose-cluster.yml down --timeout 90 --remove-orphans
```

Wait until Scylla accepts CQL on `9042`, then start the registry.

### Environment variables

| Variable                                 | Default                   | Purpose                                                                                                                                                                                                                  |
| ---------------------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `HOST`                                   | `0.0.0.0`                 | HTTP listen address                                                                                                                                                                                                      |
| `PORT`                                   | `8080`                    | HTTP listen port                                                                                                                                                                                                         |
| `NMOS_API_VERSIONS`                      | `v1.2,v1.3`               | Comma-separated path versions (e.g. `v1.2,1.3`). Each value is normalised (`normalizeApiPathVersion` in `config.ts`), deduped, sorted, and mounted as `/x-nmos/registration/<v>/…` and `/x-nmos/query/<v>/…`.            |
| `PUBLIC_HTTP_BASE`                       | `http://127.0.0.1:{PORT}` | Public HTTP URL for your deployment (loaded into config; use your LB URL in HA setups)                                                                                                                                   |
| `PUBLIC_WS_BASE`                         | `ws://127.0.0.1:{PORT}`   | Base used when building subscription `ws_href` (set to `wss://…` behind TLS termination)                                                                                                                                 |
| `QUERY_API_SOURCE_ID`                    | _(see `config.ts`)_       | UUID for `source_id` in WebSocket grains                                                                                                                                                                                 |
| `SCYLLA_CONTACT_POINTS`                  | `127.0.0.1`               | Comma-separated CQL hosts                                                                                                                                                                                                |
| `SCYLLA_LOCAL_DC`                        | `datacenter1`             | Local datacenter name (must match cluster topology)                                                                                                                                                                      |
| `SCYLLA_KEYSPACE`                        | `nmos_registry`           | Keyspace name                                                                                                                                                                                                            |
| `SCYLLA_REPLICATION_FACTOR`              | `1`                       | Per-datacenter RF for `NetworkTopologyStrategy`                                                                                                                                                                          |
| `SCYLLA_PORT`                            | `9042`                    | CQL native-transport port                                                                                                                                                                                                |
| `SCYLLA_USERNAME` / `SCYLLA_PASSWORD`    | _(unset)_                 | Plain-text authentication; must be set together                                                                                                                                                                          |
| `SCYLLA_TLS`                             | `false`                   | Encrypt the CQL connection. `SCYLLA_TLS_CA_FILE` (PEM bundle to trust) and `SCYLLA_TLS_REJECT_UNAUTHORIZED` (default `true`) refine it                                                                                   |
| `CHANGE_POLL_MS`                         | `100`                     | How often each instance polls `change_log`                                                                                                                                                                               |
| `CHANGE_LOG_TTL_SECONDS`                 | `604800` (7d)             | TTL applied to `change_log` rows                                                                                                                                                                                         |
| `PERSISTED_SUBSCRIPTION_TTL_SECONDS`     | `86400` (24h)             | TTL for `persisted_subscriptions` rows (refreshed periodically while sockets are connected)                                                                                                                              |
| `HEARTBEAT_GC_INTERVAL_SECONDS`          | `12`                      | Heartbeat garbage collection interval (IS-04 default)                                                                                                                                                                    |
| `MAX_SUBSCRIPTIONS`                      | `1000`                    | Maximum number of Query API subscriptions; further `POST /subscriptions` get `503` with `Retry-After`                                                                                                                    |
| `READ_MODEL_RECONCILE_SECONDS`           | `60`                      | How often the in-memory read model is compared with the database and repaired (`0` disables, otherwise min 5)                                                                                                            |
| `TRUST_PROXY`                            | `false`                   | Believe `X-Forwarded-*` headers: `true`, or a comma-separated list of proxy addresses/CIDRs. Needed behind a reverse proxy for `wss://` links and correct paging links; leave off otherwise so clients cannot spoof them |
| `WS_PING_INTERVAL_SECONDS`               | `30`                      | WebSocket ping interval; a client that misses a ping is dropped (`0` disables)                                                                                                                                           |
| `WS_MAX_BUFFERED_BYTES`                  | `8388608`                 | A WebSocket with more than this many unsent bytes queued is dropped as too slow (`0` disables)                                                                                                                           |
| `WS_SNAPSHOT_CHUNK_SIZE`                 | `2000`                    | Resources per message in the initial snapshot (`0` = one message). Registries larger than this arrive as consecutive sync grains                                                                                         |
| `WS_MAX_PENDING_EVENTS`                  | `10000`                   | Live events held for a client still receiving its snapshot before it is dropped                                                                                                                                          |
| `WS_MAX_CONNECTIONS`                     | `5000`                    | Open WebSocket connections allowed in total; further ones are refused with close code 1013                                                                                                                               |
| `RATE_LIMIT_PER_MINUTE`                  | `0` (off)                 | Requests allowed per client address per minute (fixed window); more get `429` with `Retry-After`. `/healthz` is exempt. Behind a proxy set `TRUST_PROXY` first, or every client shares one address                       |
| `ORPHAN_SWEEP_SECONDS`                   | `300`                     | Seconds between sweeps that delete resources whose parent Node or Device no longer exists (minimum 10; `0` turns the sweep off)                                                                                          |
| `SHUTDOWN_TIMEOUT_SECONDS`               | `10`                      | How long a graceful shutdown may take before the process exits anyway                                                                                                                                                    |
| `SUBSCRIPTION_SYNC_MS`                   | `2000`                    | How often each instance reconciles persisted subscriptions from the database (min 100). Subscriptions created on another instance are fetched on demand, so this only bounds how fast deletions converge                 |
| `SUBSCRIPTION_IDLE_TTL_SECONDS`          | `60`                      | A non-persistent subscription that no WebSocket client connects to within this time is discarded on every instance                                                                                                       |
| `VALIDATE_REGISTRATIONS`                 | `true`                    | Validate registered resources against the vendored AMWA IS-04 JSON schemas for the URL's API version (`400` with details on failure). Set `false` to accept non-conformant Nodes                                         |
| `REGISTRATION_BLOCK_CROSS_ORIGIN_WRITES` | `false`                   | When `true`, refuse browser (`Origin`-bearing) `POST`/`DELETE` requests to the Registration API from other origins. See below                                                                                            |
| `REGISTRATION_ALLOWED_ORIGINS`           | _(none)_                  | Comma-separated origins (or `*`) still allowed to write when the block above is enabled                                                                                                                                  |
| `LOG_LEVEL`                              | `info`                    | Logging level (e.g., `info`, `debug`, `warn`, `error`)                                                                                                                                                                   |

#### Registration API and browsers

IS-04 requires CORS headers on every API, and the AMWA `nmos-testing` suite sends `Origin: null` on all of its requests, so by default any origin may call the Registration API. That means a web page a user is visiting could, in principle, register or delete resources on a registry reachable from their browser (for example one on a LAN).

To close this off, set `REGISTRATION_BLOCK_CROSS_ORIGIN_WRITES=true`. `POST`/`DELETE` requests that carry an `Origin` header are then refused with `403` unless the origin is the registry itself or is listed in `REGISTRATION_ALLOWED_ORIGINS`. Reads, `OPTIONS` preflights and requests without an `Origin` header (Nodes are not browsers) are unaffected. Note that this setting makes the registry fail the `nmos-testing` suite's registration tests, so leave it off when running conformance tests. Do not list `null` or `*` in `REGISTRATION_ALLOWED_ORIGINS` on an exposed registry: `null` is also what sandboxed iframes and `data:` pages send.

## Load Testing

`load-test/scalability.js` is a plain Node.js scalability test — no external test framework required. Each node is simulated by an independent async task with its own `setInterval` timer that fires exactly `HEARTBEAT_INTERVAL_S` seconds after the node's registration completes, then every `HEARTBEAT_INTERVAL_S` seconds thereafter.

### Requirements

Node.js (uses built-in `fetch` and `crypto.randomUUID`). No `npm install` needed.

### Running the test

```bash
node load-test/scalability.js
```

Override defaults with environment variables:

```bash
BASE_URL=http://127.0.0.1:8080 NODE_COUNT=10000 SPAWN_RATE=100 \
  node load-test/scalability.js
```

### Parameters

| Variable               | Default                 | Description                                                  |
| ---------------------- | ----------------------- | ------------------------------------------------------------ |
| `BASE_URL`             | `http://127.0.0.1:8080` | Target registry URL                                          |
| `NODE_COUNT`           | `1000`                  | Total number of nodes to simulate                            |
| `SPAWN_RATE`           | `50`                    | Nodes spawned per second during ramp-up                      |
| `HEARTBEAT_INTERVAL_S` | `5`                     | Seconds between heartbeats per node (IS-04 spec)             |
| `RUN_DURATION_S`       | `120`                   | Seconds to sustain heartbeats after all nodes are registered |
| `API_VERSION`          | `v1.3`                  | NMOS Registration API version                                |

### How it works

- Each node is an independent async task: it registers once, then schedules a `setInterval` that fires exactly `HEARTBEAT_INTERVAL_S` seconds after registration
- Nodes are spawned at `SPAWN_RATE`/s so heartbeats are naturally staggered across the population
- A 404 heartbeat response triggers automatic re-registration
- Stats are printed every 10 seconds showing registration and heartbeat counts and error rate
- The process exits with code 1 if the heartbeat error rate exceeds 1%
