# CLAUDE.md: Strutvane Observability (`@strutvane/observability`)

Project memory for Claude Code in this repository. Keep it short, accurate and current.

## Ecosystem memory (shared by every Strutvane repo)

@.claude/ECOSYSTEM.md

## What this repo is

OpenTelemetry for Strutvane apps: traces (request, query, job spans) and metrics (request/query/job durations, job events) exported over **our own OTLP/HTTP JSON exporter** (no OpenTelemetry SDK dependency; why: `RFC.md` §3), plus a deny-by-default Prometheus endpoint. An **add-on**: depends only on `@strutvane/framework` (peer + dev, `^0.4.0`) through its public subpaths (`/`, `/core`, `/contracts`, `/database`, `/queue`, `/devkit`), never on another add-on. Zero runtime dependencies. Design: `RFC.md` (to be ported to the hub).

## Status

- 0.1 in development on `feat/observability-0.1` (version `0.0.0` + a minor changeset → `0.1.0`). Not on npm. See `NEXT.md` and `RELEASE-READINESS.md`.
- Not yet a target in strutvane-tooling's `manifest.json`: the synced files were copied verbatim from the inspector scaffold (tooling `origin/main`).

## Code map

| Path | What |
|---|---|
| `src/settings.ts` | `config/observability.ts` (strict: throws) + `OTEL_*` env (lenient: warnings by name) |
| `src/provider.ts` | Service provider: off unless configured; lazily imports `runtime.ts` |
| `src/runtime.ts` | Instruments, tracer, exporters, endpoint; wiring to hooks, `onQuery`, `queue.listen` |
| `src/tracer.ts` | Joins query/job children (by request id) to the server span (by `Request`), bounded |
| `src/spans.ts` | Attribute builders (semantic conventions), header refuse-list, SQL literal stripping |
| `src/exporter.ts` | `postJson`, `SpanBatcher` (bounded, one in flight), `MetricPusher` |
| `src/otlp.ts`, `src/prometheus.ts` | OTLP JSON and Prometheus text encoders |
| `src/metrics.ts` | Counters/histograms, cumulative, `maxSeries` overflow series |
| `src/access.ts`, `src/endpoint.ts` | Bearer token (constant time), `permissionGate()`, the hidden-by-default endpoint |
| `src/traceparent.ts`, `src/sampler.ts` | W3C trace context, `OTEL_TRACES_SAMPLER` |
| `src/redact.ts` | Redactor copied from inspector/queue-dashboard (framework `redactString` not exported) |
| `src/installer.ts`, `src/install/*` | `node strut install:observability` |

## Commands

- `npm run ci`: Biome → tsc → Vitest with coverage (90/90/85/90) → tsdown. No Docker.

## Gotchas

- `http.onRequest` has no request id and runs before `currentContext()` exists; only `http.onResponse` has both the `Request` and the id. That's why children are held per request id in `Tracer` (RFC §9).
- Route templates use the framework's `{param}` syntax (`/posts/{id}`), not `:param`.
- Never log env values, collector headers or the metrics token: warnings name the variable or the collector origin only.
- Anything on the request path must be synchronous and O(1): never await the network there.
- `provider.ts` must not import `runtime.ts` statically (lazy chunk; check `dist/provider.mjs` has `import("./runtime-…")`).

## Boundaries (non-negotiable)

- Connections used: hooks (`http.onRequest`, `http.onResponse`), container tokens (`DatabaseConnectionToken`, `QueueManagerToken`, `HooksToken`, `LoggerToken`, `PermissionProviderToken`), installer, HTTP (endpoint + outbound OTLP).
