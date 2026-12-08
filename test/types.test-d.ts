/**
 * Type-level tests: misuse of the public API fails to compile.
 */
import { describe, expectTypeOf, it } from 'vitest'
import type { MetricsGate, PermissionGateOptions } from '../src/access.ts'
import { ObservabilityError, type ObservabilityErrorCode } from '../src/errors.ts'
import type { Attributes, MetricData } from '../src/metrics.ts'
import type { SamplerKind, SamplerSettings } from '../src/sampler.ts'
import type { ObservabilitySettings } from '../src/settings.ts'

describe('public types', () => {
  it('codes and sampler kinds are closed unions', () => {
    expectTypeOf<ObservabilityErrorCode>().toEqualTypeOf<
      'observability_invalid_config' | 'observability_method_not_allowed'
    >()
    // @ts-expect-error: not an error code
    const bad = new ObservabilityError('observability_whatever')
    expectTypeOf(bad.code).toEqualTypeOf<ObservabilityErrorCode>()
    // @ts-expect-error: not a sampler
    const sampler: SamplerSettings = { kind: 'sometimes', ratio: 1 }
    expectTypeOf(sampler.kind).toEqualTypeOf<SamplerKind>()
  })

  it('gates return booleans; permissions must be resource.action', () => {
    const ok: MetricsGate = async ({ actor }) => actor !== null
    expectTypeOf(ok).toMatchTypeOf<MetricsGate>()
    // @ts-expect-error: a gate that returns a string is not a gate
    const notGate: MetricsGate = () => 'yes'
    expectTypeOf(notGate).not.toBeAny()
    // @ts-expect-error: a permission without a dot
    const options: PermissionGateOptions = { permission: 'observability' }
    expectTypeOf(options).not.toBeAny()
  })

  it('attributes take only scalar values, and settings are read-only', () => {
    // @ts-expect-error: objects are not attribute values
    const attributes: Attributes = { nested: { a: 1 } }
    expectTypeOf(attributes).not.toBeAny()
    const settings = {} as ObservabilitySettings
    // @ts-expect-error: readonly
    settings.metricsToken = 'x'
    expectTypeOf<MetricData['kind']>().toEqualTypeOf<'counter' | 'histogram'>()
  })
})
