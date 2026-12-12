/**
 * The settings object the installer's `config/observability.ts` really produces, so tests check
 * what an app gets, not a hand-written copy of it.
 *
 * The stub is plain JavaScript apart from its one import, so it is evaluated as a function body
 * with `defineConfig` passed in (the framework's `defineConfig` only wraps the factory).
 */
import { CONFIG_SOURCE } from '../../src/install/stubs.ts'

/** `config/observability.ts` as the installer writes it, evaluated. */
export function generatedSettings(): Record<string, unknown> {
  const body = CONFIG_SOURCE.replace(/^import .*$/m, '').replace(
    'export default defineConfig(',
    'return (',
  )
  const evaluate = new Function('defineConfig', body) as (
    define: (factory: unknown) => unknown,
  ) => unknown
  const factory = evaluate((factory) => factory)
  if (typeof factory !== 'function') throw new Error('the config stub did not export a factory')
  const settings: unknown = factory()
  if (typeof settings !== 'object' || settings === null)
    throw new Error('the config stub did not return an object')
  return settings as Record<string, unknown>
}
