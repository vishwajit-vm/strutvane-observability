/**
 * `@strutvane/observability/provider`: wires OpenTelemetry export and the metrics endpoint into
 * an app. The installer lists {@link ObservabilityServiceProvider} in `bootstrap/providers.ts`.
 *
 * **Off until configured.** At boot the provider reads `config/observability.ts` and the `OTEL_*`
 * environment. When nothing is configured (no collector endpoint, no metrics token, no gate
 * bound) it registers nothing and the runtime module is never imported. When something is, it
 * lazily imports `./runtime.ts` and starts it (see that module for the wiring).
 *
 * **The metrics endpoint is closed** until the app sets `OBSERVABILITY_METRICS_TOKEN` (32+
 * characters) or binds a gate in a provider's `register()`:
 *
 * ```ts
 * import { ObservabilityMetricsGateToken, permissionGate } from '@strutvane/observability/provider'
 * app.container.value(ObservabilityMetricsGateToken, permissionGate())
 * ```
 *
 * Failure scenarios:
 * - **Invalid `config/observability.ts`:** the boot fails naming the setting (it is code).
 * - **Invalid `OTEL_*` value or short token:** that part stays off; boot logs one warning per
 *   variable naming it (never its value).
 * - **Collector down or slow:** spans are dropped and counted, metrics totals are sent on the
 *   next push; one warning a minute at most. Requests are never slowed down.
 * - **A listener or the gate throws:** swallowed (a failing gate denies); the request continues.
 *
 * @module
 */
import { type Application, DatabaseConnectionToken, ServiceProvider } from '@strutvane/framework'
import {
  HooksToken,
  LoggerToken,
  PermissionProviderToken,
  type Token,
  token,
} from '@strutvane/framework/core'
import { QueueManagerToken } from '@strutvane/framework/queue'
import type { MetricsGate } from './access.ts'
import type { Telemetry } from './runtime.ts'
import { CONFIG_KEY, type ObservabilitySettings, resolveSettings } from './settings.ts'

export {
  METRICS_VIEW_PERMISSION,
  type MetricsAccessContext,
  type MetricsGate,
  type PermissionGateOptions,
  permissionGate,
} from './access.ts'
export type { Telemetry } from './runtime.ts'

/**
 * The gate that decides who may read the metrics endpoint. Bind it in a provider's `register()`.
 *
 * @example
 * app.container.value(ObservabilityMetricsGateToken, permissionGate())
 */
export const ObservabilityMetricsGateToken: Token<MetricsGate> = token<MetricsGate>(
  'strutvane.observability.metrics-gate',
)

/**
 * The running telemetry (bound at boot when something is configured). Tests and scripts call
 * `flush()` on it to export now.
 *
 * @example
 * await app.make(TelemetryToken).flush()
 */
export const TelemetryToken: Token<Telemetry> = token<Telemetry>(
  'strutvane.observability.telemetry',
)

/**
 * The service provider (see the module docs).
 *
 * @example
 * // bootstrap/providers.ts
 * const providers: readonly AnyProvider[] = [AppServiceProvider, ObservabilityServiceProvider]
 */
export class ObservabilityServiceProvider extends ServiceProvider {
  #raw: unknown
  #telemetry: Telemetry | undefined
  #settings: ObservabilitySettings | undefined

  /** The running telemetry, when something is configured. */
  get telemetry(): Telemetry | undefined {
    return this.#telemetry
  }

  /** The settings resolved at boot. */
  get settings(): ObservabilitySettings | undefined {
    return this.#settings
  }

  override register(app: Application): void {
    const repository = app.configRepository
    this.#raw = repository.has(CONFIG_KEY) ? repository.get(CONFIG_KEY) : undefined
    // Validate the config file now, so a typo fails the boot early and names the setting.
    resolveSettings(this.#raw, () => undefined, 'app')
  }

  override async boot(app: Application): Promise<void> {
    const container = app.container
    const repository = app.configRepository
    const appName = repository.has('app.name') ? String(repository.get('app.name')) : 'app'
    const { settings, warnings } = resolveSettings(this.#raw, (name) => app.env(name), appName)
    this.#settings = settings
    const logger = container.make(LoggerToken).child({ module: 'observability' })
    for (const warning of warnings)
      logger.warn(`observability: ${warning.variable} ${warning.problem}`, {
        variable: warning.variable,
      })
    if (settings.disabled) return
    const gateBound = container.has(ObservabilityMetricsGateToken)
    const serveEndpoint = settings.metricsToken !== undefined || gateBound
    if (settings.traces === undefined && settings.metrics === undefined && !serveEndpoint) return

    const { startTelemetry } = await import('./runtime.ts')
    const telemetry = startTelemetry({
      settings,
      hooks: container.make(HooksToken),
      logger,
      connection: container.has(DatabaseConnectionToken)
        ? optional(() => container.make(DatabaseConnectionToken))
        : undefined,
      queue: container.has(QueueManagerToken)
        ? optional(() => container.make(QueueManagerToken))
        : undefined,
      gate: () =>
        container.has(ObservabilityMetricsGateToken)
          ? container.make(ObservabilityMetricsGateToken)
          : undefined,
      permissions: () =>
        container.has(PermissionProviderToken)
          ? container.make(PermissionProviderToken)
          : undefined,
      serveEndpoint,
      trustedProxies: trustsProxies(
        repository.has('app.trustProxy') ? repository.get('app.trustProxy') : undefined,
        app.env('TRUST_PROXY'),
      ),
    })
    this.#telemetry = telemetry
    container.value(TelemetryToken, telemetry)
  }

  override async shutdown(): Promise<void> {
    await this.#telemetry?.shutdown()
    this.#telemetry = undefined
  }
}

export default ObservabilityServiceProvider

/**
 * Does the app trust proxies in front of it (`config('app.trustProxy')` or `TRUST_PROXY` a
 * positive whole number)? Anything unclear counts as "no": upstream trace context is then
 * ignored (fail closed).
 *
 * @example
 * trustsProxies(1, undefined) // true
 * trustsProxies(undefined, 'abc') // false
 */
export function trustsProxies(configured: unknown, env: string | undefined): boolean {
  const positive = (value: unknown): boolean => {
    const n =
      typeof value === 'number'
        ? value
        : typeof value === 'string'
          ? Number(value.trim())
          : Number.NaN
    return Number.isInteger(n) && n > 0
  }
  return positive(configured) || (configured === undefined && positive(env))
}

/** A binding whose factory throws (no database configured) counts as missing. */
function optional<T>(make: () => T): T | undefined {
  try {
    return make()
  } catch {
    return undefined
  }
}
