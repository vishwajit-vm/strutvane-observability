/**
 * Defaults that keep data where it belongs: collector headers only over https or to this
 * machine, metrics token strength, the header refuse-list, SQL literal forms, sampling ceilings,
 * proxy trust, and the shutdown deadline.
 */
import { describe, expect, it } from 'vitest'
import type { FetchLike } from '../src/exporter.ts'
import { trustsProxies } from '../src/provider.ts'
import { createRedactor } from '../src/redact.ts'
import { startTelemetry } from '../src/runtime.ts'
import { shouldSample } from '../src/sampler.ts'
import { resolveSettings, safeForHeaders, strongToken } from '../src/settings.ts'
import { headerAllowList, stripLiterals } from '../src/spans.ts'
import { newTraceId } from '../src/traceparent.ts'
import { MemoryLogger } from './helpers/app.ts'

const env =
  (values: Record<string, string>) =>
  (name: string): string | undefined =>
    values[name]

describe('collector headers', () => {
  const cases: [string, boolean][] = [
    ['https://collector.example.com', true],
    ['http://localhost:4318', true],
    ['http://127.0.0.1:4318', true],
    ['http://[::1]:4318', true],
    ['http://collector.internal:4318', false],
    ['http://10.0.0.5:4318', false],
  ]
  it.each(cases)('%s keeps headers: %s', (url, kept) => {
    expect(safeForHeaders(url)).toBe(kept)
    const { settings, warnings } = resolveSettings(
      undefined,
      env({ OTEL_EXPORTER_OTLP_HEADERS: 'x-api-key=zz-key-zz', OTEL_EXPORTER_OTLP_ENDPOINT: url }),
      'a',
    )
    expect(settings.traces).toBeDefined()
    expect(Object.keys(settings.traces?.headers ?? {}).length > 0).toBe(kept)
    if (!kept)
      expect(warnings.map((w) => w.variable)).toContain('OTEL_EXPORTER_OTLP_TRACES_HEADERS')
    expect(JSON.stringify(warnings)).not.toContain('zz-key-zz')
  })
})

describe('metrics token strength', () => {
  it.each([
    'a'.repeat(64),
    'ab'.repeat(32),
    'abcdefgh'.repeat(8),
    'short1234',
    `${'0123456789abcdef'.repeat(2)} x`,
  ])('refuses %s', (weak) => {
    const { settings, warnings } = resolveSettings(
      undefined,
      env({ OBSERVABILITY_METRICS_TOKEN: weak }),
      'a',
    )
    expect(settings.metricsToken).toBeUndefined()
    expect(warnings[0]?.variable).toBe('OBSERVABILITY_METRICS_TOKEN')
    expect(JSON.stringify(warnings)).not.toContain(weak)
  })
  it('accepts a varied token', () => {
    expect(strongToken('0123456789abcdef'.repeat(2))).toBe(true)
  })
})

describe('header refuse-list', () => {
  it('refuses credential, client-address and sensitive-looking headers even when listed', () => {
    const redactor = createRedactor()
    const listed = [
      'user-agent',
      'x-auth-token',
      'x-amz-security-token',
      'cf-access-jwt-assertion',
      'x-goog-iap-jwt-assertion',
      'x-forwarded-for',
      'x-real-ip',
      'cf-connecting-ip',
      'forwarded',
      'true-client-ip',
      'x-session-token',
      'x-client-secret',
      'accept-language',
    ]
    expect(headerAllowList(listed, redactor.sensitive)).toEqual(['user-agent', 'accept-language'])
  })
})

describe('stripLiterals forms', () => {
  it.each([
    ['postgres', 'SELECT $$secret body$$', 'SELECT ?'],
    ['postgres', "DO $fn$ BEGIN PERFORM 'x'; END $fn$", 'DO ?'],
    [
      'postgres',
      'SELECT * FROM t WHERE a = $1 AND b = $2',
      'SELECT * FROM t WHERE a = $1 AND b = $2',
    ],
    ['postgres', "SELECT E'it\\'s secret'", 'SELECT ?'],
    ['postgres', 'SELECT "secret_col" FROM "users"', 'SELECT "secret_col" FROM "users"'],
    ['mysql', "SELECT 'it\\'s secret'", 'SELECT ?'],
    ['mariadb', 'SELECT "double quoted secret"', 'SELECT ?'],
    ['mysql', 'SELECT "a\\"b secret"', 'SELECT ?'],
    [
      'sqlite',
      'SELECT * FROM t2 WHERE pin = 4242 AND x > 1.5e3 AND h = 0xFF LIMIT 10',
      'SELECT * FROM t2 WHERE pin = ? AND x > ? AND h = ? LIMIT ?',
    ],
    ['sqlite', 'SELECT .5, col_1 FROM t WHERE id = ?1', 'SELECT ?, col_1 FROM t WHERE id = ?1'],
  ])('%s: %s', (dialect, input, expected) => {
    expect(stripLiterals(input, dialect)).toBe(expected)
  })
})

describe('sampling ceilings', () => {
  const sampled = (traceId: string) => ({ traceId, spanId: 'b'.repeat(16), sampled: true })
  it('a sampled upstream flag never raises sampling above the local ratio', () => {
    let kept = 0
    for (let i = 0; i < 2_000; i++) {
      const id = newTraceId()
      if (shouldSample({ kind: 'parentbased_traceidratio', ratio: 0.1 }, id, sampled(id))) kept++
    }
    expect(kept).toBeGreaterThan(100)
    expect(kept).toBeLessThan(320)
    expect(
      shouldSample({ kind: 'parentbased_traceidratio', ratio: 1 }, 'a'.repeat(32), {
        ...sampled('a'.repeat(32)),
        sampled: false,
      }),
    ).toBe(false)
  })

  it('an upstream trace id cannot choose its own ratio outcome', () => {
    // These ids would always pass an unkeyed low-bits check at ratio 0.1.
    let kept = 0
    for (let i = 0; i < 2_000; i++) {
      const id = `${newTraceId().slice(0, 18)}${i.toString(16).padStart(14, '0')}`
      if (shouldSample({ kind: 'traceidratio', ratio: 0.1 }, id, sampled(id))) kept++
    }
    expect(kept).toBeLessThan(320)
  })
})

describe('proxy trust', () => {
  it('trusts upstream context only for a positive whole proxy count', () => {
    expect(trustsProxies(1, undefined)).toBe(true)
    expect(trustsProxies(undefined, '2')).toBe(true)
    for (const [configured, value] of [
      [undefined, undefined],
      [0, '1'],
      [undefined, 'abc'],
      [undefined, '1.5'],
      ['x', undefined],
      [-1, undefined],
    ] as const)
      expect(trustsProxies(configured, value)).toBe(false)
  })
})

describe('shutdown deadline', () => {
  it('returns within the deadline when the collector never answers, counting what it drops', async () => {
    const hanging: FetchLike = () => new Promise<Response>(() => undefined)
    const { settings } = resolveSettings(
      undefined,
      env({
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:9',
        OTEL_EXPORTER_OTLP_TIMEOUT: '200',
        OTEL_METRIC_EXPORT_INTERVAL: '3600000',
      }),
      'a',
    )
    const telemetry = startTelemetry({
      settings,
      hooks: { on: () => () => undefined, run: async (_h, p) => p, order: () => [] },
      logger: new MemoryLogger(),
      connection: undefined,
      queue: undefined,
      gate: () => undefined,
      permissions: () => undefined,
      serveEndpoint: false,
      fetch: hanging,
    })
    telemetry.tracer.root({ name: 'x', kind: 1, startMs: 1, endMs: 2, attributes: {}, status: 0 })
    const started = performance.now()
    await telemetry.shutdown()
    expect(performance.now() - started).toBeLessThan(1_500)
    expect(telemetry.queuedSpans).toBe(0)
  })
})
