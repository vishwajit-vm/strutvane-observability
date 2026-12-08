/**
 * The Prometheus metrics endpoint (`GET /_strutvane/metrics` by default).
 *
 * `serve()` returns `undefined` for every caller it doesn't admit, so the request hook doesn't
 * answer and the app's own 404 does: a closed endpoint is indistinguishable from a missing path
 * (no enumeration of who runs this package). Admitted callers get the text format for `GET` and
 * `HEAD`, and `405 observability_method_not_allowed` for anything else.
 *
 * @module
 */
import type { Actor, PermissionProvider } from '@strutvane/framework/contracts'
import { bearerMatches, type MetricsGate } from './access.ts'
import { BASE_HEADERS, problem } from './errors.ts'
import type { MetricData } from './metrics.ts'
import { PROMETHEUS_CONTENT_TYPE, toPrometheus } from './prometheus.ts'

/** Options for {@link createMetricsEndpoint}. */
export interface MetricsEndpointOptions {
  /** The exact path served. */
  readonly path: string
  /** The bearer token, when configured (already validated: at least 32 characters). */
  readonly token: string | undefined
  /** The app's gate, resolved per request. */
  readonly gate: () => MetricsGate | undefined
  /** The metrics to render. */
  readonly collect: () => readonly MetricData[]
  /** Called when a gate throws (the request is then denied). */
  readonly onGateError: (error: unknown) => void
}

/** Who is asking, as the request hook knows it. */
export interface MetricsCaller {
  readonly actor: Actor | null
  readonly permissions: PermissionProvider | undefined
}

/**
 * The endpoint (see the module docs).
 *
 * @example
 * const endpoint = createMetricsEndpoint({ path: '/_strutvane/metrics', token, gate, collect, onGateError })
 * if (endpoint.matches(request)) return endpoint.serve(request, { actor, permissions })
 */
export interface MetricsEndpoint {
  /** Is this request for the endpoint's path? */
  matches(request: Request): boolean
  /** The answer for an admitted caller, or `undefined` (hidden). */
  serve(request: Request, caller: MetricsCaller): Promise<Response | undefined>
}

/**
 * Create the endpoint.
 *
 * @example
 * createMetricsEndpoint({ path: '/_strutvane/metrics', token: undefined, gate: () => permissionGate(), collect, onGateError })
 */
export function createMetricsEndpoint(options: MetricsEndpointOptions): MetricsEndpoint {
  const admitted = async (request: Request, caller: MetricsCaller): Promise<boolean> => {
    if (
      options.token !== undefined &&
      bearerMatches(request.headers.get('authorization'), options.token)
    )
      return true
    const gate = options.gate()
    if (gate === undefined) return false
    try {
      return (await gate({ actor: caller.actor, permissions: caller.permissions })) === true
    } catch (error) {
      options.onGateError(error)
      return false
    }
  }
  return {
    matches(request) {
      return new URL(request.url).pathname === options.path
    },
    async serve(request, caller) {
      if (!(await admitted(request, caller))) return undefined
      if (request.method !== 'GET' && request.method !== 'HEAD')
        return problem('observability_method_not_allowed', { allow: 'GET, HEAD' })
      const body = request.method === 'HEAD' ? null : toPrometheus(options.collect())
      return new Response(body, {
        status: 200,
        headers: { ...BASE_HEADERS, 'content-type': PROMETHEUS_CONTENT_TYPE },
      })
    },
  }
}
