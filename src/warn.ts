/**
 * Rate-limited warnings through the framework logger (never `console.*`).
 *
 * **Why rate-limited:** a collector that is down fails every export; one warning per export
 * would flood the app's own logs exactly when the operator is looking at them. Each key warns at
 * most once per window, and the next warning says how many were suppressed.
 *
 * @module
 */
import type { LogFields, Logger } from '@strutvane/framework/contracts'

/** Default window between two warnings with the same key, in ms. */
export const WARN_WINDOW_MS = 60_000

/**
 * A warn function keyed by situation.
 *
 * @example
 * const warn = rateLimitedWarn(logger, () => Date.now())
 * warn('export_failed', 'observability: export failed', { signal: 'traces' })
 */
export type Warn = (key: string, message: string, fields?: LogFields) => void

/**
 * Create a rate-limited warn function.
 *
 * @example
 * const warn = rateLimitedWarn(logger, () => Date.now(), 60_000)
 */
export function rateLimitedWarn(
  logger: Logger,
  now: () => number,
  windowMs: number = WARN_WINDOW_MS,
): Warn {
  const last = new Map<string, { at: number; suppressed: number }>()
  return (key, message, fields) => {
    const at = now()
    const seen = last.get(key)
    if (seen !== undefined && at - seen.at < windowMs) {
      seen.suppressed += 1
      return
    }
    const suppressed = seen?.suppressed ?? 0
    last.set(key, { at, suppressed: 0 })
    try {
      logger.warn(message, suppressed > 0 ? { ...fields, suppressed } : fields)
    } catch {
      // A broken logger must not break telemetry, and telemetry must not break the app.
    }
  }
}
