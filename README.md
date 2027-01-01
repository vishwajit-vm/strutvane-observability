# strutvane-observability

[![npm](https://img.shields.io/npm/v/@strutvane/observability)](https://www.npmjs.com/package/@strutvane/observability)

**npm:** [`@strutvane/observability`](https://www.npmjs.com/package/@strutvane/observability) · **Changelog:** [CHANGELOG.md](CHANGELOG.md) · **Docs:** [strutvane-docs.vercel.app](https://strutvane-docs.vercel.app/)

> **Status: 0.1** (on npm as `@strutvane/observability`). See `CHANGELOG.md`.

**Observability** for [Strutvane](https://github.com/vishwajit-vm/strutvane) apps: OpenTelemetry traces and metrics for HTTP requests, database queries and queue jobs, sent to any OpenTelemetry collector over OTLP/HTTP, plus a protected Prometheus metrics endpoint.

| | |
|---|---|
| Package | [`@strutvane/observability`](https://www.npmjs.com/package/@strutvane/observability) |
| Works with | `@strutvane/framework` ^0.4.0 || ^0.5.0 || ^0.6.0 || ^0.7.0 || ^0.8.0 (peer dependency) |
| Runtime dependencies | none |
| Design | [`RFC.md`](./RFC.md) |
| License | MIT © Vishwajit Mall |

## Install

```bash
node strut add observability
```

`node strut add` installs the npm package and runs its installer in one step. (With framework 0.5 or later, `npm install @strutvane/observability` followed by `node strut install:observability` does the same; framework 0.4 has only `node strut add`.) `node strut remove observability` undoes the provider, config and `.env` edits and uninstalls the package; it keeps `config/observability.ts`, which is yours.

The installer writes `config/observability.ts`, adds three **empty** keys to `.env` and `.env.example`, and registers the provider. Installing never starts exporting and never opens the metrics endpoint.

## Send traces and metrics to a collector

```dotenv
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318
OTEL_SERVICE_NAME=shop
# Vendor credentials, if your backend needs them (never logged):
# OTEL_EXPORTER_OTLP_HEADERS=x-api-key=...
```

What you get:

| Signal | Name | Labels |
|---|---|---|
| Server span per request | `GET /posts/{id}` (the route template) | method, route, status, scheme, request id |
| Client span per SQL statement | `SELECT`, `INSERT`, … | system, operation, SQL text **without bindings or literals** |
| Consumer span per processed job | `process send-invoice` | queue, job, attempt, error code |
| `http.server.request.duration` (histogram, s) | | method, route, status |
| `db.client.operation.duration` (histogram, s) | | system, operation |
| `messaging.process.duration` (histogram, s) | | queue, job, outcome |
| `strutvane.queue.jobs` (counter) | | queue, job, event |
| `strutvane.observability.dropped` (counter) | | signal, reason |

Upstream `traceparent` headers are continued only when the app trusts the proxies in front of it (`TRUST_PROXY` or `config('app.trustProxy')`; set `acceptTraceparent` in `config/observability.ts` to decide yourself), and the local sampling ratio always applies. Collector headers (`OTEL_EXPORTER_OTLP_HEADERS`) are sent only to an `https` collector or one on this machine. The standard `OTEL_*` variables work: `OTEL_SDK_DISABLED`, `OTEL_TRACES_SAMPLER(_ARG)`, `OTEL_TRACES_EXPORTER`/`OTEL_METRICS_EXPORTER=none`, `OTEL_RESOURCE_ATTRIBUTES`, `OTEL_BSP_*`, `OTEL_METRIC_EXPORT_INTERVAL`, per-signal endpoints, headers and timeouts. Only `OTEL_EXPORTER_OTLP_PROTOCOL=http/json` is spoken (collectors accept it on port 4318); any other protocol keeps export off with a warning.

## The Prometheus endpoint (closed by default)

```dotenv
OBSERVABILITY_METRICS_TOKEN=<at least 32 random characters, e.g. from: openssl rand -hex 32>
```

```yaml
# prometheus.yml
scrape_configs:
  - job_name: shop
    metrics_path: /_strutvane/metrics
    authorization: { credentials: <the same token> }
    static_configs: [{ targets: ['shop.internal:3000'] }]
```

Or grant it to signed-in operators instead, in a provider's `register()`:

```ts
import { ObservabilityMetricsGateToken, permissionGate } from '@strutvane/observability/provider'

app.container.value(ObservabilityMetricsGateToken, permissionGate()) // needs the exact observability.view grant
```

The gate admits a signed-in platform actor (no tenant) granted `observability.view` **by name**. A wildcard that reaches `observability` (`*`, `*.view`, `observability.*`) doesn't count, so operational data is never opened by accident. An admin role that holds `*` is admitted once `observability` is kept out of wildcards and the permission is granted by name, in `config/auth.ts`:

```ts
roles: { admin: { permissions: ['*', 'observability.view'] } },
wildcardExclude: [/* the defaults you already list */ 'observability'],
```

Without a token or a gate, `GET /_strutvane/metrics` answers exactly like a path the app doesn't have.

## Safety rules

- **Off until configured**, and nothing is loaded at boot when it is off (the runtime is imported lazily).
- **Nothing secret leaves the process:** route templates only (no paths or query strings), SQL without bindings and with string literals replaced by `?`, no bodies, no actor ids, IPs or tenant ids, no credential headers even when allow-listed; every exported string goes through redaction.
- **Never slows the app:** spans go into a bounded queue that drops (and counts) instead of blocking; one export in flight with a timeout; no retries; timers never keep the process alive.
- **Never crashes the app:** a collector that is down produces one warning a minute through the app's logger; bad `OTEL_*` values switch that part off with a warning that names the variable, never its value.
- **Bounded memory:** at most 1,000 label sets per metric (`maxSeries`), the rest fold into one overflow series.

## Development

```bash
npm ci
npm run ci   # Biome → tsc → Vitest + coverage → tsdown
```

Tests run without Docker: real SQLite through the framework's driver, and a local in-process HTTP collector stub.

## Author

Strutvane is created and maintained by **Vishwajit Mall** — [@vishwajitvm](https://github.com/vishwajitvm) · vishwajitmall50@gmail.com

Trademarks: see [TRADEMARKS.md](TRADEMARKS.md).
