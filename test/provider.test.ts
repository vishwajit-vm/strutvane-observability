/**
 * The provider in a real booted Application: activation, request/query spans and metrics sent to
 * a real local collector over HTTP, the metrics endpoint's access rules (attack-style), and the
 * app staying fast and healthy when the collector is down or slow.
 */
import { randomBytes } from 'node:crypto'
import { HTTP_HOOKS, type HttpRequestHookPayload } from '@strutvane/framework/contracts'
import { HooksToken } from '@strutvane/framework/core'
import { sql } from '@strutvane/framework/database'
import { describe, expect, it } from 'vitest'
import { TelemetryToken } from '../src/provider.ts'
import {
  ACTORS,
  type ObsApp,
  obsApp,
  onCleanup,
  permissionsFor,
  type TestRouter,
} from './helpers/app.ts'
import { attributesOf, type Collector, spansOf, startCollector } from './helpers/collector.ts'
import { generatedSettings } from './helpers/generated-config.ts'

const TOKEN = randomBytes(32).toString('hex') // generated per run, never a real secret
const METRICS = '/_strutvane/metrics'

async function collector(mode?: Parameters<typeof startCollector>[0]): Promise<Collector> {
  const started = await startCollector(mode)
  onCleanup(() => started.close())
  return started
}

function postsRoutes(router: TestRouter, connection: ObsApp['connection']): void {
  router.get('/posts/{id}', async () => {
    await connection.run(sql`SELECT 1 AS one, ${'hunter2-secret'} AS bound`)
    await connection.run(sql`SELECT 'password=letmein' AS literal`)
    return Response.json({ ok: true })
  })
  router.get('/boom', () => new Response('no', { status: 503 }))
}

/** A collector-backed app with the posts routes. */
async function tracedApp(
  extraEnv: Record<string, string> = {},
  settings?: Record<string, unknown>,
): Promise<{ fixture: ObsApp; otel: Collector }> {
  const otel = await collector()
  const fixture = await obsApp({
    env: {
      OTEL_EXPORTER_OTLP_ENDPOINT: otel.url,
      OTEL_METRIC_EXPORT_INTERVAL: '3600000',
      ...extraEnv,
    },
    routes: postsRoutes,
    ...(settings === undefined ? {} : { settings }),
  })
  return { fixture, otel }
}

describe('activation', () => {
  it('does nothing when nothing is configured: no telemetry, no endpoint', async () => {
    const fixture = await obsApp({ routes: postsRoutes })
    expect(fixture.app.container.has(TelemetryToken)).toBe(false)
    expect(
      (await fixture.call(METRICS, { headers: { authorization: `Bearer ${TOKEN}` } })).status,
    ).toBe(404)
    expect(fixture.logger.messages('warn')).toEqual([])
  })

  it('OTEL_SDK_DISABLED and enabled: false switch everything off', async () => {
    const otel = await collector()
    const a = await obsApp({
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: otel.url, OTEL_SDK_DISABLED: 'true' },
    })
    expect(a.app.container.has(TelemetryToken)).toBe(false)
    const b = await obsApp({
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: otel.url },
      settings: { enabled: false },
    })
    expect(b.app.container.has(TelemetryToken)).toBe(false)
  })

  it('an invalid config file fails the boot naming the setting', async () => {
    await expect(obsApp({ settings: { sampleRate: 2 } })).rejects.toThrow(
      /unknown setting "sampleRate"/,
    )
  })

  it('invalid env values warn by name, never by value, and keep that part off', async () => {
    const fixture = await obsApp({
      env: {
        OTEL_EXPORTER_OTLP_ENDPOINT: 'https://user:s3cretpass@collector.example.com', // trufflehog:ignore
        OBSERVABILITY_METRICS_TOKEN: 'short-secret-value',
      },
    })
    expect(fixture.app.container.has(TelemetryToken)).toBe(false)
    const dump = fixture.logger.dump()
    expect(dump).toContain('OTEL_EXPORTER_OTLP_ENDPOINT')
    expect(dump).toContain('OBSERVABILITY_METRICS_TOKEN')
    expect(dump).not.toContain('s3cretpass')
    expect(dump).not.toContain('short-secret-value')
  })
})

describe('traces and metrics over OTLP/HTTP', () => {
  it('exports a server span with query children, named by the route template', async () => {
    const { fixture, otel } = await tracedApp({ OTEL_SERVICE_NAME: 'shop' })
    const response = await fixture.call('/posts/42?token=abc123&page=2')
    expect(response.status).toBe(200)
    await fixture.telemetry().flush()
    const traces = otel.on('/v1/traces')
    expect(traces.length).toBeGreaterThan(0)
    expect(traces[0]?.headers['content-type']).toBe('application/json')
    const spans = spansOf(traces)
    const server = spans.find((s) => s['kind'] === 2)
    expect(server?.['name']).toBe('GET /posts/{id}')
    const attrs = attributesOf(server ?? {})
    expect(attrs['http.route']).toBe('/posts/{id}')
    expect(attrs['http.response.status_code']).toBe('200')
    expect(attrs['http.request.method']).toBe('GET')
    const queries = spans.filter((s) => s['kind'] === 3)
    expect(queries).toHaveLength(2)
    for (const query of queries) {
      expect(query['traceId']).toBe(server?.['traceId'])
      expect(query['parentSpanId']).toBe(server?.['spanId'])
    }
    const body = traces[0]?.body as {
      resourceSpans: {
        resource: { attributes: { key: string; value: { stringValue: string } }[] }
      }[]
    }
    const service = body.resourceSpans[0]?.resource.attributes.find((a) => a.key === 'service.name')
    expect(service?.value.stringValue).toBe('shop')
  })

  it('no secret leaves the process: no bindings, no literals, no query string, no credential headers', async () => {
    const { fixture, otel } = await tracedApp(
      {},
      { headers: ['user-agent', 'authorization', 'cookie'] },
    )
    await fixture.call('/posts/7?token=abc123secretvalue', {
      headers: {
        authorization: 'Bearer abcdefghijklmnopqrstuvwxyz',
        cookie: 'session=supersecretcookie',
        'user-agent': 'vitest password=hunter3',
      },
    })
    await fixture.telemetry().flush()
    const raw = otel.received.map((r) => r.raw).join('\n')
    for (const secret of [
      'hunter2-secret',
      'letmein',
      'abc123secretvalue',
      'abcdefghijklmnopqrstuvwxyz',
      'supersecretcookie',
      'hunter3',
    ])
      expect(raw).not.toContain(secret)
    expect(raw).toContain('http.request.header.user-agent')
    expect(raw).not.toContain('http.request.header.authorization')
  })

  it('continues an upstream traceparent behind trusted proxies and marks 5xx as errors', async () => {
    const { fixture, otel } = await tracedApp({ TRUST_PROXY: '1' })
    await fixture.call('/boom', {
      headers: { traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01' },
    })
    await fixture.telemetry().flush()
    const server = spansOf(otel.on('/v1/traces')).find((s) => s['kind'] === 2)
    expect(server?.['traceId']).toBe('4bf92f3577b34da6a3ce929d0e0e4736')
    expect(server?.['parentSpanId']).toBe('00f067aa0ba902b7')
    expect(server?.['status']).toEqual({ code: 2 })
    expect(attributesOf(server ?? {})['error.type']).toBe('503')
  })

  it('upstream trace context is ignored by default and with acceptTraceparent: false; always_off exports no spans but still counts', async () => {
    const plain = await tracedApp()
    await plain.fixture.call('/boom', {
      headers: { traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01' },
    })
    await plain.fixture.telemetry().flush()
    const own = spansOf(plain.otel.on('/v1/traces')).find((s) => s['kind'] === 2)
    expect(own?.['traceId']).not.toBe('4bf92f3577b34da6a3ce929d0e0e4736')
    expect(own).not.toHaveProperty('parentSpanId')

    const { fixture, otel } = await tracedApp({ TRUST_PROXY: '1' }, { acceptTraceparent: false })
    await fixture.call('/boom', {
      headers: { traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01' },
    })
    await fixture.telemetry().flush()
    const server = spansOf(otel.on('/v1/traces')).find((s) => s['kind'] === 2)
    expect(server?.['traceId']).not.toBe('4bf92f3577b34da6a3ce929d0e0e4736')

    const off = await tracedApp({ OTEL_TRACES_SAMPLER: 'always_off' })
    await off.fixture.call('/posts/1')
    await off.fixture.telemetry().flush()
    expect(spansOf(off.otel.on('/v1/traces'))).toHaveLength(0)
    const metrics = JSON.stringify(off.otel.on('/v1/metrics').map((r) => r.body))
    expect(metrics).toContain('http.server.request.duration')
    expect(metrics).toContain('db.client.operation.duration')
  })

  it('with the installed config file: a client traceparent starts a new trace unless TRUST_PROXY is set', async () => {
    const upstream = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01'
    const direct = await tracedApp({}, generatedSettings())
    await direct.fixture.call('/posts/1', { headers: { traceparent: upstream } })
    await direct.fixture.telemetry().flush()
    const own = spansOf(direct.otel.on('/v1/traces')).find((s) => s['kind'] === 2)
    expect(own).toBeDefined()
    expect(own?.['traceId']).not.toBe('0af7651916cd43dd8448eb211c80319c')
    expect(own).not.toHaveProperty('parentSpanId')

    const proxied = await tracedApp({ TRUST_PROXY: '1' }, generatedSettings())
    await proxied.fixture.call('/posts/1', { headers: { traceparent: upstream } })
    await proxied.fixture.telemetry().flush()
    const continued = spansOf(proxied.otel.on('/v1/traces')).find((s) => s['kind'] === 2)
    expect(continued?.['traceId']).toBe('0af7651916cd43dd8448eb211c80319c')
    expect(continued?.['parentSpanId']).toBe('b7ad6b7169203331')
  })

  it('pushes cumulative metrics in OTLP JSON', async () => {
    const { fixture, otel } = await tracedApp()
    await fixture.call('/posts/1')
    await fixture.call('/posts/2')
    await fixture.telemetry().flush()
    const body = otel.on('/v1/metrics').at(-1)?.body as {
      resourceMetrics: {
        scopeMetrics: {
          metrics: {
            name: string
            histogram?: {
              aggregationTemporality: number
              dataPoints: { count: string; attributes: { key: string }[] }[]
            }
          }[]
        }[]
      }[]
    }
    const metric = body.resourceMetrics[0]?.scopeMetrics[0]?.metrics.find(
      (m) => m.name === 'http.server.request.duration',
    )
    expect(metric?.histogram?.aggregationTemporality).toBe(2)
    expect(metric?.histogram?.dataPoints[0]?.count).toBe('2')
  })

  it('ignores configured paths and the metrics endpoint itself', async () => {
    const { fixture, otel } = await tracedApp(
      { OBSERVABILITY_METRICS_TOKEN: TOKEN },
      { ignorePaths: ['/posts'] },
    )
    await fixture.call('/posts/1')
    await fixture.call(METRICS, { headers: { authorization: `Bearer ${TOKEN}` } })
    await fixture.telemetry().flush()
    expect(spansOf(otel.on('/v1/traces')).filter((s) => s['kind'] === 2)).toHaveLength(0)
  })
})

describe('collector down or slow (attack-style)', () => {
  it('a refused connection never fails or slows requests; one rate-limited warning names the origin only', async () => {
    const otel = await collector()
    const url = otel.url
    await otel.close()
    const fixture = await obsApp({
      env: {
        OTEL_EXPORTER_OTLP_ENDPOINT: url,
        OTEL_EXPORTER_OTLP_HEADERS: 'x-api-key=vendor-secret-key-123',
        OTEL_METRIC_EXPORT_INTERVAL: '3600000',
      },
      routes: postsRoutes,
    })
    for (let i = 0; i < 5; i++) expect((await fixture.call('/posts/1')).status).toBe(200)
    await fixture.telemetry().flush()
    await fixture.telemetry().flush()
    const warnings = fixture.logger.messages('warn').filter((m) => m.includes('export failed'))
    expect(warnings.length).toBeGreaterThanOrEqual(1)
    expect(warnings.length).toBeLessThanOrEqual(2) // one per signal per minute
    expect(fixture.logger.dump()).not.toContain('vendor-secret-key-123')
    expect(fixture.logger.dump()).toContain(new URL(url).origin)
  })

  it('a slow collector does not block requests (export runs off the request path, with a timeout)', async () => {
    const otel = await collector({ delayMs: 5_000 })
    const fixture = await obsApp({
      env: {
        OTEL_EXPORTER_OTLP_ENDPOINT: otel.url,
        OTEL_EXPORTER_OTLP_TIMEOUT: '200',
        OTEL_BSP_MAX_EXPORT_BATCH_SIZE: '1',
        OTEL_METRIC_EXPORT_INTERVAL: '3600000',
      },
      routes: postsRoutes,
    })
    const started = performance.now()
    for (let i = 0; i < 10; i++) expect((await fixture.call('/posts/1')).status).toBe(200)
    expect(performance.now() - started).toBeLessThan(3_000)
    await fixture.telemetry().flush()
    expect(fixture.logger.messages('warn').some((m) => m.includes('export failed'))).toBe(true)
  })

  it('a full queue drops and counts instead of growing', async () => {
    const otel = await collector({ delayMs: 2_000 })
    const fixture = await obsApp({
      env: {
        OTEL_EXPORTER_OTLP_ENDPOINT: otel.url,
        OTEL_BSP_MAX_QUEUE_SIZE: '4',
        OTEL_BSP_MAX_EXPORT_BATCH_SIZE: '4',
        OTEL_EXPORTER_OTLP_TIMEOUT: '100',
        OTEL_METRIC_EXPORT_INTERVAL: '3600000',
        OBSERVABILITY_METRICS_TOKEN: TOKEN,
      },
      routes: postsRoutes,
    })
    for (let i = 0; i < 10; i++) await fixture.call('/posts/1')
    expect(fixture.telemetry().queuedSpans).toBeLessThanOrEqual(4)
    const text = await (
      await fixture.call(METRICS, { headers: { authorization: `Bearer ${TOKEN}` } })
    ).text()
    expect(text).toMatch(
      /strutvane_observability_dropped_total\{signal="traces",reason="queue_full"\} \d+/,
    )
  })
})

describe('metrics endpoint (attack-style)', () => {
  it('is closed without a token or gate: the app own 404', async () => {
    const otel = await collector()
    const fixture = await obsApp({ env: { OTEL_EXPORTER_OTLP_ENDPOINT: otel.url } })
    const answer = await fixture.call(METRICS, { headers: { authorization: `Bearer ${TOKEN}` } })
    const unknown = await fixture.call('/no-such-path')
    expect(answer.status).toBe(404)
    const strip = async (r: Response) => {
      const { traceId: _t, instance: _i, ...rest } = (await r.json()) as Record<string, unknown>
      return rest
    }
    expect(await strip(answer)).toEqual(await strip(unknown))
  })

  it('a token admits only the exact bearer value from the header', async () => {
    const fixture = await obsApp({
      env: { OBSERVABILITY_METRICS_TOKEN: TOKEN },
      routes: postsRoutes,
    })
    await fixture.call('/posts/1')
    const ok = await fixture.call(METRICS, { headers: { authorization: `Bearer ${TOKEN}` } })
    expect(ok.status).toBe(200)
    expect(ok.headers.get('content-type')).toContain('text/plain; version=0.0.4')
    expect(ok.headers.get('cache-control')).toBe('no-store')
    const text = await ok.text()
    expect(text).toContain('# TYPE http_server_request_duration_seconds histogram')
    expect(text).toContain('http_route="/posts/{id}"')
    for (const attempt of [
      { authorization: `Bearer ${TOKEN}x` },
      { authorization: `Bearer ${TOKEN.slice(0, -1)}` },
      { authorization: `Basic ${TOKEN}` },
      { authorization: TOKEN },
      {},
    ])
      expect((await fixture.call(METRICS, { headers: attempt })).status).toBe(404)
    expect((await fixture.call(`${METRICS}?token=${TOKEN}`)).status).toBe(404)
  })

  it('admitted callers get 405 for writes and an empty HEAD', async () => {
    const fixture = await obsApp({ env: { OBSERVABILITY_METRICS_TOKEN: TOKEN } })
    const post = await fixture.call(METRICS, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    expect(post.status).toBe(405)
    expect(post.headers.get('content-type')).toBe('application/problem+json')
    expect(((await post.json()) as { code: string }).code).toBe('observability_method_not_allowed')
    const head = await fixture.call(METRICS, {
      method: 'HEAD',
      headers: { authorization: `Bearer ${TOKEN}` },
    })
    expect(head.status).toBe(200)
  })

  it('permissionGate admits exact platform grants only; a throwing gate denies', async () => {
    const { permissionGate } = await import('../src/provider.ts')
    const fixture = await obsApp({
      env: { APP_ENV: 'testing' },
      gate: permissionGate(),
      permissions: permissionsFor({
        'ops-1': ['observability.view'],
        'ops-2': ['*'],
        'a-1': ['observability.view'],
      }),
    })
    expect((await fixture.call(METRICS, { actor: ACTORS.operator })).status).toBe(200)
    expect((await fixture.call(METRICS, { actor: ACTORS.other })).status).toBe(404)
    expect((await fixture.call(METRICS, { actor: ACTORS.tenantAdmin })).status).toBe(404)
    expect((await fixture.call(METRICS)).status).toBe(404)

    const throwing = await obsApp({
      gate: () => {
        throw new Error('gate broke')
      },
    })
    expect((await throwing.call(METRICS, { actor: ACTORS.operator })).status).toBe(404)
    expect(throwing.logger.messages('warn').some((m) => m.includes('metrics gate failed'))).toBe(
      true,
    )
  })
})

describe('shutdown', () => {
  it('flushes queued spans on shutdown and unsubscribes', async () => {
    const { fixture, otel } = await tracedApp({ OTEL_BSP_SCHEDULE_DELAY: '3600000' })
    await fixture.call('/posts/1')
    expect(otel.on('/v1/traces')).toHaveLength(0)
    await fixture.app.shutdown()
    expect(spansOf(otel.on('/v1/traces')).length).toBeGreaterThan(0)
  })
})

describe('requests answered by earlier hooks, ignored requests', () => {
  /** An app with a hook named like the auth package's that answers some paths itself. */
  async function withAnsweringHook(settings?: Record<string, unknown>) {
    const traced = await tracedApp({}, settings)
    const { fixture } = traced
    fixture.app.make(HooksToken).on(
      HTTP_HOOKS.request,
      async (payload, control) => {
        const p = payload as HttpRequestHookPayload
        if (!new URL(p.request.url).pathname.startsWith('/api/auth/')) return undefined
        await fixture.connection.run(sql`SELECT 2 AS session_lookup`)
        control.stop()
        const answered: HttpRequestHookPayload = {
          ...p,
          response: Response.json({ signedIn: false }, { status: 401 }),
        }
        return answered
      },
      { name: 'auth.identity' },
    )
    return traced
  }

  it('times and traces a request an earlier hook answers, with its queries', async () => {
    const { fixture, otel } = await withAnsweringHook()
    const response = await fixture.call('/api/auth/session')
    expect(response.status).toBe(401)
    await fixture.telemetry().flush()
    const spans = spansOf(otel.on('/v1/traces'))
    const server = spans.find((s) => s['kind'] === 2)
    expect(server).toBeDefined()
    expect(attributesOf(server ?? {})['http.response.status_code']).toBe('401')
    const query = spans.find((s) => s['kind'] === 3)
    expect(query?.['parentSpanId']).toBe(server?.['spanId'])
    const metrics = JSON.stringify(otel.on('/v1/metrics').map((r) => r.body))
    expect(metrics).toContain('"intValue":"401"')
    expect(fixture.telemetry().tracer.activeRequests).toBe(0)
  })

  it('holds nothing for ignored paths or with record.requests: false', async () => {
    for (const settings of [
      { ignorePaths: ['/posts', '/api/auth'] },
      { record: { requests: false } },
    ]) {
      const { fixture, otel } = await withAnsweringHook(settings)
      await fixture.call('/posts/1')
      await fixture.call('/api/auth/session')
      expect(fixture.telemetry().tracer.activeRequests).toBe(0)
      await fixture.telemetry().flush()
      expect(spansOf(otel.on('/v1/traces'))).toHaveLength(0)
    }
  })

  it('queries made while the metrics endpoint decides access are not traced', async () => {
    const otel = await collector()
    let lookups = 0
    const fixture = await obsApp({
      env: { OTEL_EXPORTER_OTLP_ENDPOINT: otel.url, OTEL_METRIC_EXPORT_INTERVAL: '3600000' },
      gate: async () => {
        lookups++
        await fixture.connection.run(sql`SELECT 3 AS gate_lookup`)
        return false
      },
    })
    for (let i = 0; i < 20; i++) await fixture.call(METRICS)
    expect(lookups).toBe(20)
    expect(fixture.telemetry().tracer.activeRequests).toBe(0)
    await fixture.telemetry().flush()
    expect(spansOf(otel.on('/v1/traces')).filter((s) => s['kind'] === 3)).toHaveLength(0)
  })
})
