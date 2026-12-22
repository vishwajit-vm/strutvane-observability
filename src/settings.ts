/**
 * Settings: `config/observability.ts` (validated strictly; app-owned code) merged with the
 * standard `OTEL_*` environment variables (validated leniently; operator input).
 *
 * **Two failure policies, on purpose (RFC §4):**
 * - An invalid **config file** (unknown key, wrong type) throws `observability_invalid_config`
 *   and fails the boot naming the setting: that file is code the developer wrote and tests.
 * - An invalid **environment variable** (a malformed URL, a non-number, a short token) never
 *   fails the boot: the affected part stays off and a warning names the variable, **never its
 *   value** (values can be API keys). Telemetry must not take an app down.
 *
 * A value in the config file wins over the environment.
 *
 * @module
 */
import { REDACTED } from '@strutvane/framework/core'
import manifest from '../package.json' with { type: 'json' }
import { MIN_TOKEN_LENGTH } from './access.ts'
import { ObservabilityError } from './errors.ts'
import type { ExportTarget } from './exporter.ts'
import type { Attributes, AttributeValue } from './metrics.ts'
import { createRedactor } from './redact.ts'
import { SAMPLER_KINDS, type SamplerKind, type SamplerSettings } from './sampler.ts'

/** The config key (`config/observability.ts`). */
export const CONFIG_KEY = 'observability'

/**
 * The package version reported as `telemetry.sdk.version` and the instrumentation scope. Read
 * from package.json, so `changeset version` is the only place it changes (a hand-written copy
 * stayed at 0.1.0 through 0.1.2).
 *
 * @example
 * PACKAGE_VERSION // '0.1.3'
 */
export const PACKAGE_VERSION: string = manifest.version

/** The instrumentation scope name. */
export const SCOPE_NAME = '@strutvane/observability'

/** Most resource attributes read from `OTEL_RESOURCE_ATTRIBUTES`. */
export const MAX_RESOURCE_ATTRIBUTES = 32

/**
 * The resolved settings.
 *
 * @example
 * const { settings } = resolveSettings(config, (key) => process.env[key], 'shop')
 */
export interface ObservabilitySettings {
  /** `enabled: false` in the config file or `OTEL_SDK_DISABLED=true`. */
  readonly disabled: boolean
  readonly serviceName: string
  /** Resource attributes (service name, SDK identity, `OTEL_RESOURCE_ATTRIBUTES`), redacted. */
  readonly resource: Attributes
  /** Where spans go, or `undefined` (no trace export). */
  readonly traces: ExportTarget | undefined
  /** Where metrics are pushed, or `undefined` (no metric push). */
  readonly metrics: ExportTarget | undefined
  readonly sampler: SamplerSettings
  readonly batch: {
    readonly maxQueueSize: number
    readonly maxBatchSize: number
    readonly scheduleDelayMs: number
  }
  readonly metricIntervalMs: number
  /** The Prometheus endpoint path. */
  readonly metricsPath: string
  /** The Prometheus endpoint bearer token, when configured and long enough. */
  readonly metricsToken: string | undefined
  readonly record: { readonly requests: boolean; readonly queries: boolean; readonly jobs: boolean }
  /** Request headers exported as span attributes (credential headers removed later). */
  readonly headers: readonly string[]
  /** Extra sensitive key fragments. */
  readonly redact: readonly string[]
  /** Request path prefixes never traced or measured. */
  readonly ignorePaths: readonly string[]
  /**
   * Continue upstream `traceparent`: `true` / `false` from the config file, or `undefined` (the
   * default): only when the app trusts proxies in front of it.
   */
  readonly acceptTraceparent: boolean | undefined
  /** Trace queries that run outside any request (workers, commands) as their own traces. */
  readonly traceQueriesOutsideRequests: boolean
  /** Most label sets per instrument. */
  readonly maxSeries: number
}

/**
 * A problem with one environment variable (the value is never included).
 *
 * @example
 * const warning: SettingsWarning = { variable: 'OTEL_EXPORTER_OTLP_TIMEOUT', problem: 'must be a positive whole number of milliseconds' }
 */
export interface SettingsWarning {
  readonly variable: string
  readonly problem: string
}

/** The result of {@link resolveSettings}. */
export interface ResolvedSettings {
  readonly settings: ObservabilitySettings
  readonly warnings: readonly SettingsWarning[]
}

/** Reads one environment variable. */
export type EnvLookup = (name: string) => string | undefined

const CONFIG_KEYS = new Set([
  'enabled',
  'serviceName',
  'endpoint',
  'traces',
  'metrics',
  'record',
  'headers',
  'redact',
  'ignorePaths',
  'acceptTraceparent',
  'traceQueriesOutsideRequests',
  'maxSeries',
  'metricsPath',
])
const RECORD_KEYS = new Set(['requests', 'queries', 'jobs'])

type Raw = Readonly<Record<string, unknown>>

function invalid(message: string): ObservabilityError {
  return new ObservabilityError(
    'observability_invalid_config',
    `config/observability.ts: ${message}`,
  )
}

function isRecord(value: unknown): value is Raw {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function bool(raw: Raw, key: string, fallback: boolean): boolean {
  const value = raw[key]
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') throw invalid(`${key} must be true or false`)
  return value
}

function text(raw: Raw, key: string): string | undefined {
  const value = raw[key]
  if (value === undefined || value === '') return undefined
  if (typeof value !== 'string') throw invalid(`${key} must be a string`)
  return value
}

function strings(raw: Raw, key: string, fallback: readonly string[]): readonly string[] {
  const value = raw[key]
  if (value === undefined) return fallback
  if (
    !Array.isArray(value) ||
    !value.every((item) => typeof item === 'string' && item.length <= 256)
  )
    throw invalid(`${key} must be a list of strings`)
  return Object.freeze([...value])
}

/** Parse the config file value; throws `observability_invalid_config` naming the setting. */
function parseConfig(raw: unknown): Raw {
  if (raw === undefined || raw === null) return {}
  if (!isRecord(raw)) throw invalid('the default export must be an object')
  for (const key of Object.keys(raw))
    if (!CONFIG_KEYS.has(key)) throw invalid(`unknown setting "${key.slice(0, 64)}"`)
  const record = raw['record']
  if (record !== undefined) {
    if (!isRecord(record)) throw invalid('record must be an object')
    for (const key of Object.keys(record)) {
      if (!RECORD_KEYS.has(key)) throw invalid(`unknown setting "record.${key.slice(0, 64)}"`)
      if (typeof record[key] !== 'boolean') throw invalid(`record.${key} must be true or false`)
    }
  }
  const maxSeries = raw['maxSeries']
  if (
    maxSeries !== undefined &&
    (typeof maxSeries !== 'number' ||
      !Number.isInteger(maxSeries) ||
      maxSeries < 1 ||
      maxSeries > 100_000)
  )
    throw invalid('maxSeries must be a whole number from 1 to 100000')
  const path = raw['metricsPath']
  if (
    path !== undefined &&
    (typeof path !== 'string' || !/^\/[A-Za-z0-9._~\-/]{0,200}$/.test(path))
  )
    throw invalid('metricsPath must be a path starting with / (letters, digits, . _ ~ - /)')
  const endpoint = raw['endpoint']
  if (
    endpoint !== undefined &&
    endpoint !== '' &&
    (typeof endpoint !== 'string' || checkUrl(endpoint) !== undefined)
  )
    throw invalid('endpoint must be an http(s) URL without credentials')
  return raw
}

/** Why a URL can't be a collector endpoint, or `undefined` when it can. */
function checkUrl(value: string): string | undefined {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return 'must be an absolute http(s) URL'
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'must be an http(s) URL'
  if (url.username !== '' || url.password !== '')
    return 'must not contain credentials (use OTEL_EXPORTER_OTLP_HEADERS)'
  return undefined
}

/** Fewest different characters a metrics token must contain. */
export const MIN_TOKEN_DISTINCT = 10

/**
 * Is this metrics token strong enough? At least {@link MIN_TOKEN_LENGTH} characters, no
 * whitespace, and at least {@link MIN_TOKEN_DISTINCT} different characters: a long but repetitive
 * value (`aaaa…`, `abcabc…`) is refused. A random value (`openssl rand -hex 32`) always passes.
 *
 * @example
 * strongToken('a'.repeat(40)) // false
 */
export function strongToken(token: string): boolean {
  return (
    token.length >= MIN_TOKEN_LENGTH &&
    !/\s/.test(token) &&
    new Set(token).size >= MIN_TOKEN_DISTINCT
  )
}

/**
 * May collector headers (credentials) be sent to this URL? Over https always; over plain http
 * only to this machine (`localhost`, `127.x.y.z`, `[::1]`), e.g. a local collector agent.
 *
 * @example
 * safeForHeaders('http://collector.internal:4318/v1/traces') // false
 */
export function safeForHeaders(url: string): boolean {
  const parsed = new URL(url)
  if (parsed.protocol === 'https:') return true
  const host = parsed.hostname.toLowerCase()
  return host === 'localhost' || host === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
}

/** Append `/v1/<signal>` to a base endpoint (the OTLP rule for the non-signal variable). */
function signalUrl(base: string, signal: 'traces' | 'metrics'): string {
  return `${base.replace(/\/+$/, '')}/v1/${signal}`
}

/**
 * Parse an OTEL `key=value,key2=value2` list (values percent-decoded). Returns `undefined` when
 * any entry is malformed (the whole list is then ignored: a half-applied list of credentials
 * would fail confusingly).
 *
 * @example
 * parseKeyValueList('api-key=abc,x-team=ops') // { 'api-key': 'abc', 'x-team': 'ops' }
 */
export function parseKeyValueList(
  value: string,
  maxEntries = 64,
): Record<string, string> | undefined {
  const out: Record<string, string> = Object.create(null) as Record<string, string>
  if (value.length > 8_192) return undefined
  const entries = value.split(',').filter((entry) => entry.trim() !== '')
  if (entries.length > maxEntries) return undefined
  for (const entry of entries) {
    const eq = entry.indexOf('=')
    if (eq <= 0) return undefined
    const key = entry.slice(0, eq).trim()
    let decoded: string
    try {
      decoded = decodeURIComponent(entry.slice(eq + 1).trim())
    } catch {
      return undefined
    }
    if (key === '' || /[\r\n\0]/.test(decoded) || /[\r\n\0]/.test(key)) return undefined
    out[key] = decoded
  }
  return out
}

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/

/**
 * Merge the config file and the environment into settings (see the module docs).
 *
 * @example
 * const { settings, warnings } = resolveSettings(app.config('observability'), (key) => app.env(key), 'shop')
 */
export function resolveSettings(raw: unknown, env: EnvLookup, appName: string): ResolvedSettings {
  const config = parseConfig(raw)
  const warnings: SettingsWarning[] = []
  const warn = (variable: string, problem: string): void => {
    warnings.push({ variable, problem })
  }
  const read = (name: string): string | undefined => {
    const value = env(name)?.trim()
    return value === undefined || value === '' ? undefined : value
  }
  const positiveInt = (name: string, max = 3_600_000): number | undefined => {
    const value = read(name)
    if (value === undefined) return undefined
    if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > max) {
      warn(name, `must be a whole number from 1 to ${max}; the default is used`)
      return undefined
    }
    return Number(value)
  }

  const disabled =
    bool(config, 'enabled', true) === false || read('OTEL_SDK_DISABLED')?.toLowerCase() === 'true'

  // Protocol: only http/json is spoken; any other value keeps export off rather than send JSON
  // to an endpoint that expects protobuf (which would fail on every export).
  const protocolOk = (name: string): boolean => {
    const value = read(name)
    if (value === undefined || value === 'http/json') return true
    warn(name, 'only http/json is supported; export stays off')
    return false
  }
  const generalProtocol = protocolOk('OTEL_EXPORTER_OTLP_PROTOCOL')

  const headersFrom = (name: string): Record<string, string> | undefined => {
    const value = read(name)
    if (value === undefined) return undefined
    const parsed = parseKeyValueList(value)
    if (parsed === undefined || !Object.keys(parsed).every((key) => HEADER_NAME.test(key))) {
      warn(
        name,
        'must be a comma-separated list of name=value pairs (values percent-encoded); ignored',
      )
      return undefined
    }
    return parsed
  }
  const generalHeaders = headersFrom('OTEL_EXPORTER_OTLP_HEADERS') ?? {}
  const base = text(config, 'endpoint') ?? read('OTEL_EXPORTER_OTLP_ENDPOINT')
  const baseOk = base === undefined || text(config, 'endpoint') !== undefined || checkBase(base)
  function checkBase(value: string): boolean {
    const problem = checkUrl(value)
    if (problem !== undefined) warn('OTEL_EXPORTER_OTLP_ENDPOINT', `${problem}; export stays off`)
    return problem === undefined
  }

  const target = (
    signal: 'traces' | 'metrics',
    fallbackTimeout: number | undefined,
  ): ExportTarget | undefined => {
    const upper = signal.toUpperCase()
    const exporter = read(`OTEL_${upper}_EXPORTER`)?.toLowerCase()
    if (exporter !== undefined && exporter !== 'otlp') {
      if (exporter !== 'none' && !(signal === 'metrics' && exporter === 'prometheus'))
        warn(
          `OTEL_${upper}_EXPORTER`,
          'only otlp or none are supported; this signal is not exported',
        )
      return undefined
    }
    if (config[signal] === false) return undefined
    if (!generalProtocol || !protocolOk(`OTEL_EXPORTER_OTLP_${upper}_PROTOCOL`)) return undefined
    const specific = read(`OTEL_EXPORTER_OTLP_${upper}_ENDPOINT`)
    let url: string | undefined
    if (specific !== undefined) {
      const problem = checkUrl(specific)
      if (problem !== undefined) {
        warn(`OTEL_EXPORTER_OTLP_${upper}_ENDPOINT`, `${problem}; this signal is not exported`)
        return undefined
      }
      url = specific
    } else if (base !== undefined && baseOk) {
      url = signalUrl(base, signal)
    }
    if (url === undefined) return undefined
    const timeoutMs =
      positiveInt(`OTEL_EXPORTER_OTLP_${upper}_TIMEOUT`, 120_000) ??
      positiveInt('OTEL_EXPORTER_OTLP_TIMEOUT', 120_000) ??
      fallbackTimeout ??
      10_000
    let headers: Record<string, string> = {
      ...generalHeaders,
      ...headersFrom(`OTEL_EXPORTER_OTLP_${upper}_HEADERS`),
    }
    // Collector headers usually carry credentials: never over plain http beyond this machine.
    if (Object.keys(headers).length > 0 && !safeForHeaders(url)) {
      warn(
        `OTEL_EXPORTER_OTLP_${upper}_HEADERS`,
        'are not sent to a non-loopback collector over plain http; use an https endpoint',
      )
      headers = {}
    }
    return { url, headers, timeoutMs }
  }

  const traces = target('traces', positiveInt('OTEL_BSP_EXPORT_TIMEOUT', 120_000))
  const metrics = target('metrics', positiveInt('OTEL_METRIC_EXPORT_TIMEOUT', 120_000))

  const serviceName = (text(config, 'serviceName') ?? read('OTEL_SERVICE_NAME') ?? appName).slice(
    0,
    256,
  )
  const redact = strings(config, 'redact', [])
  const redactor = createRedactor({ extraKeys: redact, maxString: 256 })
  const resource: Record<string, AttributeValue> = {}
  const resourceList = read('OTEL_RESOURCE_ATTRIBUTES')
  if (resourceList !== undefined) {
    const parsed = parseKeyValueList(resourceList, MAX_RESOURCE_ATTRIBUTES)
    if (parsed === undefined)
      warn(
        'OTEL_RESOURCE_ATTRIBUTES',
        `must be at most ${MAX_RESOURCE_ATTRIBUTES} comma-separated key=value pairs; ignored`,
      )
    else
      for (const [key, value] of Object.entries(parsed))
        resource[redactor.text(key, 128)] = redactor.sensitive(key)
          ? REDACTED
          : redactor.text(value, 256)
  }
  Object.assign(resource, {
    'service.name': serviceName,
    'telemetry.sdk.name': SCOPE_NAME,
    'telemetry.sdk.language': 'nodejs',
    'telemetry.sdk.version': PACKAGE_VERSION,
  })

  const samplerName = read('OTEL_TRACES_SAMPLER')?.toLowerCase()
  let kind: SamplerKind = 'parentbased_always_on'
  if (samplerName !== undefined) {
    if ((SAMPLER_KINDS as readonly string[]).includes(samplerName))
      kind = samplerName as SamplerKind
    else
      warn(
        'OTEL_TRACES_SAMPLER',
        `must be one of ${SAMPLER_KINDS.join(', ')}; parentbased_always_on is used`,
      )
  }
  let ratio = 1
  const ratioText = read('OTEL_TRACES_SAMPLER_ARG')
  if (ratioText !== undefined && kind.endsWith('traceidratio')) {
    const parsed = Number(ratioText)
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) ratio = parsed
    else warn('OTEL_TRACES_SAMPLER_ARG', 'must be a number from 0 to 1; 1 is used')
  }

  const maxQueueSize = positiveInt('OTEL_BSP_MAX_QUEUE_SIZE', 100_000) ?? 2_048
  let maxBatchSize = positiveInt('OTEL_BSP_MAX_EXPORT_BATCH_SIZE', 100_000) ?? 512
  if (maxBatchSize > maxQueueSize) {
    warn(
      'OTEL_BSP_MAX_EXPORT_BATCH_SIZE',
      'must not exceed OTEL_BSP_MAX_QUEUE_SIZE; the queue size is used',
    )
    maxBatchSize = maxQueueSize
  }

  let metricsToken = read('OBSERVABILITY_METRICS_TOKEN')
  if (metricsToken !== undefined && !strongToken(metricsToken)) {
    warn(
      'OBSERVABILITY_METRICS_TOKEN',
      `must be at least ${MIN_TOKEN_LENGTH} characters, without spaces, with at least ${MIN_TOKEN_DISTINCT} different characters (e.g. openssl rand -hex 32); the metrics endpoint stays closed to tokens`,
    )
    metricsToken = undefined
  }

  const record = isRecord(config['record']) ? config['record'] : {}
  return {
    warnings,
    settings: {
      disabled,
      serviceName,
      resource,
      traces,
      metrics,
      sampler: { kind, ratio },
      batch: {
        maxQueueSize,
        maxBatchSize,
        scheduleDelayMs: positiveInt('OTEL_BSP_SCHEDULE_DELAY') ?? 5_000,
      },
      metricIntervalMs: positiveInt('OTEL_METRIC_EXPORT_INTERVAL') ?? 60_000,
      metricsPath: text(config, 'metricsPath') ?? '/_strutvane/metrics',
      metricsToken,
      record: {
        requests: bool(record, 'requests', true),
        queries: bool(record, 'queries', true),
        jobs: bool(record, 'jobs', true),
      },
      headers: strings(config, 'headers', []),
      redact,
      ignorePaths: strings(config, 'ignorePaths', []),
      acceptTraceparent:
        config['acceptTraceparent'] === undefined
          ? undefined
          : bool(config, 'acceptTraceparent', false),
      traceQueriesOutsideRequests: bool(config, 'traceQueriesOutsideRequests', false),
      maxSeries: typeof config['maxSeries'] === 'number' ? config['maxSeries'] : 1_000,
    },
  }
}
