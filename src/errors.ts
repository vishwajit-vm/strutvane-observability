/**
 * The package's error codes and its error class.
 *
 * Every problem the package answers with (RFC 9457, RFC-0003) carries a stable, lowercase
 * `snake_case` `code` and a hint that says how to fix it. Messages are fixed strings or built
 * from our own validated values: they never echo request input, tokens or collector headers.
 *
 * @module
 */

/**
 * The stable problem codes.
 *
 * @example
 * const code: ObservabilityErrorCode = 'observability_invalid_config'
 */
export type ObservabilityErrorCode =
  | 'observability_invalid_config'
  | 'observability_method_not_allowed'

/** One catalog entry: the HTTP status, the title and how to fix it. */
export interface ObservabilityProblem {
  readonly status: number
  readonly title: string
  readonly hint: string
}

/**
 * The catalog: the HTTP status, title and fix for each code.
 *
 * @example
 * PROBLEMS.observability_method_not_allowed.status // 405
 */
export const PROBLEMS: Readonly<Record<ObservabilityErrorCode, ObservabilityProblem>> =
  Object.freeze({
    observability_invalid_config: {
      status: 500,
      title: 'Observability is misconfigured',
      hint: 'Fix the setting named in the message in config/observability.ts.',
    },
    observability_method_not_allowed: {
      status: 405,
      title: 'Method not allowed',
      hint: 'The metrics endpoint is read-only: use GET.',
    },
  })

/**
 * An error the package raises on purpose: a code, a fixed message and a hint.
 *
 * @example
 * throw new ObservabilityError('observability_invalid_config', 'maxSeries must be a positive integer')
 */
export class ObservabilityError extends Error {
  /** The stable, lowercase code. */
  readonly code: ObservabilityErrorCode
  /** How to fix it. */
  readonly hint: string
  /** The HTTP status this error answers with. */
  readonly status: number

  constructor(code: ObservabilityErrorCode, message?: string, hint?: string) {
    const known = PROBLEMS[code]
    super(message ?? known.title)
    this.name = 'ObservabilityError'
    this.code = code
    this.hint = hint ?? known.hint
    this.status = known.status
  }
}

/**
 * Is `value` an {@link ObservabilityError}?
 *
 * @example
 * if (isObservabilityError(error)) logger.warn(error.message)
 */
export function isObservabilityError(value: unknown): value is ObservabilityError {
  return value instanceof ObservabilityError
}

/** Headers on every answer of the metrics endpoint. */
export const BASE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
  'x-robots-tag': 'noindex, nofollow',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
})

/**
 * An RFC 9457 problem response for a code (fixed title and hint).
 *
 * @example
 * problem('observability_method_not_allowed', { allow: 'GET, HEAD' })
 */
export function problem(
  code: ObservabilityErrorCode,
  extra: Readonly<Record<string, string>> = {},
): Response {
  const known = PROBLEMS[code]
  return new Response(
    JSON.stringify({
      type: 'about:blank',
      title: known.title,
      status: known.status,
      code,
      hint: known.hint,
    }),
    {
      status: known.status,
      headers: { ...BASE_HEADERS, 'content-type': 'application/problem+json', ...extra },
    },
  )
}
