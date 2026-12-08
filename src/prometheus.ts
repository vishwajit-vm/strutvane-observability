/**
 * The Prometheus text exposition format (version 0.0.4) for collected metrics.
 *
 * Names follow the OpenTelemetry → Prometheus compatibility rules: characters outside
 * `[a-zA-Z0-9_:]` become `_`, the unit `s` adds `_seconds`, and counters end in `_total`. Label
 * values are escaped (`\`, `"`, newline), so no value can break a line or inject a series.
 *
 * @module
 */
import type { Attributes, AttributeValue, MetricData } from './metrics.ts'

/** The content type a scraper expects. */
export const PROMETHEUS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8'

/**
 * A metric or label name made safe for Prometheus.
 *
 * @example
 * prometheusName('http.server.request.duration') // 'http_server_request_duration'
 */
export function prometheusName(name: string): string {
  const safe = name.replace(/[^a-zA-Z0-9_:]/g, '_')
  return /^[0-9]/.test(safe) ? `_${safe}` : safe
}

function metricBaseName(metric: MetricData): string {
  let name = prometheusName(metric.name)
  if (metric.unit === 's' && !name.endsWith('_seconds')) name += '_seconds'
  if (metric.kind === 'counter' && !name.endsWith('_total')) name += '_total'
  return name
}

function escapeLabel(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')
}

function escapeHelp(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n')
}

function labelValue(value: AttributeValue): string {
  return typeof value === 'string' ? value : String(value)
}

function labels(attributes: Attributes, extra?: readonly [string, string]): string {
  const parts = Object.entries(attributes).map(
    ([key, value]) => `${prometheusName(key)}="${escapeLabel(labelValue(value))}"`,
  )
  if (extra !== undefined) parts.push(`${extra[0]}="${escapeLabel(extra[1])}"`)
  return parts.length === 0 ? '' : `{${parts.join(',')}}`
}

function number(value: number): string {
  if (value === Number.POSITIVE_INFINITY) return '+Inf'
  if (value === Number.NEGATIVE_INFINITY) return '-Inf'
  return String(value)
}

/**
 * Render metrics as Prometheus text.
 *
 * @example
 * toPrometheus(registry.collect())
 * // # HELP http_server_request_duration_seconds Duration of HTTP server requests.
 * // # TYPE http_server_request_duration_seconds histogram
 * // http_server_request_duration_seconds_bucket{http_request_method="GET",le="0.005"} 3
 */
export function toPrometheus(metrics: readonly MetricData[]): string {
  const lines: string[] = []
  for (const metric of metrics) {
    const name = metricBaseName(metric)
    lines.push(`# HELP ${name} ${escapeHelp(metric.description)}`)
    if (metric.kind === 'counter') {
      lines.push(`# TYPE ${name} counter`)
      for (const point of metric.points)
        lines.push(`${name}${labels(point.attributes)} ${number(point.value)}`)
      continue
    }
    lines.push(`# TYPE ${name} histogram`)
    for (const point of metric.points) {
      let cumulative = 0
      metric.boundaries.forEach((bound, index) => {
        cumulative += point.buckets[index] ?? 0
        lines.push(`${name}_bucket${labels(point.attributes, ['le', number(bound)])} ${cumulative}`)
      })
      lines.push(`${name}_bucket${labels(point.attributes, ['le', '+Inf'])} ${point.count}`)
      lines.push(`${name}_sum${labels(point.attributes)} ${number(point.sum)}`)
      lines.push(`${name}_count${labels(point.attributes)} ${point.count}`)
    }
  }
  return lines.length === 0 ? '' : `${lines.join('\n')}\n`
}
