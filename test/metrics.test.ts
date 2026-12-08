/**
 * Instruments, the cardinality bound, and the Prometheus and OTLP encoders.
 */
import { describe, expect, it } from 'vitest'
import { MetricRegistry } from '../src/metrics.ts'
import { CUMULATIVE, encodeMetrics, encodeSpans, toKeyValues, toUnixNano } from '../src/otlp.ts'
import { PROMETHEUS_CONTENT_TYPE, prometheusName, toPrometheus } from '../src/prometheus.ts'

describe('MetricRegistry', () => {
  it('counts and buckets, ignoring negative and non-finite values', () => {
    const registry = new MetricRegistry(10, 0)
    const counter = registry.counter({ name: 'jobs', description: 'Jobs', unit: '{job}' })
    expect(registry.counter({ name: 'jobs', description: 'x', unit: '1' })).toBe(counter)
    counter.add(1, { q: 'a' })
    counter.add(2, { q: 'a' })
    counter.add(-1, { q: 'a' })
    counter.add(Number.NaN, { q: 'a' })
    const histogram = registry.histogram({ name: 'd', description: 'D', unit: 's' }, [0.1, 1])
    expect(registry.histogram({ name: 'd', description: 'D', unit: 's' })).toBe(histogram)
    for (const value of [0.05, 0.1, 0.5, 3, -1, Number.POSITIVE_INFINITY]) histogram.record(value)
    const [jobs, durations] = registry.collect()
    expect(jobs?.kind === 'counter' && jobs.points[0]?.value).toBe(3)
    expect(durations?.kind === 'histogram' && durations.points[0]).toMatchObject({
      count: 4,
      min: 0.05,
      max: 3,
      buckets: [2, 1, 1],
    })
    registry.counter({ name: 'unused', description: 'u', unit: '1' })
    expect(registry.collect()).toHaveLength(2)
  })

  it('keys series by attributes regardless of order', () => {
    const registry = new MetricRegistry(10, 0)
    const counter = registry.counter({ name: 'c', description: 'c', unit: '1' })
    counter.add(1, { a: 1, b: 'x' })
    counter.add(1, { b: 'x', a: 1 })
    expect(counter.collect().points).toHaveLength(1)
  })

  it('folds label sets past maxSeries into one overflow series (attack-style)', () => {
    const registry = new MetricRegistry(5, 0)
    const counter = registry.counter({ name: 'c', description: 'c', unit: '1' })
    const histogram = registry.histogram({ name: 'h', description: 'h', unit: 's' })
    for (let i = 0; i < 10_000; i++) {
      counter.add(1, { path: `/random/${i}` })
      histogram.record(0.01, { path: `/random/${i}` })
    }
    const collected = counter.collect()
    expect(collected.points).toHaveLength(6)
    const overflow =
      collected.kind === 'counter'
        ? collected.points.find((p) => p.attributes['otel.metric.overflow'] === true)
        : undefined
    expect(overflow?.value).toBe(9_995)
    expect(histogram.collect().points).toHaveLength(6)
  })
})

describe('toPrometheus', () => {
  it('renders counters and cumulative histograms with escaped labels', () => {
    const registry = new MetricRegistry(10, 0)
    registry
      .counter({ name: 'strutvane.queue.jobs', description: 'Jobs\nline', unit: '{event}' })
      .add(2, { 'strutvane.job.name': 'evil"} injected 1\nx\\' })
    registry
      .histogram({ name: 'http.server.request.duration', description: 'D', unit: 's' }, [0.1, 1])
      .record(0.5, { 'http.route': '/a' })
    const text = toPrometheus(registry.collect())
    expect(text).toContain('# HELP strutvane_queue_jobs_total Jobs\\nline')
    expect(text).toContain('# TYPE strutvane_queue_jobs_total counter')
    expect(text).toContain(
      'strutvane_queue_jobs_total{strutvane_job_name="evil\\"} injected 1\\nx\\\\"} 2',
    )
    expect(text).toContain(
      'http_server_request_duration_seconds_bucket{http_route="/a",le="0.1"} 0',
    )
    expect(text).toContain('http_server_request_duration_seconds_bucket{http_route="/a",le="1"} 1')
    expect(text).toContain(
      'http_server_request_duration_seconds_bucket{http_route="/a",le="+Inf"} 1',
    )
    expect(text).toContain('http_server_request_duration_seconds_count{http_route="/a"} 1')
    // Every line is a comment or a sample: nothing a label value contains can start a new line.
    for (const line of text.trim().split('\n'))
      expect(line).toMatch(/^(# (HELP|TYPE) |[a-zA-Z_:][a-zA-Z0-9_:]*(\{.*\})? )/)
    expect(toPrometheus([])).toBe('')
    expect(PROMETHEUS_CONTENT_TYPE).toContain('version=0.0.4')
  })

  it('makes names safe', () => {
    expect(prometheusName('9lives.count-x')).toBe('_9lives_count_x')
  })
})

describe('OTLP encoding', () => {
  it('converts times to nanosecond strings without precision loss', () => {
    expect(toUnixNano(1_700_000_000_000)).toBe('1700000000000000000')
    expect(toUnixNano(1_700_000_000_000.25)).toBe('1700000000000250000')
  })

  it('maps attribute types', () => {
    expect(toKeyValues({ s: 'x', b: true, i: 3, d: 0.5 })).toEqual([
      { key: 's', value: { stringValue: 'x' } },
      { key: 'b', value: { boolValue: true } },
      { key: 'i', value: { intValue: '3' } },
      { key: 'd', value: { doubleValue: 0.5 } },
    ])
  })

  it('encodes spans and metrics in the OTLP JSON shape', () => {
    const scope = { name: 's', version: '1' }
    const spans = encodeSpans({ 'service.name': 'shop' }, scope, [
      {
        traceId: 'a'.repeat(32),
        spanId: 'b'.repeat(16),
        name: 'n',
        kind: 2,
        startMs: 10,
        endMs: 5,
        attributes: {},
        status: 0,
      },
    ]) as { resourceSpans: { scopeSpans: { spans: Record<string, unknown>[] }[] }[] }
    const span = spans.resourceSpans[0]?.scopeSpans[0]?.spans[0]
    expect(span?.['endTimeUnixNano']).toBe(span?.['startTimeUnixNano'])
    expect(span).not.toHaveProperty('parentSpanId')
    const registry = new MetricRegistry(10, 0)
    registry.counter({ name: 'c', description: 'c', unit: '1' }).add(1.5)
    registry.counter({ name: 'i', description: 'i', unit: '1' }).add(2)
    registry.histogram({ name: 'h', description: 'h', unit: 's' }).record(0.2)
    const body = JSON.stringify(encodeMetrics({}, scope, registry.collect(), 0, 1))
    expect(body).toContain('"asDouble":1.5')
    expect(body).toContain('"asInt":"2"')
    expect(body).toContain(`"aggregationTemporality":${CUMULATIVE}`)
    expect(body).toContain('"isMonotonic":true')
    expect(body).toContain('"explicitBounds"')
  })
})
