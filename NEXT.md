# NEXT: `feat/observability-0.1` (@strutvane/observability 0.1)

Last updated 2026-12-09 ~01:30 IST by an agent (account A coordinator's sub-agent). Pushed to `origin/feat/observability-0.1` by the agent. No PR.

## Done

- Scaffold: synced library-profile files copied verbatim from the inspector scaffold (strutvane-tooling `origin/main`); package.json (peer + dev `@strutvane/framework` 0.4.1 / `^0.4.0`, **no runtime dependencies**, `strutvane` block with installer, env keys, route, provider); lockfile.
- `RFC.md`: scope, why our own OTLP/HTTP JSON exporter instead of the OpenTelemetry JS SDK (sizes and versions checked 2026-12-09), `OTEL_*` config, redaction, backpressure, access, connections, framework gaps, open questions, threat model.
- Runtime (lazy chunk, imported only when something is configured):
  - server span per request (route template `{param}` syntax, status, 5xx = error), query child spans joined by request id, consumer spans for processed/failed/released jobs (a sync job inside a request joins its trace); W3C `traceparent` continued (`acceptTraceparent: false` to ignore); `OTEL_TRACES_SAMPLER`;
  - metrics: `http.server.request.duration`, `db.client.operation.duration`, `messaging.process.duration`, `strutvane.queue.jobs`, `strutvane.observability.dropped`; cumulative; `maxSeries` overflow series;
  - exporter: bounded span queue (drop + count), one export in flight, timeout, `redirect: 'error'`, no retries, unref'd timers, last flush on shutdown; rate-limited warnings through the framework logger (origin only, never headers);
  - Prometheus endpoint: hidden (app's 404) unless a 32+ char bearer token (constant-time) or a gate admits; `permissionGate()` = exact `observability.view` for platform actors; GET/HEAD only, `405 observability_method_not_allowed`;
  - settings: strict config file (throws `observability_invalid_config`), lenient env (warning names the variable, never the value; that part stays off);
  - installer `node strut install:observability` (config, **empty** env keys, provider, config index; uninstall).
- Tests (real booted Application, real SQLite, local in-process OTLP collector stub; attack-style; fuzzed parsers; type-level), README, CLAUDE.md, changeset (minor → 0.1.0).

## Results (re-run by this agent, not yet by the coordinator: *agent-reported*)

- `npm ci` (npm 11.19.0) OK; `npm audit --omit=dev`: 0 vulnerabilities (5 moderate dev-only, same as siblings).
- `npm run ci` exit 0 **twice in a row** after a clean `npm ci` (2026-12-09 ~01:25): **11 files, 97 tests passed**, type errors none, coverage 96.64 / 92.65 / 97.25 / 97.93 (stmts / branches / funcs / lines), build OK (`dist/provider.mjs` loads `runtime-*.mjs` through `import()`).
- `check-code-rules.mjs` and `check-deps.mjs` OK.

## Failures / known limits

- None open in the gate.
- `src/redact.ts` has the lowest coverage (copied; value-walking paths unused here). `provider.ts` "binding factory throws" path not reachable in a booted test app.
- Queue tests use a listener seam (`listen` + disposer cast to `QueueManager`), not a real queue driver; queries use real SQLite. No PostgreSQL run (the package issues no SQL of its own).
- No soak test yet (R4).
- Queries run inside `http.onRequest` hooks (e.g. session lookups in `auth.identity`) happen before the request context exists, so they are measured but not traced (RFC §9 gap 1).

## Next

1. Coordinator: re-run the gate 3×, review the diff (`strutvane-ecosystem-guardian`, `security-reviewer`), port `RFC.md` to the hub as the next RFC number, add `observability` as a `library` target in strutvane-tooling `manifest.json`.
2. File the new framework gaps (RFC §9): `requestId` on `HttpRequestHookPayload`; W3C `traceparent` in the kernel / real `traceId`; `startedAt` on `QueryEvent`; envelope metadata seam for producer→consumer links; HTTP client seam; `http.onResponse` for hook-answered/fallthrough responses.
3. Decide RFC §10 open questions (app-provided `@opentelemetry/api` tracer in 0.2; where a metrics page lives; integration-map wording for outbound OTLP).
4. Soak test (bounded memory under a flood of distinct paths/request ids with the collector down) for R4.
5. Before release: `RELEASE-READINESS.md` gates R1–R9, `RELEASE_ENABLED` + npm trusted publisher (the lead).

## How to verify

```bash
cd packages/_work/observability   # or the repo after merge
npm ci
npm run ci                     # expect 97 tests passed, coverage >= 90/90/85/90, build OK
node .github/scripts/check-code-rules.mjs
node .github/scripts/check-deps.mjs
grep -o 'import("[^"]*")' dist/provider.mjs   # the runtime is a lazy chunk
```
