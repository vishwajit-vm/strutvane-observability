# NEXT: `feat/observability-0.1` (@strutvane/observability 0.1)

## `chore/framework-0.5` (2026-12-13, agent for the account A coordinator): 0.1.2, PR open, not merged

Goal: accept `@strutvane/framework` 0.5.0 (live on npm), whose CLI refuses add-ons whose `strutvane.compat` doesn't accept 0.5.
- Peer and `strutvane.compat` and `strutvane.framework`: `^0.4.0` → `^0.4.0 || ^0.5.0`; dev `@strutvane/framework` `0.5.0` (lockfile from the registry, no `file:`/`link:`).
- Checked against framework 0.5.0's CHANGELOG (CSRF Origin check on unsafe requests with the session cookie, `install:<name>`, query cancel keys, screen registry): no code change needed. README "Works with" row and CLAUDE.md status updated (the README already described `install:observability` for framework 0.5).
- Patch changeset, `changeset version` → 0.1.2 (from 0.1.1); lockfile root version bumped.
- Gate (Windows, Node 24.21.0, npm 11.19.0, *agent-reported*): `npm run ci` 3× in a row against 0.5.0 (before versioning): 12 files, 131 tests passed each; once more after `changeset version`: 131 passed, coverage 96.41 / 93.33 / 97.43 / 98.04 (stmts / branches / funcs / lines), build OK. `npm audit --omit=dev --audit-level=high`: 0. Logs: `packages/_work/_gate-logs/obs-05-*`.
- Next: the coordinator re-runs the gate, merges the PR (the release workflow then stages 0.1.2), the lead approves on npm, then GitHub Release v0.1.2.

## `fix/0.1.1` (2026-12-12, agent for the account A coordinator): 0.1.1 patch, not merged

From the acceptance run of 2026-12-12 (`packages/_work/_acceptance/ACCEPTANCE-2026-12-12.md`, J-04, J-05, J-07):
- The installer's `config/observability.ts` no longer sets the trace-context option; a comment explains the default. Tests: `test/installer.test.ts` (the evaluated stub never sets it) and `test/provider.test.ts` (an app booted with the generated config, through the provider and a local collector, follows the documented default). Both fail on `main` 79a78b4.
- README/CLAUDE.md/TSDoc: `node strut add observability` (`install:observability` only from framework 0.5); the "not on npm" wording is gone.
- Patch changeset `.changeset/observability-default-trace-context.md`. Not versioned (the coordinator runs `changeset version` and merges).
- Gate *(agent-reported)*: 131 tests passed, coverage 96.41 / 93.33 / 97.43 / 98.04 (stmts / branches / funcs / lines), build OK, in each of 3 consecutive `npm run ci` runs (exit 0).
- Next: coordinator re-runs the gate, versions 0.1.1, merges the PR.

Last updated 2026-12-09 ~02:00 IST by an agent (account A coordinator's sub-agent). Pushed to `origin/feat/observability-0.1` by the agent. No PR.

## Review round 1 (2026-12-09): hardening after the coordinator's review

Commits `fix: time every request, including those answered by earlier hooks` and `fix: tighten defaults for trace context, headers, SQL text and tokens`, plus a docs commit:

- A separate timing hook runs before `auth.identity`; the metrics endpoint hook stays after it.
- The tracer keys each request's root by `currentContext().requestId` (the framework 0.4 runs `http.onRequest` inside the request context); children attach at once, nothing is held; spans of untraced/unsampled/ignored requests are discarded; one global bound on running requests (10,000); a request id shared by two running requests attaches to neither and can't remove the other's entry.
- Upstream `traceparent` continued only when the app trusts proxies (`app.trustProxy` / `TRUST_PROXY`) or `acceptTraceparent` says so; the local ratio is always a ceiling (keyed per process for upstream ids).
- Header refuse-list extended (more credential headers, client-address headers, any name the sensitive-key matcher flags).
- SQL literal stripping: dollar-quoted strings, MySQL/MariaDB double-quoted strings and backslash escapes, numeric literals.
- Collector headers only over https or to this machine; otherwise dropped with a warning naming the variable.
- One overall shutdown deadline (export timeout, at most 5 s); leftovers dropped and counted.
- Metrics token must also have at least 10 distinct characters and no whitespace.
- RFC §2, §4–§7, §9 (wrong gap removed; new gap: requests answered before the `http.onRequest` hooks have no start time), §11 updated; README and CLAUDE.md updated.
- Results *(agent-reported)*: `npm run ci` exit 0 twice in a row: 12 files, **129 tests passed**, type errors none, coverage 96.41 / 93.33 / 97.43 / 98.04, build OK, lazy runtime chunk present; code-rules and deps checks OK.

## Done (first slice)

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
- Requests answered before the `http.onRequest` hooks run (kernel stages such as the CSRF check) get no start time or server span (RFC §9).

## Next

1. Coordinator: re-run the gate 3× on the review-round commits, review the diff (`strutvane-ecosystem-guardian`, `security-reviewer`), port `RFC.md` to the hub as the next RFC number, add `observability` as a `library` target in strutvane-tooling `manifest.json`.
2. File the new framework gaps (RFC §9): a first-stage hook or start time for requests answered before `http.onRequest`; W3C `traceparent` in the kernel / real `traceId`; `startedAt` on `QueryEvent`; envelope metadata seam for producer→consumer links; HTTP client seam; `http.onResponse` for hook-answered/fallthrough responses.
3. Decide RFC §10 open questions (app-provided `@opentelemetry/api` tracer in 0.2; where a metrics page lives; integration-map wording for outbound OTLP).
4. Soak test (bounded memory under a flood of distinct paths/request ids with the collector down) for R4.
5. Before release: `RELEASE-READINESS.md` gates R1–R9, `RELEASE_ENABLED` + npm trusted publisher (the lead).

## How to verify

```bash
cd packages/_work/observability   # or the repo after merge
npm ci
npm run ci                     # expect 129 tests passed, coverage >= 90/90/85/90, build OK
node .github/scripts/check-code-rules.mjs
node .github/scripts/check-deps.mjs
grep -o 'import("[^"]*")' dist/provider.mjs   # the runtime is a lazy chunk
```
