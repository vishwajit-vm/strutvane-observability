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
import { createHmac, randomBytes } from 'node:crypto'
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
 * With an upstream parent (only when `traceparent` is accepted), the parent-based samplers
 * follow its sampled flag, but the local ratio stays a **ceiling**: under
 * `parentbased_traceidratio` a sampled parent is kept only if the local ratio also keeps it, so
 * an upstream flag can never raise sampling above the configured ratio. And because an upstream
 * trace id is chosen by whoever sent it, ratio decisions on upstream ids use a keyed hash
 * (per-process random key) instead of the id's own bits, so the sender can't pick the outcome.
 * Trace ids this package generated are random, so their own bits are used (consistent across
 * services with the same ratio).
 *
 * @example
 * shouldSample({ kind: 'always_on', ratio: 1 }, traceId, undefined) // true
 */
export function shouldSample(
  settings: SamplerSettings,
  traceId: string,
  parent: ParentContext | undefined,
): boolean {
  const ratioKeeps = (): boolean =>
    parent === undefined
      ? ratioSample(settings.ratio, traceId)
      : keyedRatioSample(settings.ratio, traceId)
  if (parent !== undefined && settings.kind.startsWith('parentbased_')) {
    if (!parent.sampled) return false
    return settings.kind === 'parentbased_traceidratio' ? ratioKeeps() : true
  }
  switch (settings.kind) {
    case 'always_off':
    case 'parentbased_always_off':
      return false
    case 'traceidratio':
    case 'parentbased_traceidratio':
      return ratioKeeps()
    default:
      return true
  }
}

/** Deterministic ratio: the trace id's low 56 bits, as a fraction of 2^56, below the ratio. */
function ratioSample(ratio: number, traceId: string): boolean {
  if (ratio >= 1) return true
  if (ratio <= 0) return false
  return lowBits(traceId) < ratio
}

const KEY = randomBytes(32)

/** Ratio on a keyed hash of the id: the sender of an upstream id can't choose the result. */
function keyedRatioSample(ratio: number, traceId: string): boolean {
  if (ratio >= 1) return true
  if (ratio <= 0) return false
  return lowBits(createHmac('sha256', KEY).update(traceId).digest('hex')) < ratio
}

function lowBits(hex: string): number {
  return Number.parseInt(hex.slice(-14), 16) / 2 ** 56
}
