/**
 * Settings: strict config file, lenient environment (warn by name, never by value), the OTEL_*
 * variables honoured, and the list parser (fuzzed).
 */

import { readFileSync } from 'node:fs'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { isObservabilityError } from '../src/errors.ts'
import { PACKAGE_VERSION, parseKeyValueList, resolveSettings } from '../src/settings.ts'

const env =
  (values: Record<string, string>) =>
  (name: string): string | undefined =>
    values[name]

describe('PACKAGE_VERSION', () => {
  it('is the version in package.json (telemetry.sdk.version and the scope report it)', () => {
    const manifest: unknown = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    )
    expect(PACKAGE_VERSION).toBe(Reflect.get(manifest as object, 'version'))
    expect(PACKAGE_VERSION).toMatch(/^\d+\.\d+\.\d+/)
  })
})

describe('resolveSettings: defaults', () => {
  it('exports nothing and closes the endpoint when nothing is set', () => {
    const { settings, warnings } = resolveSettings(undefined, env({}), 'shop')
    expect(settings.disabled).toBe(false)
    expect(settings.traces).toBeUndefined()
    expect(settings.metrics).toBeUndefined()
    expect(settings.metricsToken).toBeUndefined()
    expect(settings.serviceName).toBe('shop')
    expect(settings.sampler).toEqual({ kind: 'parentbased_always_on', ratio: 1 })
    expect(settings.batch).toEqual({ maxQueueSize: 2048, maxBatchSize: 512, scheduleDelayMs: 5000 })
    expect(settings.metricsPath).toBe('/_strutvane/metrics')
    expect(warnings).toEqual([])
  })
})

describe('resolveSettings: environment', () => {
  it('derives signal URLs, headers and timeouts from the OTEL variables', () => {
    const { settings, warnings } = resolveSettings(
      undefined,
      env({
        OTEL_EXPORTER_OTLP_ENDPOINT: 'https://collector:4318/',
        OTEL_EXPORTER_OTLP_HEADERS: 'x-api-key=abc%3D%3D,x-team=ops',
        OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: 'https://metrics.example.com/ingest',
        OTEL_EXPORTER_OTLP_METRICS_HEADERS: 'x-team=metrics',
        OTEL_EXPORTER_OTLP_TIMEOUT: '2500',
        OTEL_SERVICE_NAME: 'billing',
        OTEL_RESOURCE_ATTRIBUTES: 'deployment.environment=prod,db.password=hunter2',
        OTEL_TRACES_SAMPLER: 'parentbased_traceidratio',
        OTEL_TRACES_SAMPLER_ARG: '0.25',
        OTEL_BSP_MAX_QUEUE_SIZE: '100',
        OTEL_BSP_MAX_EXPORT_BATCH_SIZE: '50',
        OTEL_METRIC_EXPORT_INTERVAL: '15000',
      }),
      'shop',
    )
    expect(warnings).toEqual([])
    expect(settings.traces).toEqual({
      url: 'https://collector:4318/v1/traces',
      headers: { 'x-api-key': 'abc==', 'x-team': 'ops' },
      timeoutMs: 2500,
    })
    expect(settings.metrics?.url).toBe('https://metrics.example.com/ingest')
    expect(settings.metrics?.headers['x-team']).toBe('metrics')
    expect(settings.serviceName).toBe('billing')
    expect(settings.resource['deployment.environment']).toBe('prod')
    expect(settings.resource['db.password']).toBe('[REDACTED]')
    expect(settings.sampler).toEqual({ kind: 'parentbased_traceidratio', ratio: 0.25 })
    expect(settings.batch.maxBatchSize).toBe(50)
    expect(settings.metricIntervalMs).toBe(15_000)
  })

  it('turns signals off with none, SDK_DISABLED, or the config file', () => {
    const base = { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c:4318' }
    const none = resolveSettings(
      undefined,
      env({ ...base, OTEL_TRACES_EXPORTER: 'none', OTEL_METRICS_EXPORTER: 'prometheus' }),
      'a',
    )
    expect(none.settings.traces).toBeUndefined()
    expect(none.settings.metrics).toBeUndefined()
    expect(none.warnings).toEqual([])
    expect(
      resolveSettings(undefined, env({ ...base, OTEL_SDK_DISABLED: 'TRUE' }), 'a').settings
        .disabled,
    ).toBe(true)
    expect(resolveSettings({ traces: false }, env(base), 'a').settings.traces).toBeUndefined()
    expect(
      resolveSettings(
        { endpoint: 'http://cfg:4318', serviceName: 'cfg' },
        env({ OTEL_SERVICE_NAME: 'env' }),
        'a',
      ).settings,
    ).toMatchObject({
      serviceName: 'cfg',
      traces: { url: 'http://cfg:4318/v1/traces' },
    })
  })

  it('warns by variable name (never the value) and keeps that part off', () => {
    const secret = 'zz-super-secret-zz'
    const { settings, warnings } = resolveSettings(
      undefined,
      env({
        OTEL_EXPORTER_OTLP_ENDPOINT: `https://u:${secret}@c.example.com`, // trufflehog:ignore
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'ftp://c.example.com',
        OTEL_EXPORTER_OTLP_HEADERS: `broken${secret}`,
        OTEL_EXPORTER_OTLP_TIMEOUT: `${secret}`,
        OTEL_TRACES_SAMPLER: 'sometimes',
        OTEL_TRACES_SAMPLER_ARG: '7',
        OTEL_METRICS_EXPORTER: 'zipkin',
        OTEL_RESOURCE_ATTRIBUTES: 'novalue',
        OTEL_BSP_MAX_QUEUE_SIZE: '10',
        OTEL_BSP_MAX_EXPORT_BATCH_SIZE: '20',
        OBSERVABILITY_METRICS_TOKEN: secret,
      }),
      'a',
    )
    expect(settings.traces).toBeUndefined()
    expect(settings.metrics).toBeUndefined()
    expect(settings.metricsToken).toBeUndefined()
    expect(settings.batch.maxBatchSize).toBe(10)
    expect(warnings.map((w) => w.variable).sort()).toEqual(
      [
        'OBSERVABILITY_METRICS_TOKEN',
        'OTEL_BSP_MAX_EXPORT_BATCH_SIZE',
        'OTEL_EXPORTER_OTLP_ENDPOINT',
        'OTEL_EXPORTER_OTLP_HEADERS',
        'OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',
        'OTEL_METRICS_EXPORTER',
        'OTEL_RESOURCE_ATTRIBUTES',
        'OTEL_TRACES_SAMPLER',
      ].sort(),
    )
    expect(JSON.stringify(warnings)).not.toContain(secret)
  })

  it('refuses protocols other than http/json', () => {
    const { settings, warnings } = resolveSettings(
      undefined,
      env({
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c:4318',
        OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
      }),
      'a',
    )
    expect(settings.traces).toBeUndefined()
    expect(warnings[0]?.variable).toBe('OTEL_EXPORTER_OTLP_PROTOCOL')
    const perSignal = resolveSettings(
      undefined,
      env({
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c:4318',
        OTEL_EXPORTER_OTLP_TRACES_PROTOCOL: 'grpc',
      }),
      'a',
    )
    expect(perSignal.settings.traces).toBeUndefined()
    expect(perSignal.settings.metrics).toBeDefined()
  })

  it('accepts a long enough token', () => {
    const token = 'abcdefghijklmnop'.repeat(2)
    expect(
      resolveSettings(undefined, env({ OBSERVABILITY_METRICS_TOKEN: ` ${token} ` }), 'a').settings
        .metricsToken,
    ).toBe(token)
  })
})

describe('resolveSettings: config file (strict)', () => {
  const bad: [unknown, RegExp][] = [
    ['nope', /must be an object/],
    [{ typo: true }, /unknown setting "typo"/],
    [{ record: 'yes' }, /record must be an object/],
    [{ record: { mail: true } }, /unknown setting "record.mail"/],
    [{ record: { queries: 'yes' } }, /record.queries must be true or false/],
    [{ maxSeries: 0 }, /maxSeries/],
    [{ metricsPath: 'metrics' }, /metricsPath/],
    [{ endpoint: 'https://u:p@c' }, /endpoint/], // trufflehog:ignore
    [{ enabled: 'yes' }, /enabled must be true or false/],
    [{ serviceName: 3 }, /serviceName must be a string/],
    [{ headers: 'user-agent' }, /headers must be a list of strings/],
  ]
  it.each(bad)('refuses %j', (raw, message) => {
    try {
      resolveSettings(raw, env({}), 'a')
      expect.unreachable()
    } catch (error) {
      expect(isObservabilityError(error)).toBe(true)
      expect(String((error as Error).message)).toMatch(message)
    }
  })

  it('reads every setting', () => {
    const { settings } = resolveSettings(
      {
        record: { requests: false, queries: true, jobs: false },
        headers: ['user-agent'],
        redact: ['email'],
        ignorePaths: ['/up'],
        acceptTraceparent: false,
        traceQueriesOutsideRequests: true,
        maxSeries: 50,
        metricsPath: '/ops/metrics',
      },
      env({}),
      'a',
    )
    expect(settings).toMatchObject({
      record: { requests: false, queries: true, jobs: false },
      headers: ['user-agent'],
      redact: ['email'],
      ignorePaths: ['/up'],
      acceptTraceparent: false,
      traceQueriesOutsideRequests: true,
      maxSeries: 50,
      metricsPath: '/ops/metrics',
    })
  })
})

describe('parseKeyValueList', () => {
  it('parses and refuses malformed lists as a whole', () => {
    expect(parseKeyValueList('a=1, b = x%20y ,')).toEqual({ a: '1', b: 'x y' })
    expect(parseKeyValueList('a')).toBeUndefined()
    expect(parseKeyValueList('=1')).toBeUndefined()
    expect(parseKeyValueList('a=%E0%A4%A')).toBeUndefined()
    expect(parseKeyValueList('a=x%0Ay')).toBeUndefined()
    expect(parseKeyValueList('a=1,b=2,c=3', 2)).toBeUndefined()
    expect(parseKeyValueList('a='.repeat(5_000))).toBeUndefined()
  })

  it('never throws, and never yields CR/LF (fuzzed)', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 300 }), (input) => {
        const parsed = parseKeyValueList(input)
        for (const [key, value] of Object.entries(parsed ?? {})) {
          expect(key).not.toMatch(/[\r\n]/)
          expect(value).not.toMatch(/[\r\n]/)
        }
      }),
      { numRuns: 500 },
    )
  })
})
