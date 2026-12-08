/**
 * Head sampling, as `OTEL_TRACES_SAMPLER` names it.
 *
 * The decision is made once per trace root (the request, or a job/query outside a request) and
 * every child follows it. `traceidratio` is deterministic on the trace id (the low 8 bytes
 * compared with the ratio), so two services with the same ratio keep the same traces.
 *
 * Metrics are never sampled: they count every request.
 *
 * @module
 */
import type { ParentContext } from './traceparent.ts'

/**
 * The sampler names `OTEL_TRACES_SAMPLER` accepts.
 *
 * @example
 * const kind: SamplerKind = 'parentbased_traceidratio'
 */
export type SamplerKind =
  | 'always_on'
  | 'always_off'
  | 'traceidratio'
  | 'parentbased_always_on'
  | 'parentbased_always_off'
  | 'parentbased_traceidratio'

/** Every sampler name, for validation. */
export const SAMPLER_KINDS: readonly SamplerKind[] = Object.freeze([
  'always_on',
  'always_off',
  'traceidratio',
  'parentbased_always_on',
  'parentbased_always_off',
  'parentbased_traceidratio',
])

/**
 * A sampler setting.
 *
 * @example
 * const sampler: SamplerSettings = { kind: 'traceidratio', ratio: 0.1 }
 */
export interface SamplerSettings {
  readonly kind: SamplerKind
  /** 0 to 1; used by the `*traceidratio` kinds. */
  readonly ratio: number
}

/**
 * Should the trace with this id be recorded?
 *
 * @example
 * shouldSample({ kind: 'always_on', ratio: 1 }, traceId, undefined) // true
 */
export function shouldSample(
  settings: SamplerSettings,
  traceId: string,
  parent: ParentContext | undefined,
): boolean {
  if (parent !== undefined && settings.kind.startsWith('parentbased_')) return parent.sampled
  switch (settings.kind) {
    case 'always_off':
    case 'parentbased_always_off':
      return false
    case 'traceidratio':
    case 'parentbased_traceidratio':
      return ratioSample(settings.ratio, traceId)
    default:
      return true
  }
}

/** Deterministic ratio: the trace id's low 56 bits, as a fraction of 2^56, below the ratio. */
function ratioSample(ratio: number, traceId: string): boolean {
  if (ratio >= 1) return true
  if (ratio <= 0) return false
  const low = Number.parseInt(traceId.slice(-14), 16)
  return low / 2 ** 56 < ratio
}
