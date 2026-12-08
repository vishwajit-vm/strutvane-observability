/**
 * W3C Trace Context (`traceparent`) parsing and the ids spans carry.
 *
 * **Why parse it ourselves:** the framework's kernel ignores `traceparent` and puts the request
 * id in `RequestContext.traceId` (RFC §9). Continuing an upstream trace is what makes a trace
 * cross services, so the package reads the header itself, strictly: anything that doesn't match
 * the grammar exactly is ignored and the request starts a new trace (never an error: the header
 * is client input).
 *
 * @module
 */
import { randomBytes } from 'node:crypto'

/**
 * An upstream span context from `traceparent`.
 *
 * @example
 * const parent: ParentContext = { traceId: '4bf92f3577b34da6a3ce929d0e0e4736', spanId: '00f067aa0ba902b7', sampled: true }
 */
export interface ParentContext {
  /** 32 lowercase hex characters, not all zero. */
  readonly traceId: string
  /** 16 lowercase hex characters, not all zero. */
  readonly spanId: string
  /** The upstream sampling decision (flag bit 0). */
  readonly sampled: boolean
}

/** Longest header accepted (version 00 is 55 characters; future versions may append fields). */
export const MAX_TRACEPARENT_LENGTH = 512

const TRACEPARENT = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-[^\s]*)?$/

/**
 * Parse a `traceparent` header value, or `undefined` when it is absent or invalid.
 *
 * Rules (W3C Trace Context level 1): version `ff` is invalid; version `00` has exactly four
 * fields; higher versions may carry more fields after a `-`; ids that are all zeros are invalid;
 * hex must be lowercase.
 *
 * @example
 * parseTraceparent('00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01')?.sampled // true
 */
export function parseTraceparent(value: string | null | undefined): ParentContext | undefined {
  if (value === null || value === undefined || value.length > MAX_TRACEPARENT_LENGTH)
    return undefined
  const match = TRACEPARENT.exec(value.trim())
  if (match === null) return undefined
  const [, version = '', traceId = '', spanId = '', flags = '', rest] = match
  if (version === 'ff') return undefined
  if (version === '00' && rest !== undefined) return undefined
  if (/^0+$/.test(traceId) || /^0+$/.test(spanId)) return undefined
  return { traceId, spanId, sampled: (Number.parseInt(flags, 16) & 1) === 1 }
}

/**
 * A new random trace id (16 bytes, hex), never all zeros.
 *
 * @example
 * newTraceId().length // 32
 */
export function newTraceId(): string {
  return nonZeroHex(16)
}

/**
 * A new random span id (8 bytes, hex), never all zeros.
 *
 * @example
 * newSpanId().length // 16
 */
export function newSpanId(): string {
  return nonZeroHex(8)
}

function nonZeroHex(bytes: number): string {
  for (;;) {
    const hex = randomBytes(bytes).toString('hex')
    if (!/^0+$/.test(hex)) return hex
  }
}
