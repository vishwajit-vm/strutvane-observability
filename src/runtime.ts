/**
 * The telemetry runtime: instruments, tracer, exporters, the metrics endpoint, and their wiring
 * to the framework's seams. **Loaded lazily** by the provider (`await import('./runtime.ts')`)
 * and only when something is configured, so an app that installs the package but doesn't use it
 * pays nothing at boot (framework#35).
 *
 * Wiring (integration map, RFC §8):
 * - hook `http.onRequest` (`observability.metrics`, after `auth.identity`, `failSoft`): note the
 *   request start and its trace; answer the metrics endpoint for admitted callers;
 * - hook `http.onResponse` (`observability.requests`, `failSoft`): end the server span, record
 *   the request duration;
 * - `Connection.onQuery`: query spans (children of the request through `currentContext()`) and
 *   the query duration;
 * - `QueueManager.listen`: job spans, job duration and the job event counter.
 *
 * Every listener body is guarded: an error is counted, warned about (rate-limited, error name
 * only) and swallowed. Telemetry never fails a request, a query or a job.
 *
 * @module
 */
import { performance } from 'node:perf_hooks'
import {
  HTTP_HOOKS,
  type HttpRequestHookPayload,
  type HttpResponseHookPayload,
  type Logger,
  type PermissionProvider,
} from '@strutvane/framework/contracts'
import { currentContext, type HookRegistry } from '@strutvane/framework/core'
import type { Connection } from '@strutvane/framework/database'
import type { QueueManager } from '@strutvane/framework/queue'
import type { MetricsGate } from './access.ts'
import { createMetricsEndpoint, type MetricsEndpoint } from './endpoint.ts'
import { type FetchLike, MetricPusher, originOf, postJson, SpanBatcher } from './exporter.ts'
import { MetricRegistry } from './metrics.ts'
import { encodeMetrics, encodeSpans, type FinishedSpan, SPAN_KIND, STATUS_CODE } from './otlp.ts'
import { createRedactor } from './redact.ts'
import { type ObservabilitySettings, PACKAGE_VERSION, SCOPE_NAME } from './settings.ts'
import {
  COUNTED_JOB_EVENTS,
  dbMetricAttributes,
  dbSpanAttributes,
  FINISHING_JOB_EVENTS,
  headerAllowList,
  httpMetricAttributes,
  httpSpanAttributes,
  httpSpanName,
  jobMetricAttributes,
  jobSpanAttributes,
} from './spans.ts'
import { Tracer } from './tracer.ts'
import { rateLimitedWarn } from './warn.ts'

/** Name of the `http.onRequest` handler, for other packages' ordering hints. */
export const REQUEST_HOOK_NAME = 'observability.metrics'
/** Name of the `http.onRequest` handler that starts timing (ordered before `auth.identity`). */
export const TIMING_HOOK_NAME = 'observability.timing'
/** Name of the `http.onResponse` handler. */
export const RESPONSE_HOOK_NAME = 'observability.requests'

/** What the runtime needs from the app. */
export interface RuntimeDeps {
  readonly settings: ObservabilitySettings
  readonly hooks: HookRegistry<Record<string, unknown>>
  readonly logger: Logger
  readonly connection: Connection | undefined
  readonly queue: QueueManager | undefined
  /** The app's metrics gate, resolved per request. */
  readonly gate: () => MetricsGate | undefined
  /** The app's permission provider, resolved per request. */
  readonly permissions: () => PermissionProvider | undefined
  /** Whether the app trusts proxies in front of it (`TRUST_PROXY` / `app.trustProxy` > 0). */
  readonly trustedProxies?: boolean
  /** Whether the endpoint should be served (a token is set or a gate is bound). */
  readonly serveEndpoint: boolean
  /** For tests: the fetch used for export. */
  readonly fetch?: FetchLike
  /** For tests: epoch ms (fractional). */
  readonly now?: () => number
}

/**
 * The running telemetry of one app.
 *
 * @example
 * const telemetry = app.make(TelemetryToken)
 * await telemetry.flush()
 */
export interface Telemetry {
  readonly registry: MetricRegistry
  readonly tracer: Tracer
  /** The metrics endpoint, when served. */
  readonly endpoint: MetricsEndpoint | undefined
  /** Spans waiting for export. */
  readonly queuedSpans: number
  /** Send queued spans and push metrics now. */
  flush(): Promise<void>
  /** Unsubscribe everything, stop the timers and make a last bounded flush. */
  shutdown(): Promise<void>
}

const SCOPE = Object.freeze({ name: SCOPE_NAME, version: PACKAGE_VERSION })

/**
 * Start telemetry (see the module docs).
 *
 * @example
 * const telemetry = startTelemetry({ settings, hooks, logger, connection, queue, gate, permissions, serveEndpoint: true })
 */
export function startTelemetry(deps: RuntimeDeps): Telemetry {
  const { settings, logger } = deps
  const now = deps.now ?? (() => performance.timeOrigin + performance.now())
  const fetchImpl = deps.fetch ?? fetch
  const warn = rateLimitedWarn(logger, () => Date.now())
  const redactor = createRedactor({ extraKeys: settings.redact, maxString: 1_024 })
  const registry = new MetricRegistry(settings.maxSeries, now())
  const stops: (() => void)[] = []

  const dropped = registry.counter({
    name: 'strutvane.observability.dropped',
    description: 'Telemetry dropped by the package (queue full, export failed, too many children).',
    unit: '{item}',
  })
  const requestDuration = registry.histogram({
    name: 'http.server.request.duration',
    description: 'Duration of HTTP server requests.',
    unit: 's',
  })
  const queryDuration = registry.histogram({
    name: 'db.client.operation.duration',
    description: 'Duration of database client operations.',
    unit: 's',
  })
  const jobDuration = registry.histogram({
    name: 'messaging.process.duration',
    description: 'Duration of processing one queue job.',
    unit: 's',
  })
  const jobEvents = registry.counter({
    name: 'strutvane.queue.jobs',
    description: 'Queue job events by queue, job and outcome.',
    unit: '{event}',
  })

  const guarded = (fn: () => void): void => {
    try {
      fn()
    } catch (error) {
      dropped.add(1, { signal: 'traces', reason: 'listener_error' })
      warn('listener_error', 'observability: a listener failed', {
        error: error instanceof Error ? error.name : typeof error,
      })
    }
  }

  // Traces: a batcher only when a collector is configured; otherwise spans aren't built at all.
  const tracesTarget = settings.traces
  const batcher =
    tracesTarget === undefined
      ? undefined
      : new SpanBatcher({
          send: (spans) =>
            postJson(tracesTarget, encodeSpans(settings.resource, SCOPE, spans), fetchImpl),
          maxQueueSize: settings.batch.maxQueueSize,
          maxBatchSize: settings.batch.maxBatchSize,
          scheduleDelayMs: settings.batch.scheduleDelayMs,
          onDrop: (count, reason) => dropped.add(count, { signal: 'traces', reason }),
          onFailure: (reason) =>
            warn('export_failed:traces', 'observability: export failed', {
              signal: 'traces',
              collector: originOf(tracesTarget.url),
              reason,
              hint: 'Check that the collector at OTEL_EXPORTER_OTLP_ENDPOINT is reachable and accepts OTLP/HTTP JSON; spans are dropped until it is.',
            }),
        })
  const tracer = new Tracer({
    sampler: settings.sampler,
    // Upstream trace context is client input: honoured only behind proxies the app trusts
    // (TRUST_PROXY > 0), unless the config says otherwise.
    acceptTraceparent: settings.acceptTraceparent ?? deps.trustedProxies === true,
    emit: (span: FinishedSpan) => batcher?.add(span),
    onDrop: (count) => dropped.add(count, { signal: 'traces', reason: 'untracked_child' }),
    now,
  })
  const tracing = batcher !== undefined

  const metricsTarget = settings.metrics
  const pusher =
    metricsTarget === undefined
      ? undefined
      : new MetricPusher({
          push: () =>
            postJson(
              metricsTarget,
              encodeMetrics(
                settings.resource,
                SCOPE,
                registry.collect(),
                registry.startedAt,
                now(),
              ),
              fetchImpl,
            ),
          intervalMs: settings.metricIntervalMs,
          onFailure: (reason) =>
            warn('export_failed:metrics', 'observability: export failed', {
              signal: 'metrics',
              collector: originOf(metricsTarget.url),
              reason,
              hint: 'Check that the collector at OTEL_EXPORTER_OTLP_ENDPOINT is reachable and accepts OTLP/HTTP JSON; totals are sent again on the next push.',
            }),
        })

  const endpoint = deps.serveEndpoint
    ? createMetricsEndpoint({
        path: settings.metricsPath,
        token: settings.metricsToken,
        gate: deps.gate,
        collect: () => registry.collect(),
        onGateError: (error) =>
          warn('gate_error', 'observability: the metrics gate failed; the request was denied', {
            error: error instanceof Error ? error.name : typeof error,
          }),
      })
    : undefined

  // ---- HTTP -------------------------------------------------------------------------------
  const headers = headerAllowList(settings.headers, redactor.sensitive)
  const ignored = (request: Request): boolean => {
    if (endpoint?.matches(request) === true) return true
    const path = new URL(request.url).pathname
    return settings.ignorePaths.some(
      (prefix) => path === prefix || path.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`),
    )
  }
  if (settings.record.requests) {
    // Timing starts in its own hook, ordered before `auth.identity`: a request that hook (or any
    // later one) answers itself still gets its duration and its span.
    stops.push(
      deps.hooks.on(
        HTTP_HOOKS.request,
        (payload) => {
          const p = payload as HttpRequestHookPayload
          guarded(() => {
            if (!ignored(p.request)) tracer.startRequest(p.request, currentContext()?.requestId)
          })
          return undefined
        },
        { name: TIMING_HOOK_NAME, before: ['auth.identity'], failSoft: true },
      ),
    )
  }
  if (endpoint !== undefined)
    stops.push(
      deps.hooks.on(
        HTTP_HOOKS.request,
        async (payload, control) => {
          const p = payload as HttpRequestHookPayload
          if (!endpoint.matches(p.request)) return undefined
          const response = await endpoint.serve(p.request, {
            actor: p.actor,
            permissions: deps.permissions(),
          })
          // Hidden: don't answer and don't stop the chain, so the app's router gives its own 404.
          if (response === undefined) return undefined
          control.stop()
          const answered: HttpRequestHookPayload = { ...p, response }
          return answered
        },
        // failSoft: a failure here must never fail the app's request (and a failure before the
        // endpoint answered means no answer: the app's 404, fail closed).
        { name: REQUEST_HOOK_NAME, after: ['auth.identity'], failSoft: true },
      ),
    )
  if (settings.record.requests) {
    stops.push(
      deps.hooks.on(
        HTTP_HOOKS.response,
        (payload) => {
          const p = payload as HttpResponseHookPayload
          guarded(() => {
            const started = tracer.startedAt(p.request)
            if (started === undefined) return
            const facts = {
              request: p.request,
              status: p.status,
              route: p.route,
              requestId: p.requestId,
            }
            requestDuration.record((now() - started) / 1_000, httpMetricAttributes(facts, redactor))
            if (!tracing) {
              tracer.forget(p.request)
              return
            }
            tracer.endRequest(p.request, {
              name: httpSpanName(normalised(facts.request.method), p.route),
              kind: SPAN_KIND.server,
              attributes: httpSpanAttributes(facts, redactor, headers),
              status: p.status >= 500 ? STATUS_CODE.error : STATUS_CODE.unset,
            })
          })
          return undefined
        },
        { name: RESPONSE_HOOK_NAME, failSoft: true },
      ),
    )
  }

  // ---- Queries ----------------------------------------------------------------------------
  const connection = deps.connection
  if (settings.record.queries && connection !== undefined) {
    const dialect = connection.grammar.dialect
    stops.push(
      connection.onQuery((event) =>
        guarded(() => {
          queryDuration.record(event.durationMs / 1_000, dbMetricAttributes(event, dialect))
          if (!tracing) return
          const end = now()
          const attributes = dbSpanAttributes(event, dialect, redactor)
          tracer.child(
            currentContext()?.requestId,
            {
              name: String(attributes['db.operation.name']),
              kind: SPAN_KIND.client,
              startMs: end - event.durationMs,
              endMs: end,
              attributes,
              status: STATUS_CODE.unset,
            },
            settings.traceQueriesOutsideRequests,
          )
        }),
      ),
    )
  }

  // ---- Jobs -------------------------------------------------------------------------------
  const queue = deps.queue
  if (settings.record.jobs && queue !== undefined) {
    stops.push(
      queue.listen((event) =>
        guarded(() => {
          if (!COUNTED_JOB_EVENTS.has(event.type)) return
          jobEvents.add(1, jobMetricAttributes(event, redactor))
          if (!FINISHING_JOB_EVENTS.has(event.type)) return
          const seconds = (event.durationMs ?? 0) / 1_000
          jobDuration.record(seconds, jobMetricAttributes(event, redactor))
          if (!tracing) return
          const attributes = jobSpanAttributes(event, redactor)
          const span = {
            name: `process ${String(attributes['strutvane.job.name'])}`,
            kind: SPAN_KIND.consumer,
            startMs: event.at - (event.durationMs ?? 0),
            endMs: event.at,
            attributes,
            status: event.type === 'queue.job.failed' ? STATUS_CODE.error : STATUS_CODE.unset,
          }
          // A job run inside a request (the sync driver) joins the request's trace.
          tracer.child(currentContext()?.requestId, span, true)
        }),
      ),
    )
  }

  batcher?.start()
  pusher?.start()

  return {
    registry,
    tracer,
    endpoint,
    get queuedSpans() {
      return batcher?.size ?? 0
    },
    async flush() {
      await Promise.all([batcher?.flush(), pusher?.push()])
    },
    async shutdown() {
      for (const stop of stops.splice(0)) stop()
      // One deadline for the whole shutdown, whatever each export's own timeout is.
      const deadline = Math.min(
        SHUTDOWN_DEADLINE_MS,
        Math.max(tracesTarget?.timeoutMs ?? 0, metricsTarget?.timeoutMs ?? 0, 1),
      )
      await withDeadline(Promise.all([batcher?.stop(), pusher?.stop()]), deadline)
      batcher?.abandon()
    },
  }
}

/** Longest a shutdown waits for the last exports, in ms. */
export const SHUTDOWN_DEADLINE_MS = 5_000

/** Wait for `work`, but no longer than `ms` (the timer never keeps the process alive). */
async function withDeadline(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined
  const expired = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms)
    timer.unref()
  })
  await Promise.race([work.then(() => undefined), expired])
  clearTimeout(timer)
}

/** The method used in span names: the semantic-convention method or `HTTP` for others. */
function normalised(method: string): string {
  const upper = method.toUpperCase()
  return /^(GET|HEAD|POST|PUT|DELETE|CONNECT|OPTIONS|TRACE|PATCH)$/.test(upper) ? upper : 'HTTP'
}
