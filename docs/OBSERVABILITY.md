# Monitoring the FS-CC backend (CN-4)

Three things help an operations team watch the contact-center backend with its own tools
(Prometheus/Grafana, Loki/ELK, Datadog): a **request ID** on every request, **JSON logs** on request, and a
**`/metrics`** page for Prometheus. All are off or invisible by default; nothing changes for calls.

## 1. Request ID

- Every HTTP response has an `X-Request-Id` header.
- If the caller (a load balancer, nginx, another service) already sent `X-Request-Id` and it is a safe short
  token (at most 64 characters of `A-Z a-z 0-9 . _ -`), the backend keeps it, so one ID follows the request
  through every hop. Anything else is replaced by a new UUID (no text injection into logs).
- The ID is at the end of each request log line (`requestId=<id>`), in the API error log line, and in the
  JSON body of every 5xx error (`{"error": "...", "requestId": "..."}`), so a user can quote it to support.
- With `LOG_FORMAT=json`, app log lines written while a request is served carry the same `requestId`.

## 2. Log format — `LOG_FORMAT`

| Value | Output |
|---|---|
| `text` (default) | As before: morgan `combined` (production) or `dev` line + `requestId=<id>`; app lines `[tag] message` |
| `json` | One JSON object per line (below). Anything else falls back to `text` with a warning at start |

Request line (`tag` `http`):

```json
{"time":"2026-12-13T10:15:02.120Z","level":"info","tag":"http","msg":"request","requestId":"3f1c…","method":"GET","path":"/api/recordings/0b6f…/stream?t=[redacted]","status":206,"duration_ms":12.418}
```

App line (the old `[tag]` prefix becomes `tag`):

```json
{"time":"2026-12-13T10:15:02.300Z","level":"warn","tag":"esl","msg":"queue support: …","requestId":"3f1c…"}
```

- `level`: `info` (console.log/info), `warn`, `error`, `debug`; request lines are `warn` for 4xx, `error` for 5xx.
- Info/debug go to stdout, warn/error to stderr (as before), so pm2 / Docker log files stay split the same way.
- Recording play tickets (`?t=…`) are replaced by `[redacted]` in both formats. Request bodies, headers,
  tokens and passwords are never written. The request log skips successful `/metrics` scrapes (noise).
- A few lines printed while modules load, before start-up, stay in text form.

## 3. `/metrics` (Prometheus)

| Setting | Meaning | Default |
|---|---|---|
| `METRICS_ENABLED` | `true` turns on `GET /metrics` on the backend port (4000) | off → `/metrics` answers 404 |
| `METRICS_ALLOW` | Comma list of source addresses / CIDR ranges that may read it. `none` = token only. Invalid entries are skipped with a warning at start | loopback only: `127.0.0.0/8, ::1` |
| `METRICS_TOKEN` | Optional. A scraper sending `Authorization: Bearer <token>` may read it from any address. Recommended when Prometheus is on another host or container | not set |

**Letting Prometheus in.** By default only the server itself (loopback) may read `/metrics`. When Prometheus
runs elsewhere, either add its address to the list, e.g. `METRICS_ALLOW=127.0.0.0/8,::1,10.0.5.20` (or the
Docker network range Prometheus sits in, e.g. `172.18.0.0/16`), or — recommended across hosts and containers,
because addresses change and can be shared — set `METRICS_TOKEN` and give Prometheus the same token
(scrape config below). Both can be used together.

Everyone else gets the same 404 as an unknown page. A request that came through a proxy (`X-Forwarded-For`,
`X-Real-IP` or `Forwarded` header) is **never** let in by address, only by token: behind nginx every
visitor would otherwise look like a private address.

**nginx: do not expose `/metrics`.** The shipped configs only forward `/api/` and `/socket.io/`
(fs-cc `frontend/nginx.conf`, fs-cp `/cc/api/`, `/cc/socket.io`), so `/metrics` is not reachable through the
web address. Prometheus scrapes the backend directly (Docker network or the server's private address).

### What each metric means

| Metric | Meaning |
|---|---|
| `http_requests_total{method,route,status}` | Requests answered. `route` is the route template, e.g. `/api/recordings/:id/stream`, never a raw ID; requests without a route (404s, refused before routing) are `other`. At most 300 route values, then `other`. A request the client cancels (a recording player seeking cancels its stream) is counted once, with the status already sent (`206`), or `499` if nothing was sent yet |
| `http_request_duration_seconds{method,route,status}` | Histogram of answer times (buckets 5 ms … 10 s). For recording streams (`/api/recordings/:id/stream`) the time covers the whole playback until the player stops or seeks, not how fast the server answered — leave that route out of answer-time alerts |
| `process_cpu_seconds_total`, `process_resident_memory_bytes`, `nodejs_heap_size_used_bytes` | CPU and memory of the backend process |
| `nodejs_eventloop_lag_seconds` (+ `_p99` etc.) | How late the backend is in handling work; high values = overloaded |
| `process_uptime_seconds`, `process_start_time_seconds` | How long since the last (re)start |
| `fscc_esl_connected` | `1` when connected to FreeSWITCH (event socket), `0` when not: live call control is down |
| `fscc_db_pool_connections{state="total|idle|waiting"}` | PostgreSQL pool; `waiting` > 0 for a while = database is the bottleneck |
| `fscc_socketio_connections` | Open live connections (admin pages, wallboards, agent desktops) |

Other standard Node.js metrics from `prom-client` (GC, handles, heap spaces) are included as well.
Values are read only when Prometheus scrapes; there is no database work per request.

Some error responses lose their mount prefix in `route` (e.g. `/:id/stream` instead of
`/api/recordings/:id/stream`) because Express resets it when passing the error on; the label is still a template.

### Sample Prometheus scrape config

```yaml
scrape_configs:
  - job_name: fs-cc-backend
    scrape_interval: 15s
    metrics_path: /metrics
    static_configs:
      - targets: ['cc-backend:4000']        # Docker service name, or <server-private-ip>:4000
    # Only when Prometheus is outside METRICS_ALLOW:
    # authorization:
    #   type: Bearer
    #   credentials_file: /etc/prometheus/fscc-metrics-token
```

Several backend copies: list each one as a target (or use service discovery); add a label such as
`instance` per copy. Sum across copies in queries.

### Grafana hints

- Requests per second: `sum by (route) (rate(http_requests_total[5m]))`
- Error rate: `sum(rate(http_requests_total{status=~"5.."}[5m])) / sum(rate(http_requests_total[5m]))`
- 95th percentile answer time per route:
  `histogram_quantile(0.95, sum by (le, route) (rate(http_request_duration_seconds_bucket[5m])))`
- FreeSWITCH link down: `min_over_time(fscc_esl_connected[2m]) == 0`
- Database pressure: `max_over_time(fscc_db_pool_connections{state="waiting"}[5m]) > 0`
- Restarts: `changes(process_start_time_seconds[1h])`
- The public "Node.js application dashboard" (Grafana id 11159) works with these metric names.

## Request IDs and long-lived connections

Things that live for the whole process are opened outside any request, so their log lines never carry a
stray request ID: background jobs start at server start, the FreeSWITCH (ESL) connection is always opened
outside a request context, and new database pool connections — opened on demand, often while a request is
served — are opened outside it too (`ContextFreeClient` in `backend/db/pool.js`). A timer that a request
handler itself starts still carries that request's ID; that is intended (it is that request's work).

## Library note: prom-client

`package-lock.json` records an npm deprecation notice on `prom-client` 15.1.3: "prom-client has been replaced
by `@prometheus-io/client`". 15.1.3 works today; the plan is to move to
`@prometheus-io/client` in a later maintenance change (all use is inside `backend/services/metricsService.js`,
metric names stay the same) once it is checked against this setup.

## Not included (later)

Tracing (OpenTelemetry), the same for fs-enrs, shipped dashboards or alert rules, log shipping agents.
