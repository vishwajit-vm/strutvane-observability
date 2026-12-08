/**
 * The runtime's queue wiring and listener safety, with a real SQLite connection and a queue
 * listener seam (the framework's `QueueManager.listen` contract: one function, a disposer).
 */
import { HTTP_HOOKS } from '@strutvane/framework/contracts'
import { createHooks, runWithContext } from '@strutvane/framework/core'
import { sql } from '@strutvane/framework/database'
import type { QueueEvent, QueueManager } from '@strutvane/framework/queue'
import { describe, expect, it } from 'vitest'
import type { FetchLike } from '../src/exporter.ts'
import { startTelemetry } from '../src/runtime.ts'
import { resolveSettings } from '../src/settings.ts'
import { MemoryLogger, onCleanup, sqliteConnection } from './helpers/app.ts'

function fakeQueue(): {
  queue: QueueManager
  emit: (event: QueueEvent) => void
  listeners: number
} {
  const listeners = new Set<(event: QueueEvent) => void>()
  const queue = {
    listen(listener: (event: QueueEvent) => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  } as unknown as QueueManager
  return {
    queue,
    emit: (event) => {
      for (const listener of listeners) listener(event)
    },
    get listeners() {
      return listeners.size
    },
  }
}

function recordingFetch(): { fetch: FetchLike; bodies: string[] } {
  const bodies: string[] = []
  return {
    bodies,
    fetch: async (_url, init) => {
      bodies.push(String(init.body))
      return new Response('{}', { status: 200 })
    },
  }
}

function start(env: Record<string, string>, config?: Record<string, unknown>) {
  const { settings } = resolveSettings(config, (name) => env[name], 'jobs-app')
  const q = fakeQueue()
  const sink = recordingFetch()
  const logger = new MemoryLogger()
  const connection = sqliteConnection()
  const hooks = createHooks()
  const telemetry = startTelemetry({
    settings,
    hooks,
    logger,
    connection,
    queue: q.queue,
    gate: () => undefined,
    permissions: () => undefined,
    serveEndpoint: false,
    fetch: sink.fetch,
  })
  onCleanup(() => telemetry.shutdown())
  return { telemetry, q, sink, logger, connection, hooks }
}

const ENV = {
  OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector.test:4318',
  OTEL_METRIC_EXPORT_INTERVAL: '3600000',
}

describe('jobs', () => {
  it('counts every job event and makes consumer spans for finished jobs', async () => {
    const { telemetry, q, sink } = start(ENV)
    q.emit({ type: 'queue.job.queued', at: 1, connection: 'db', queue: 'mail', job: 'send' })
    q.emit({ type: 'queue.job.processing', at: 2, connection: 'db', queue: 'mail', job: 'send' })
    q.emit({
      type: 'queue.job.processed',
      at: 1_000,
      connection: 'db',
      queue: 'mail',
      job: 'send',
      durationMs: 250,
    })
    q.emit({
      type: 'queue.job.failed',
      at: 2_000,
      connection: 'db',
      queue: 'mail',
      job: 'send',
      errorCode: 'smtp_down',
    })
    q.emit({ type: 'queue.worker.idle', at: 3, connection: 'db' })
    await telemetry.flush()
    const all = sink.bodies.join('\n')
    expect(all).toContain('"name":"process send"')
    expect(all).toContain('"kind":5')
    expect(all).toContain('"code":2')
    const jobs = telemetry.registry.collect().find((m) => m.name === 'strutvane.queue.jobs')
    expect(jobs?.points.map((p) => p.attributes['strutvane.job.event']).sort()).toEqual([
      'failed',
      'processed',
      'queued',
    ])
    const duration = telemetry.registry
      .collect()
      .find((m) => m.name === 'messaging.process.duration')
    const counts = duration?.kind === 'histogram' ? duration.points.map((p) => p.count) : []
    expect(counts.reduce((a, b) => a + b, 0)).toBe(2)
  })

  it('a job run inside a request joins the request trace', async () => {
    const { telemetry, q, sink, hooks } = start(ENV)
    const request = new Request('http://localhost/sync')
    await runWithContext({ requestId: 'req-sync' }, () =>
      hooks.run(HTTP_HOOKS.request, { request, actor: null, tenant: undefined }),
    )
    runWithContext({ requestId: 'req-sync' }, () =>
      q.emit({
        type: 'queue.job.processed',
        at: Date.now(),
        connection: 'sync',
        job: 'inline',
        durationMs: 1,
      }),
    )
    await hooks.run(HTTP_HOOKS.response, {
      request,
      status: 200,
      requestId: 'req-sync',
      route: '/sync',
    })
    await telemetry.flush()
    const body = JSON.parse(sink.bodies[0] ?? '{}') as {
      resourceSpans: {
        scopeSpans: {
          spans: { traceId: string; kind: number; parentSpanId?: string; spanId: string }[]
        }[]
      }[]
    }
    const spans = body.resourceSpans[0]?.scopeSpans[0]?.spans ?? []
    const server = spans.find((s) => s.kind === 2)
    const job = spans.find((s) => s.kind === 5)
    expect(job?.traceId).toBe(server?.traceId)
    expect(job?.parentSpanId).toBe(server?.spanId)
  })

  it('record.jobs: false subscribes nothing; shutdown unsubscribes', async () => {
    const off = start(ENV, { record: { jobs: false } })
    expect(off.q.listeners).toBe(0)
    const on = start(ENV)
    expect(on.q.listeners).toBe(1)
    await on.telemetry.shutdown()
    expect(on.q.listeners).toBe(0)
  })
})

describe('queries', () => {
  it('measures queries outside requests, and traces them only when asked', async () => {
    const quiet = start(ENV)
    await quiet.connection.run(sql`SELECT 1`)
    await quiet.telemetry.flush()
    expect(quiet.sink.bodies.filter((b) => b.includes('resourceSpans'))).toHaveLength(0)
    expect(
      quiet.telemetry.registry.collect().some((m) => m.name === 'db.client.operation.duration'),
    ).toBe(true)

    const traced = start(ENV, { traceQueriesOutsideRequests: true })
    await traced.connection.run(sql`SELECT 1`)
    await traced.telemetry.flush()
    expect(traced.sink.bodies.join('')).toContain('"name":"SELECT"')
  })

  it('metrics-only mode (no trace export) builds no spans', async () => {
    const { telemetry, connection, sink } = start({ ...ENV, OTEL_TRACES_EXPORTER: 'none' })
    await connection.run(sql`SELECT 1`)
    expect(telemetry.queuedSpans).toBe(0)
    await telemetry.flush()
    expect(sink.bodies.every((b) => !b.includes('resourceSpans'))).toBe(true)
  })
})

describe('listener safety', () => {
  it('a throwing listener body is swallowed, counted and warned about once', async () => {
    const { telemetry, q, logger } = start(ENV)
    const poisoned = { type: 'queue.job.processed', connection: 'db', at: 1 } as QueueEvent
    Object.defineProperty(poisoned, 'job', {
      get() {
        throw new TypeError('boom')
      },
    })
    expect(() => {
      q.emit(poisoned)
      q.emit(poisoned)
    }).not.toThrow()
    expect(logger.messages('warn').filter((m) => m.includes('listener failed'))).toHaveLength(1)
    const dropped = telemetry.registry
      .collect()
      .find((m) => m.name === 'strutvane.observability.dropped')
    expect(dropped?.kind === 'counter' && dropped.points[0]?.value).toBe(2)
  })
})
