# CLAUDE.md: Strutvane Observability (`@strutvane/observability`)

Project memory for Claude Code in this repository. Keep it short, accurate and current.

## Ecosystem memory (shared by every Strutvane repo)

@.claude/ECOSYSTEM.md

## What this repo is

OpenTelemetry for Strutvane apps: traces (request, query, job spans) and metrics (request/query/job durations, job events) exported over **our own OTLP/HTTP JSON exporter** (no OpenTelemetry SDK dependency; why: `RFC.md` §3), plus a deny-by-default Prometheus endpoint. An **add-on**: depends only on `@strutvane/framework` (peer `^0.4.0 || ^0.5.0`, dev 0.5.0) through its public subpaths (`/`, `/core`, `/contracts`, `/database`, `/queue`, `/devkit`), never on another add-on. Zero runtime dependencies. Design: `RFC.md` (to be ported to the hub).

## Status

- 0.1.0 and 0.1.1 are on npm. 0.1.2 (accepts framework 0.5 as well; tests run against 0.5.0) is on `chore/framework-0.5`. See `NEXT.md` and `RELEASE-READINESS.md`.
- Not yet a target in strutvane-tooling's `manifest.json`: the synced files were copied verbatim from the inspector scaffold (tooling `origin/main`).

## Code map

| Path | What |
|---|---|
| `src/settings.ts` | `config/observability.ts` (strict: throws) + `OTEL_*` env (lenient: warnings by name) |
| `src/provider.ts` | Service provider: off unless configured; lazily imports `runtime.ts` |
| `src/runtime.ts` | Instruments, tracer, exporters, endpoint; wiring to hooks, `onQuery`, `queue.listen` |
| `src/tracer.ts` | Attaches query/job children at once to the running request (context request id); bounded table, nothing held |
| `src/spans.ts` | Attribute builders (semantic conventions), header refuse-list, SQL literal stripping |
| `src/exporter.ts` | `postJson`, `SpanBatcher` (bounded, one in flight), `MetricPusher` |
| `src/otlp.ts`, `src/prometheus.ts` | OTLP JSON and Prometheus text encoders |
| `src/metrics.ts` | Counters/histograms, cumulative, `maxSeries` overflow series |
| `src/access.ts`, `src/endpoint.ts` | Bearer token (constant time), `permissionGate()`, the hidden-by-default endpoint |
| `src/traceparent.ts`, `src/sampler.ts` | W3C trace context, `OTEL_TRACES_SAMPLER` |
| `src/redact.ts` | Redactor copied from inspector/queue-dashboard (framework `redactString` not exported) |
| `src/installer.ts`, `src/install/*` | `node strut add observability` (`install:observability` from framework 0.5) |

## Commands

- `npm run ci`: Biome → tsc → Vitest with coverage (90/90/85/90) → tsdown. No Docker.

## Gotchas

- The framework (0.4) runs `http.onRequest` hooks inside the request context, so the timing hook (ordered before `auth.identity`) keys the root by `currentContext().requestId`; children attach at once and nothing is held. A request id shared by two running requests attaches to neither (RFC §6).
- The metrics endpoint hook stays after `auth.identity` (the gate needs the actor); only the timing hook runs before it.
- Route templates use the framework's `{param}` syntax (`/posts/{id}`), not `:param`.
- Never log env values, collector headers or the metrics token: warnings name the variable or the collector origin only.
- Anything on the request path must be synchronous and O(1): never await the network there.
- `provider.ts` must not import `runtime.ts` statically (lazy chunk; check `dist/provider.mjs` has `import("./runtime-…")`).

## Boundaries (non-negotiable)

- Connections used: hooks (`http.onRequest`, `http.onResponse`), container tokens (`DatabaseConnectionToken`, `QueueManagerToken`, `HooksToken`, `LoggerToken`, `PermissionProviderToken`), installer, HTTP (endpoint + outbound OTLP).
