# RFC (draft): `@strutvane/observability` 0.1, OpenTelemetry export and a metrics endpoint

- **Status:** Draft, written with the 0.1 implementation (branch `feat/observability-0.1`). The coordinator ports it to the hub as the next free RFC number.
- **Created:** 2026-12-09
- **Affects:** new add-on `@strutvane/observability` only. No framework change; the framework gaps it found are listed in §9.
- **Blueprint:** hub `docs/21-delivery-plan.md` §4.3 ("observability: OpenTelemetry + metrics dashboard"), package checklist item 13.
- **Related:** ADR-0022 (logging and redaction live in the framework), RFC-0003 (problem codes), RFC-0006 §12 (queue events), integration map §2–6, the inspector RFC (draft, same seams; its gaps were filed as framework#40–#42).

## 1. Summary

Production telemetry for a Strutvane app, in the open standard every vendor accepts:

```dotenv
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318   # any OpenTelemetry collector, Grafana, Honeycomb, …
OTEL_SERVICE_NAME=shop
OBSERVABILITY_METRICS_TOKEN=<32+ random characters> # optional: opens GET /_strutvane/metrics to Prometheus
```

- **Traces:** one server span per HTTP request (named by the route template), a child span per SQL statement, a consumer span per processed queue job. W3C `traceparent` from an upstream service is continued when the app trusts the proxies in front of it.
- **Metrics:** request duration, query duration and job duration histograms plus a job outcome counter, named after the OpenTelemetry semantic conventions.
- **Export:** OTLP/HTTP with JSON bodies, batched, bounded, with timeouts; it drops data rather than slow the app.
- **Metrics endpoint:** the same metrics in the Prometheus text format, closed unless the app sets a bearer token or binds a gate.

The inspector (development, stored in the app's database, browsable) and this package (production, streamed to the operator's own backend, aggregated) answer different questions and share no code: add-ons never import each other.

## 2. Scope of 0.1

| Signal | Source (public framework seam) | Exported as |
|---|---|---|
| HTTP server span + `http.server.request.duration` | hooks `http.onRequest` (a timing hook ordered before `auth.identity`: start time, incoming `traceparent`, the request id from `currentContext()`, keyed by the `Request` object) + `http.onResponse` (status, route template) | span kind SERVER; histogram (s) by method, route, status |
| DB span + `db.client.operation.duration` | `Connection.onQuery` on `DatabaseConnectionToken`; parented through `currentContext().requestId` | span kind CLIENT, child of the request's span; histogram (s) by system and operation |
| Job span + `messaging.process.duration` + `strutvane.queue.jobs` | `QueueManager.listen` (RFC-0006 §12): `queue.job.processed`, `failed`, `released` (spans and histogram); every job event (counter) | span kind CONSUMER; histogram (s) by queue, job, outcome; counter by queue, job, event |
| Self-monitoring `strutvane.observability.dropped` | the package's own queues | counter by signal and reason |

**Not in 0.1:** logs as an OTLP signal (the framework's log pipeline has no record listener: §9), outgoing HTTP client spans and `traceparent` injection (no framework HTTP client seam), cache/mail spans (no events), producer→consumer trace links for jobs (no envelope metadata seam), the `http/protobuf` and gRPC protocols, exemplars, a dashboard UI. The dashboard named in the plan is left to the operator's backend (Grafana over Prometheus/OTLP); a built-in page is a later slice and needs a decision on where screens live.

## 3. Why our own minimal OTLP/HTTP JSON exporter, not the OpenTelemetry JS SDK

Checked on 2026-12-09 against the npm registry (`npm view`):

| Package | Version | Unpacked | Runtime dependencies |
|---|---|---|---|
| `@opentelemetry/api` | 1.10.0 | 623 KB | none |
| `@opentelemetry/exporter-trace-otlp-http` | 0.302.0 | 41 KB | `sdk-trace` 3.1.2, `otlp-transformer` 0.302.0, `otlp-exporter-base` 0.302.0 |
| `@opentelemetry/otlp-transformer` | 0.302.0 | 455 KB | `core`, `resources`, `sdk-trace`, `sdk-metrics`, **`sdk-logs`** (all 3.1.2) |
| `@opentelemetry/sdk-metrics` | 3.1.2 | 868 KB | `core`, `resources` |
| `@opentelemetry/sdk-trace-base` | 2.12.0 | 124 KB | `core` 2.12.0, `resources` 2.12.0, `sdk-trace` 2.12.0, `semantic-conventions` |

None has an install script (good for `strict-allow-scripts`), and the project is well maintained. We still don't use it in 0.1:

1. **Weight and boot cost.** Traces plus metrics over OTLP/HTTP pull in roughly ten packages and several megabytes (the transformer alone drags in the logs SDK), loaded at boot by any app that installs the package. The framework just removed boot cost (framework#35); we only need a narrow subset.
2. **Churn.** The SDK is mid-transition (the `sdk-trace-base` 2.x line and the `sdk-trace` 3.x line coexist on npm this month; the exporters are still 0.x). Pinning across that would mean frequent forced upgrades of a peer of every app.
3. **The wire format is the stable part.** OTLP 1.x over HTTP with JSON bodies is a stable, versioned protocol that every collector and vendor accepts on port 4318. Speaking it directly is about 300 lines we test end to end against a local collector stub.
4. **Our rules are stricter than the SDK defaults.** We need redaction of every attribute through the framework's matcher, a header allow-list, SQL without bindings, drop-never-block queues and logging only through the framework logger; with the SDK we would wrap every piece anyway.

What we give up, on purpose: the `@opentelemetry/api` global tracer (an app's own manual spans aren't parented under ours in 0.1), protobuf/gRPC, and auto-instrumentation of third-party libraries. If apps need these, 0.2 can accept an app-provided `@opentelemetry/api` tracer through a container token and lazy-load it; the RFC for that is open (§10). **Zero runtime dependencies** in 0.1.

## 4. Configuration (off unless configured)

`config/observability.ts` (written by the installer; app-owned) holds the non-secret shape; the standard `OTEL_*` variables are read from the environment (`app.env`) so an operator can configure it the way every OpenTelemetry deployment is configured. A value in the config file wins over the environment.

| Variable | Effect | Default |
|---|---|---|
| `OTEL_SDK_DISABLED=true` | everything off | false |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | base URL; `/v1/traces` and `/v1/metrics` are appended | unset → **no export** |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `…_METRICS_ENDPOINT` | per-signal URL, used as is | — |
| `OTEL_EXPORTER_OTLP_HEADERS` (+ `_TRACES_`, `_METRICS_`) | `k=v,k2=v2` (percent-decoded) request headers, e.g. a vendor API key; **never logged**; sent only to an `https` collector or one on this machine (`localhost`, `127.x`, `[::1]`), otherwise dropped with a warning naming the variable | none |
| `OTEL_EXPORTER_OTLP_TIMEOUT` (+ per signal) | export timeout, ms | 10,000 |
| `OTEL_EXPORTER_OTLP_PROTOCOL` | only `http/json` is supported; any other value keeps export **off** with one warning (sending JSON to a protobuf-only endpoint would fail silently) | `http/json` |
| `OTEL_TRACES_EXPORTER`, `OTEL_METRICS_EXPORTER` | `none` switches that signal off; `otlp` (default) | `otlp` |
| `OTEL_SERVICE_NAME` | `service.name` | `config('app.name')` |
| `OTEL_RESOURCE_ATTRIBUTES` | extra resource attributes (`k=v,…`, percent-decoded, redacted, at most 32) | none |
| `OTEL_TRACES_SAMPLER`, `OTEL_TRACES_SAMPLER_ARG` | `always_on`, `always_off`, `traceidratio`, `parentbased_always_on`, `parentbased_always_off`, `parentbased_traceidratio` | `parentbased_always_on` |
| `OTEL_BSP_MAX_QUEUE_SIZE`, `OTEL_BSP_MAX_EXPORT_BATCH_SIZE`, `OTEL_BSP_SCHEDULE_DELAY` | span queue bound, batch size, flush interval | 2,048 / 512 / 5,000 ms |
| `OTEL_BSP_EXPORT_TIMEOUT`, `OTEL_METRIC_EXPORT_TIMEOUT` | export timeout when neither `OTEL_EXPORTER_OTLP_<SIGNAL>_TIMEOUT` nor `OTEL_EXPORTER_OTLP_TIMEOUT` is set | 10,000 ms |
| `OTEL_METRIC_EXPORT_INTERVAL` | metric push interval | 60,000 ms |
| `OBSERVABILITY_METRICS_TOKEN` | bearer token for the Prometheus endpoint (≥ 32 characters, no whitespace, at least 10 distinct characters; `openssl rand -hex 32` qualifies) | unset → endpoint closed |
| `config.acceptTraceparent` | continue an upstream `traceparent` | only when the app trusts proxies (`config('app.trustProxy')` or `TRUST_PROXY` a positive whole number) |

**Invalid values** (a non-number, a malformed URL, a URL with credentials in it, a token shorter than 32 characters or with too little variety) never fail the boot: the affected part stays off and boot logs one warning naming the variable, never its value. Telemetry must not take an app down. An invalid `config/observability.ts` (unknown key, wrong type) does fail the boot, naming the setting: that file is code the developer wrote.

Deviation from the specification: the spec's default protocol is `http/protobuf`; ours is `http/json` (the only one we speak). Collectors accept both on 4318.

## 5. Redaction (always on)

- **Span attributes** are built from a fixed list per span type; every string value passes the free-text redactor (`Bearer`/`Basic` credentials, credentials in URLs, sensitive `key=value` pairs, JWTs; the same patterns as the inspector and queue-dashboard, copied because the framework's `redactString` is not exported) and is cut to 1,024 characters (SQL to 2,000).
- **Paths:** spans and metrics carry the matched **route template** (`/reset-password/{token}`), never the concrete path or the query string. Unmatched requests carry no route (the span is named by the method only).
- **SQL:** the text is parameterised by the framework; every hand-written literal is replaced by `?` (single-quoted and `E'…'` strings, Postgres dollar-quoted strings, MySQL/MariaDB double-quoted strings with backslash escapes, and numbers; Postgres double-quoted identifiers and `$1`/`?1` placeholders are kept), then the text is redacted and cut. **Bindings are never exported** (only their count).
- **Headers:** none by default. The app may allow-list request headers (`headers: ['user-agent']`), exported as `http.request.header.<name>`; refused even when listed: `authorization`, `proxy-authorization`, `cookie`, `set-cookie`, `x-csrf-token`, `x-xsrf-token`, `x-api-key`, `x-auth-token`, `x-amz-security-token`, `cf-access-jwt-assertion`, `x-goog-iap-jwt-assertion`; the client-address headers `x-forwarded-for`, `x-real-ip`, `cf-connecting-ip`, `forwarded`, `true-client-ip` (personal data); and any name the framework's sensitive-key matcher flags (`*token*`, `*secret*`, …).
- **Bodies, actor ids, IP addresses, tenant ids:** never exported (personal data; a tenant id is also a high-cardinality label).
- **Resource attributes** from `OTEL_RESOURCE_ATTRIBUTES`: keys checked with the framework's `sensitiveKeyMatcher`, values redacted.
- **Collector headers and the metrics token** are secrets: they are never logged, never put in an error, never exported as attributes. Warnings name the collector by its origin only.
- **Metric labels** come from closed sets (method normalised to the semantic-convention list or `_OTHER`; status code; route template; SQL operation keyword from an allow-list or `OTHER`; queue and job names redacted and cut to 128). Each instrument keeps at most 1,000 label sets (`maxSeries`); more fold into one `otel.metric.overflow="true"` series, so an attacker can't grow memory or a Prometheus scrape without bound.

## 6. Backpressure and failure

- **Spans** go into a bounded queue (`OTEL_BSP_MAX_QUEUE_SIZE`). A full queue drops the new span and counts it (`strutvane.observability.dropped{signal="traces",reason="queue_full"}`); recording never waits. A batch is sent when it reaches `OTEL_BSP_MAX_EXPORT_BATCH_SIZE` or every `OTEL_BSP_SCHEDULE_DELAY`; **one export in flight** at a time per signal.
- **Nothing is held for later.** The framework runs the whole request, `http.onRequest` hooks included, inside its request context, so the timing hook registers the request's root under `currentContext().requestId` and each query or job span attaches to it at once. Spans of untraced, unsampled or ignored requests (ignored paths, `record.requests: false`, the metrics endpoint's own access check) are discarded immediately. The table of running requests is bounded globally (10,000); past it a request still gets its server span but no children. A request id shared by two running requests (an upstream `X-Request-Id` from a trusted proxy can repeat) attaches to neither, and ending one never removes the other's entry; such spans are dropped and counted (`reason="untracked_child"`).
- **Export** is a `fetch` with `AbortSignal.timeout`, `redirect: 'error'` (a redirect must not carry vendor headers elsewhere), the response body discarded. A failure (refused, timeout, non-2xx) drops that batch, counts it (`reason="export_failed"`), and logs **one warning per minute at most** through the framework logger (`observability: export failed`, with the signal, the collector origin and the HTTP status or error name; never the headers or the body). No retries in 0.1: retrying grows memory exactly when the collector is down.
- **Timers are `unref()`ed**: telemetry never keeps a process alive. **Shutdown** stops the timers and makes one last flush and push under one overall deadline (the export timeout, at most 5 s); whatever is still queued then is dropped and counted.
- **Metrics** are aggregated in memory (cumulative temporality: Prometheus-friendly, and a lost push loses nothing because the next one carries the totals).
- **Every hook and listener** swallows its own errors (rate-limited warning with the error name): telemetry never fails a request or a job (hooks are registered `failSoft`).

## 7. Access to the metrics endpoint (deny by default)

`GET {path}` (default `/_strutvane/metrics`), served by an `http.onRequest` handler (`observability.metrics`, after `auth.identity`):

- **Closed** unless the app sets `OBSERVABILITY_METRICS_TOKEN` (≥ 32 characters with enough variety: a short or repetitive value is refused at boot with a warning) or binds a gate (`ObservabilityMetricsGateToken`); `permissionGate()` admits a signed-in platform actor (no tenant: metrics cross tenants) whom the `PermissionProvider` grants exactly `observability.view` (wildcard grants refused, as in the inspector).
- The token is compared in constant time (SHA-256 of both sides, `timingSafeEqual`), from `Authorization: Bearer …` only (never a query parameter: URLs end up in logs).
- **Denied, wrong token, or a failing gate:** the handler does not answer, so the app's own 404 does: a closed endpoint looks like a missing path.
- Only `GET` and `HEAD`; other methods are `405 observability_method_not_allowed` for admitted callers. Answers carry `Cache-Control: no-store`.
- Errors are RFC 9457 problems with lowercase codes from one catalog (`src/errors.ts`): `observability_invalid_config`, `observability_method_not_allowed`.

## 8. Connections used (integration map)

Only these, all from the published `@strutvane/framework` (peer + dev dependency):

1. **Contracts** (types): `HttpRequestHookPayload`, `HttpResponseHookPayload`, `Actor`, `PermissionProvider`, `Logger`.
2. **Container tokens:** `DatabaseConnectionToken`, `QueueManagerToken`, `HooksToken`, `LoggerToken`, `PermissionProviderToken`; its own `ObservabilityMetricsGateToken`, `TelemetryToken`.
3. **Hooks:** `http.onRequest`, `http.onResponse`.
4. **Domain events:** none in 0.1.
5. **Installer:** `node strut install:observability` (package.json `strutvane.installer`).
6. **HTTP + manifest:** the metrics endpoint, declared in `strutvane.installs.routes`; OTLP/HTTP to the operator's collector (outbound, configured by the operator).

It imports no other add-on. Heavy work is lazy: when nothing is configured the provider registers nothing (no hooks, no timers) and the runtime module is never imported.

## 9. Framework gaps found

Already filed from the inspector/dashboards work (framework#40–#42) and still relevant: no log-record listener (so no OTLP logs), `redactString` not exported (copied here), `QueryEvent` has no connection name, installer patch helpers not in the devkit (copied from the inspector). New in this package:

| Gap | Effect on 0.1 | Proposed seam |
|---|---|---|
| Requests answered before the `http.onRequest` hooks run (kernel stages such as the CSRF check or middleware) | such requests have no start time and no server span | a first-stage hook (or a start timestamp on `RequestContext`) |
| `RequestContext.traceId` is set to the request id, not a W3C trace id, and incoming `traceparent` is ignored | the package parses `traceparent` itself; logs and traces carry different ids | accept `traceparent` in the kernel (with the same trusted-proxy rule as `X-Request-Id`), put the W3C trace id in `traceId`, and let a provider supply the span id |
| `QueryEvent` has only `durationMs` (no start time) | query span start is computed as end − duration (accurate to the event loop delay) | add `startedAt` (epoch ms) to `QueryEvent` |
| No `queue.job.*` metadata seam (envelope headers) | job spans start new traces; no link back to the request that dispatched them | let a provider add and read envelope metadata (`traceparent`) on dispatch and process |
| No HTTP client seam | no outgoing spans, no `traceparent` injection | an `http.client` hook or a framework `fetch` wrapper |
| Hook-answered requests and `x-strutvane-ui-fallthrough` responses skip or bypass `http.onResponse` with no route | such requests have no route template (named by method only) or no span | always run `http.onResponse`, with a `handler` name for hook answers |

## 10. Open questions

1. Accept an app's `@opentelemetry/api` tracer (lazy, optional peer) so manual spans join ours — 0.2.
2. Where a built-in metrics page lives (this package vs `@strutvane/ui` screens over HTTP + manifest).
3. Should `strutvane.observability` be added to the hub `docs/17-integration-map.md` as an outbound HTTP connection (OTLP), or is "HTTP + manifest" enough?

## 11. Threat model

| Threat | Mitigation | Tested by |
|---|---|---|
| **Secrets exported** (tokens in SQL, headers, URLs, resource attributes) | attribute redaction (§5), header refuse-list, no bodies or bindings, route templates only | `test/redact.test.ts`, `test/spans.test.ts`, `test/provider.test.ts` ("no secret leaves the process") |
| **Collector credentials leak** (`OTEL_EXPORTER_OTLP_HEADERS`) | never logged; warnings name the origin only; `redirect: 'error'`; URLs with credentials refused | `test/settings.test.ts`, `test/exporter.test.ts` |
| **Metrics endpoint public / enumerable** | closed by default; bearer token ≥ 32 chars, constant-time compare; denied = app's own 404; wildcard grants and tenant actors refused | `test/access.test.ts`, `test/provider.test.ts` ("metrics endpoint (attack-style)") |
| **Collector down or slow blocks requests** | bounded queue, drop-not-block, one export in flight, timeout, no retries, unref'd timers | `test/exporter.test.ts`, `test/provider.test.ts` ("collector down/slow") |
| **Memory growth / cardinality explosion** (random paths, methods, job names) | route templates only, normalised methods, `maxSeries` overflow series, nothing held per request, a bounded running-request table | `test/metrics.test.ts`, `test/tracer.test.ts` |
| **Upstream trace context from untrusted callers** | `traceparent` continued only behind trusted proxies (or by explicit config); the local ratio is always a ceiling, keyed per process; the queue bound caps the cost; malformed headers ignored | `test/traceparent.test.ts` (fuzzed), `test/provider.test.ts`, `test/hardening.test.ts` |
| **Requests not measured** (answered by an earlier hook) | the timing hook runs before `auth.identity` | `test/provider.test.ts` ("requests answered by earlier hooks") |
| **Shared request ids** | ambiguous ids attach to no request; entries released only by their own request | `test/tracer.test.ts` |
| **Collector headers in clear text, slow shutdown** | headers only over https or loopback; one shutdown deadline | `test/hardening.test.ts` |
| **Parser abuse** (`traceparent`, `OTEL_*` lists) | strict grammars, length caps, fuzzed with fast-check | `test/traceparent.test.ts`, `test/settings.test.ts` |
| **Telemetry breaks the app** | every hook and listener swallows and rate-limits errors; invalid env keeps the part off instead of failing boot | `test/provider.test.ts` |
