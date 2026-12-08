/**
 * Who may read the metrics endpoint. Deny by default:
 *
 * 1. A configured bearer token (`OBSERVABILITY_METRICS_TOKEN`, at least 32 characters) admits a
 *    request whose `Authorization: Bearer …` matches it, compared in constant time. Only the
 *    header counts, never a query parameter: URLs end up in access logs.
 * 2. Otherwise, if the app bound a gate ({@link MetricsGate}), the gate decides.
 *    {@link permissionGate} is the usual one: a signed-in **platform** actor (no tenant: metrics
 *    cross tenants) holding the exact `observability.view` grant (wildcards refused).
 * 3. Neither: closed. A gate that throws or returns anything but `true` denies (fail closed).
 *
 * @module
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { Actor, PermissionProvider } from '@strutvane/framework/contracts'

/** The permission {@link permissionGate} asks for by default. */
export const METRICS_VIEW_PERMISSION: `${string}.${string}` = 'observability.view'

/** Shortest token accepted (shorter ones keep the token path closed, with a boot warning). */
export const MIN_TOKEN_LENGTH = 32

/** Longest `Authorization` header read. */
const MAX_AUTHORIZATION = 1_024

/**
 * What a gate is told about the caller.
 *
 * @example
 * const context: MetricsAccessContext = { actor, permissions }
 */
export interface MetricsAccessContext {
  /** The actor `@strutvane/auth` (or the app) resolved; `null` when anonymous. */
  readonly actor: Actor | null
  /** The app's permission provider, when one is bound. */
  readonly permissions: PermissionProvider | undefined
}

/**
 * Decides whether a caller may read the metrics. Only `true` admits.
 *
 * @example
 * const gate: MetricsGate = ({ actor }) => actor?.id === 'ops-1'
 */
export type MetricsGate = (context: MetricsAccessContext) => boolean | Promise<boolean>

/**
 * Does the `Authorization` header carry this bearer token? Constant time in the token's content
 * (both sides are hashed to the same length first).
 *
 * @example
 * bearerMatches('Bearer s3cr3t…', 's3cr3t…') // true
 */
export function bearerMatches(header: string | null, token: string): boolean {
  if (header === null || header.length > MAX_AUTHORIZATION || token.length < MIN_TOKEN_LENGTH)
    return false
  const match = /^Bearer[ ]+([^\s]+)[ ]*$/i.exec(header)
  if (match === null) return false
  const given = createHash('sha256')
    .update(match[1] ?? '')
    .digest()
  const expected = createHash('sha256').update(token).digest()
  return timingSafeEqual(given, expected)
}

/** Options for {@link permissionGate}. */
export interface PermissionGateOptions {
  /** The permission to require (default {@link METRICS_VIEW_PERMISSION}). */
  readonly permission?: `${string}.${string}`
}

/**
 * The usual gate: a signed-in platform actor (no tenant) whom the app's `PermissionProvider`
 * grants the permission **exactly**. Without a permission provider nobody is admitted.
 *
 * **Why exact:** an administrator role often holds `*`. Operational data should be granted on
 * purpose, so the gate also asks for two permissions nobody can have been granted by name (a
 * random action on the resource, and the action on a random resource); if either is allowed,
 * the grant is a wildcard and the gate refuses.
 *
 * @example
 * app.container.value(ObservabilityMetricsGateToken, permissionGate())
 */
export function permissionGate(options: PermissionGateOptions = {}): MetricsGate {
  const permission = options.permission ?? METRICS_VIEW_PERMISSION
  const dot = permission.indexOf('.')
  const resource = permission.slice(0, dot)
  const action = permission.slice(dot + 1)
  return async ({ actor, permissions }) => {
    if (actor === null || permissions === undefined) return false
    if (actor.tenantId !== undefined) return false
    if ((await permissions.can(actor, permission)).allowed !== true) return false
    const probe = `zprobe${randomBytes(8).toString('hex')}`
    const [anyAction, anyResource] = await Promise.all([
      permissions.can(actor, `${resource}.${probe}`),
      permissions.can(actor, `${probe}.${action}`),
    ])
    return anyAction.allowed !== true && anyResource.allowed !== true
  }
}
