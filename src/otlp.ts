/**
 * OTLP 1.x JSON encoding (the protobuf JSON mapping the OTLP/HTTP specification defines) for
 * spans and metrics.
 *
 * Mapping rules that matter: trace and span ids are lowercase **hex** strings (an OTLP exception
 * to protobuf's base64), 64-bit integers are decimal strings, enums are integers, and field names
 * are lowerCamelCase. Every collector accepts this on `POST /v1/traces` and `POST /v1/metrics`.
 *
 * @module
 */
import type { Attributes, MetricData } from './metrics.ts'

/** Span kinds (OTLP enum values). */
export const SPAN_KIND: Readonly<{
  internal: 1
  server: 2
  client: 3
  producer: 4
  consumer: 5
}> = Object.freeze({
  internal: 1,
  server: 2,
  client: 3,
  producer: 4,
  consumer: 5,
})

/** Span status codes (OTLP enum values). */
export const STATUS_CODE: Readonly<{ unset: 0; ok: 1; error: 2 }> = Object.freeze({
  unset: 0,
  ok: 1,
  error: 2,
})

/** Cumulative aggregation temporality (OTLP enum value). */
export const CUMULATIVE = 2

/**
 * A finished span, ready to encode.
 *
 * @example
 * const span: FinishedSpan = { traceId, spanId, name: 'GET /posts/:id', kind: SPAN_KIND.server, startMs, endMs, attributes: {}, status: STATUS_CODE.unset }
 */
export interface FinishedSpan {
  readonly traceId: string
  readonly spanId: string
  readonly parentSpanId?: string
  readonly name: string
  readonly kind: number
  /** Epoch milliseconds (fractional for sub-millisecond precision). */
  readonly startMs: number
  readonly endMs: number
  readonly attributes: Attributes
  readonly status: number
}

/** The instrumentation scope every span and metric is reported under. */
export interface Scope {
  readonly name: string
  readonly version: string
}

type AnyValue =
  | { readonly stringValue: string }
  | { readonly boolValue: boolean }
  | { readonly intValue: string }
  | { readonly doubleValue: number }

interface KeyValue {
  readonly key: string
  readonly value: AnyValue
}

/**
 * Epoch milliseconds (fractional) as OTLP's nanosecond decimal string, without losing precision
 * past 2^53 (whole milliseconds and the sub-millisecond part are converted separately).
 *
 * @example
 * toUnixNano(1_700_000_000_000.5) // '1700000000000500000'
 */
export function toUnixNano(ms: number): string {
  const whole = Math.floor(ms)
  const fraction = Math.round((ms - whole) * 1_000_000)
  return (BigInt(whole) * 1_000_000n + BigInt(fraction)).toString()
}

/**
 * Attributes as OTLP key-values.
 *
 * @example
 * toKeyValues({ 'http.response.status_code': 200 }) // [{ key: 'http.response.status_code', value: { intValue: '200' } }]
 */
export function toKeyValues(attributes: Attributes): KeyValue[] {
  return Object.entries(attributes).map(([key, value]) => ({ key, value: anyValue(value) }))
}

function anyValue(value: Attributes[string]): AnyValue {
  if (typeof value === 'string') return { stringValue: value }
  if (typeof value === 'boolean') return { boolValue: value }
  return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value }
}

/**
 * The body of `POST /v1/traces` for a batch of spans.
 *
 * @example
 * JSON.stringify(encodeSpans(resource, scope, spans))
 */
export function encodeSpans(
  resource: Attributes,
  scope: Scope,
  spans: readonly FinishedSpan[],
): unknown {
  return {
    resourceSpans: [
      {
        resource: { attributes: toKeyValues(resource) },
        scopeSpans: [
          {
            scope,
            spans: spans.map((span) => ({
              traceId: span.traceId,
              spanId: span.spanId,
              ...(span.parentSpanId === undefined ? {} : { parentSpanId: span.parentSpanId }),
              name: span.name,
              kind: span.kind,
              startTimeUnixNano: toUnixNano(span.startMs),
              endTimeUnixNano: toUnixNano(Math.max(span.endMs, span.startMs)),
              attributes: toKeyValues(span.attributes),
              status: { code: span.status },
            })),
          },
        ],
      },
    ],
  }
}

/**
 * The body of `POST /v1/metrics` for collected metrics (cumulative).
 *
 * @example
 * JSON.stringify(encodeMetrics(resource, scope, registry.collect(), registry.startedAt, Date.now()))
 */
export function encodeMetrics(
  resource: Attributes,
  scope: Scope,
  metrics: readonly MetricData[],
  startMs: number,
  nowMs: number,
): unknown {
  const start = toUnixNano(startMs)
  const time = toUnixNano(nowMs)
  return {
    resourceMetrics: [
      {
        resource: { attributes: toKeyValues(resource) },
        scopeMetrics: [
          {
            scope,
            metrics: metrics.map((metric) => {
              const head = { name: metric.name, description: metric.description, unit: metric.unit }
              if (metric.kind === 'counter') {
                return {
                  ...head,
                  sum: {
                    aggregationTemporality: CUMULATIVE,
                    isMonotonic: true,
                    dataPoints: metric.points.map((point) => ({
                      attributes: toKeyValues(point.attributes),
                      startTimeUnixNano: start,
                      timeUnixNano: time,
                      ...(Number.isInteger(point.value)
                        ? { asInt: String(point.value) }
                        : { asDouble: point.value }),
                    })),
                  },
                }
              }
              return {
                ...head,
                histogram: {
                  aggregationTemporality: CUMULATIVE,
                  dataPoints: metric.points.map((point) => ({
                    attributes: toKeyValues(point.attributes),
                    startTimeUnixNano: start,
                    timeUnixNano: time,
                    count: String(point.count),
                    sum: point.sum,
                    min: point.min,
                    max: point.max,
                    bucketCounts: point.buckets.map(String),
                    explicitBounds: metric.boundaries,
                  })),
                },
              }
            }),
          },
        ],
      },
    ],
  }
}
