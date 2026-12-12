/**
 * The file the installer (`node strut add observability`) writes into an app:
 * `config/observability.ts`.
 * The app owns it afterwards (the Laravel way).
 *
 * The collector endpoint, its headers and the metrics token are **not** in this file: they are
 * environment variables (`OTEL_*`, `OBSERVABILITY_METRICS_TOKEN`), read at boot, so secrets
 * never end up in a cached config file and operators configure it like any OpenTelemetry
 * deployment.
 *
 * @module
 */

/** Where the installer writes the config file, relative to the app root. */
export const CONFIG_PATH = 'config/observability.ts'

/**
 * The config file's source.
 *
 * @example
 * await fs.write(CONFIG_PATH, CONFIG_SOURCE)
 */
export const CONFIG_SOURCE: string = `// Observability (@strutvane/observability): OpenTelemetry traces and metrics for requests,
// queries and queue jobs, plus a Prometheus endpoint. Every value has a safe default; delete what
// you don't change.
//
// It does nothing until you configure it in .env:
//   OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318   send traces and metrics to a collector
//   OBSERVABILITY_METRICS_TOKEN=<32+ characters>         open GET /_strutvane/metrics to that token
// The standard OTEL_* variables work too (OTEL_SERVICE_NAME, OTEL_TRACES_SAMPLER, …).
//
// The metrics endpoint is CLOSED without a token, unless you bind a gate in a provider's
// register(): app.container.value(ObservabilityMetricsGateToken, permissionGate())
import { defineConfig } from '@strutvane/framework'

export default defineConfig(() => ({
  /** Master switch (OTEL_SDK_DISABLED=true also turns everything off). */
  enabled: true,
  record: { requests: true, queries: true, jobs: true },
  /** Request path prefixes never traced or measured, e.g. ['/up']. */
  ignorePaths: [],
  /** Request headers to add to spans. Credential headers (authorization, cookie…) are never sent. */
  headers: [],
  /** More keys to hide. Secrets (password, token, …) are always hidden. */
  redact: ['email', 'phone'],
  // acceptTraceparent: not set, so upstream traceparent headers are continued only when the app
  // trusts the proxies in front of it (TRUST_PROXY / config('app.trustProxy')). Set it to decide
  // yourself, e.g. false to always start a new trace.
  /** Trace queries that run outside requests (workers, commands) as their own traces. */
  traceQueriesOutsideRequests: false,
  /** Most label sets per metric; more fold into one overflow series. */
  maxSeries: 1000,
  metricsPath: '/_strutvane/metrics',
}))
`
