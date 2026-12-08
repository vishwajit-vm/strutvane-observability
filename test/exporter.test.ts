/**
 * The transport against a real local collector: success, error statuses, refused connections,
 * timeouts, redirects (refused, so vendor headers never travel), and the batcher's bounds.
 */
import { describe, expect, it } from 'vitest'
import { MetricPusher, originOf, postJson, SpanBatcher } from '../src/exporter.ts'
import type { FinishedSpan } from '../src/otlp.ts'
import { onCleanup } from './helpers/app.ts'
import { startCollector } from './helpers/collector.ts'

const span = (i: number): FinishedSpan => ({
  traceId: 'a'.repeat(32),
  spanId: i.toString(16).padStart(16, '0'),
  name: `s${i}`,
  kind: 1,
  startMs: 1,
  endMs: 2,
  attributes: {},
  status: 0,
})

async function collector(mode?: Parameters<typeof startCollector>[0]) {
  const started = await startCollector(mode)
  onCleanup(() => started.close())
  return started
}

describe('postJson', () => {
  it('posts JSON with the configured headers', async () => {
    const otel = await collector()
    const result = await postJson(
      { url: `${otel.url}/v1/traces`, headers: { 'x-api-key': 'k' }, timeoutMs: 2_000 },
      { a: 1 },
    )
    expect(result).toEqual({ ok: true })
    expect(otel.received[0]?.headers['x-api-key']).toBe('k')
    expect(otel.received[0]?.body).toEqual({ a: 1 })
  })

  it('reports error statuses, refused connections and timeouts without throwing', async () => {
    const failing = await collector({ status: 503 })
    expect(await postJson({ url: failing.url, headers: {}, timeoutMs: 2_000 }, {})).toEqual({
      ok: false,
      reason: 'http_503',
    })
    const slow = await collector({ delayMs: 2_000 })
    const timed = await postJson({ url: slow.url, headers: {}, timeoutMs: 50 }, {})
    expect(timed.ok).toBe(false)
    const gone = await collector()
    const url = gone.url
    await gone.close()
    expect((await postJson({ url, headers: {}, timeoutMs: 1_000 }, {})).ok).toBe(false)
  })

  it('refuses redirects, so vendor headers never reach another host', async () => {
    const elsewhere = await collector()
    const redirecting = await collector({ redirectTo: `${elsewhere.url}/steal` })
    const result = await postJson(
      { url: redirecting.url, headers: { 'x-api-key': 'vendor' }, timeoutMs: 2_000 },
      {},
    )
    expect(result.ok).toBe(false)
    expect(elsewhere.received).toHaveLength(0)
  })

  it('names collectors by origin only', () => {
    const withCredentials = 'https://user:pass@otel.example.com/v1/traces?k=v' // trufflehog:ignore
    expect(originOf(withCredentials)).toBe('https://otel.example.com')
    expect(originOf('not a url')).toBe('invalid-url')
  })
})

describe('SpanBatcher', () => {
  it('drops (never blocks) when the queue is full, and counts', async () => {
    const drops: [number, string][] = []
    const batcher = new SpanBatcher({
      send: async () => ({ ok: true }),
      maxQueueSize: 3,
      maxBatchSize: 10,
      scheduleDelayMs: 60_000,
      onDrop: (count, reason) => drops.push([count, reason]),
      onFailure: () => undefined,
    })
    for (let i = 0; i < 5; i++) batcher.add(span(i))
    expect(batcher.size).toBe(3)
    expect(drops).toEqual([
      [1, 'queue_full'],
      [1, 'queue_full'],
    ])
  })

  it('keeps one export in flight and sends in batches', async () => {
    let inFlight = 0
    let maxInFlight = 0
    const batches: number[] = []
    const batcher = new SpanBatcher({
      send: async (spans) => {
        inFlight++
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise((resolve) => setTimeout(resolve, 5))
        batches.push(spans.length)
        inFlight--
        return { ok: true }
      },
      maxQueueSize: 100,
      maxBatchSize: 4,
      scheduleDelayMs: 60_000,
      onDrop: () => undefined,
      onFailure: () => undefined,
    })
    for (let i = 0; i < 10; i++) batcher.add(span(i))
    await Promise.all([batcher.flush(), batcher.flush()])
    await batcher.flush()
    expect(maxInFlight).toBe(1)
    expect(batches.reduce((a, b) => a + b, 0)).toBe(10)
    expect(Math.max(...batches)).toBeLessThanOrEqual(4)
  })

  it('drops a failed batch, reports it, and stops hammering the collector', async () => {
    let calls = 0
    const drops: [number, string][] = []
    const failures: string[] = []
    const batcher = new SpanBatcher({
      send: async () => {
        calls++
        return { ok: false, reason: 'http_500' }
      },
      maxQueueSize: 100,
      maxBatchSize: 2,
      scheduleDelayMs: 60_000,
      onDrop: (count, reason) => drops.push([count, reason]),
      onFailure: (reason) => failures.push(reason),
    })
    batcher.start()
    batcher.start()
    for (let i = 0; i < 6; i++) batcher.add(span(i))
    await batcher.flush()
    expect(calls).toBeLessThanOrEqual(2)
    expect(failures[0]).toBe('http_500')
    await batcher.stop()
    expect(drops.reduce((sum, [count]) => sum + count, 0)).toBe(6)
    batcher.add(span(99))
    expect(drops.at(-1)).toEqual([1, 'queue_full'])
    batcher.start()
  })

  it('flushes on the schedule', async () => {
    const sent: number[] = []
    const batcher = new SpanBatcher({
      send: async (spans) => {
        sent.push(spans.length)
        return { ok: true }
      },
      maxQueueSize: 10,
      maxBatchSize: 10,
      scheduleDelayMs: 10,
      onDrop: () => undefined,
      onFailure: () => undefined,
    })
    batcher.start()
    batcher.add(span(1))
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(sent).toEqual([1])
    await batcher.stop()
  })
})

describe('MetricPusher', () => {
  it('pushes on the interval, joins a push in flight, reports failures, and pushes on stop', async () => {
    let pushes = 0
    const failures: string[] = []
    const pusher = new MetricPusher({
      push: async () => {
        pushes++
        await new Promise((resolve) => setTimeout(resolve, 5))
        return pushes === 1 ? { ok: false, reason: 'http_502' } : { ok: true }
      },
      intervalMs: 10,
      onFailure: (reason) => failures.push(reason),
    })
    await Promise.all([pusher.push(), pusher.push()])
    expect(pushes).toBe(1)
    expect(failures).toEqual(['http_502'])
    pusher.start()
    pusher.start()
    await new Promise((resolve) => setTimeout(resolve, 50))
    await pusher.stop()
    expect(pushes).toBeGreaterThan(2)
  })
})
