/**
 * What each span and measurement carries, named after the OpenTelemetry semantic conventions
 * (HTTP and database conventions are stable; messaging is in development, so job spans also
 * carry `strutvane.*` attributes).
 *
 * Every attribute comes from a fixed list and every free-text value passes the redactor, so
 * nothing the package doesn't name on purpose can leave the process (RFC §5):
 *
 * - **HTTP:** method (normalised: unknown methods become `_OTHER`, so a client can't invent label
 *   values), route **template** (never the concrete path or the query string), status code,
 *   scheme, request id, allow-listed request headers. No actor, IP, tenant or body.
 * - **SQL:** the parameterised text with every hand-written string literal replaced by `?`,
 *   redacted and cut; the operation keyword from an allow-list; the number of bindings. **Never
 *   the bindings.**
 * - **Jobs:** queue, job name, job id, attempt, error code (the framework's events never carry job
 *   data), each redacted and cut.
 *
 * @module
 */
import type { QueryEvent } from '@strutvane/framework/database'
import type { QueueEvent } from '@strutvane/framework/queue'
import type { Attributes, AttributeValue } from './metrics.ts'
import type { Redactor } from './redact.ts'

/** Longest SQL text exported, in characters. */
export const MAX_SQL = 2_000
/** Longest other string attribute, in characters. */
export const MAX_ATTRIBUTE = 1_024
/** Longest queue or job name used as a label. */
export const MAX_NAME = 128

/** HTTP methods the semantic conventions name; any other becomes `_OTHER`. */
const KNOWN_METHODS: ReadonlySet<string> = new Set([
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'DELETE',
  'CONNECT',
  'OPTIONS',
  'TRACE',
  'PATCH',
])

/** Request headers that are never exported, even when the app lists them. */
export const REFUSED_HEADERS: readonly string[] = Object.freeze([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-csrf-token',
  'x-xsrf-token',
  'x-api-key',
  'x-auth-token',
  'x-amz-security-token',
  'cf-access-jwt-assertion',
  'x-goog-iap-jwt-assertion',
  // Client addresses are personal data.
  'x-forwarded-for',
  'x-real-ip',
  'cf-connecting-ip',
  'forwarded',
  'true-client-ip',
])

/** SQL operation keywords used as the `db.operation.name` label; any other is `OTHER`. */
const SQL_OPERATIONS: ReadonlySet<string> = new Set([
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'WITH',
  'BEGIN',
  'START',
  'COMMIT',
  'ROLLBACK',
  'SAVEPOINT',
  'RELEASE',
  'CREATE',
  'ALTER',
  'DROP',
  'TRUNCATE',
  'PRAGMA',
  'SET',
  'SHOW',
  'EXPLAIN',
  'CALL',
  'REPLACE',
  'MERGE',
  'LOCK',
  'VACUUM',
  'ANALYZE',
])

/** `db.system.name` per framework dialect. */
const DB_SYSTEM: Readonly<Record<string, string>> = Object.freeze({
  postgres: 'postgresql',
  sqlite: 'sqlite',
  mysql: 'mysql',
  mariadb: 'mariadb',
})

/**
 * The method label: one of the semantic-convention methods, or `_OTHER`.
 *
 * @example
 * normaliseMethod('get') // 'GET'
 * normaliseMethod('PURGE') // '_OTHER'
 */
export function normaliseMethod(method: string): string {
  const upper = method.toUpperCase()
  return KNOWN_METHODS.has(upper) ? upper : '_OTHER'
}

/**
 * The header allow-list in effect: the app's names, lowercased, minus the refused ones and any
 * name the key matcher calls sensitive (`x-session-token`, `x-secret`, …).
 *
 * @example
 * headerAllowList(['User-Agent', 'Authorization'], redactor.sensitive) // ['user-agent']
 */
export function headerAllowList(
  names: readonly string[],
  sensitive: (name: string) => boolean = () => false,
): readonly string[] {
  return [...new Set(names.map((name) => name.trim().toLowerCase()))].filter(
    (name) => name !== '' && !REFUSED_HEADERS.includes(name) && !sensitive(name),
  )
}

/** What the server span and the request metrics are built from. */
export interface HttpFacts {
  readonly request: Request
  readonly status: number
  readonly route: string | undefined
  readonly requestId: string
}

/**
 * The span name for a request: `GET /posts/:id`, or just the method when no route matched (so
 * random paths never become span names).
 *
 * @example
 * httpSpanName('GET', '/posts/:id') // 'GET /posts/:id'
 */
export function httpSpanName(method: string, route: string | undefined): string {
  return route === undefined ? method : `${method} ${route}`
}

/**
 * The request metric labels (low cardinality: method, route template, status).
 *
 * @example
 * httpMetricAttributes({ request, status: 200, route: '/posts/:id', requestId }, redactor)
 */
export function httpMetricAttributes(facts: HttpFacts, redactor: Redactor): Attributes {
  return {
    'http.request.method': normaliseMethod(facts.request.method),
    ...(facts.route === undefined
      ? {}
      : { 'http.route': redactor.text(facts.route, MAX_ATTRIBUTE) }),
    'http.response.status_code': facts.status,
  }
}

/**
 * The server span attributes.
 *
 * @example
 * httpSpanAttributes(facts, redactor, ['user-agent'])
 */
export function httpSpanAttributes(
  facts: HttpFacts,
  redactor: Redactor,
  headers: readonly string[],
): Attributes {
  const attributes: Record<string, AttributeValue> = {
    ...httpMetricAttributes(facts, redactor),
    'url.scheme': schemeOf(facts.request.url),
    'strutvane.request_id': redactor.text(facts.requestId, 128),
  }
  if (facts.status >= 500) attributes['error.type'] = String(facts.status)
  for (const name of headers) {
    const value = facts.request.headers.get(name)
    if (value !== null)
      attributes[`http.request.header.${name}`] = redactor.text(value, MAX_ATTRIBUTE)
  }
  return attributes
}

function schemeOf(url: string): string {
  try {
    return new URL(url).protocol.replace(/:$/, '')
  } catch {
    return 'http'
  }
}

/** PostgreSQL dollar-quoted strings: `$$…$$` and `$tag$…$tag$` (never `$1` placeholders). */
const DOLLAR_QUOTED = /\$([A-Za-z_][A-Za-z0-9_]*)?\$[\s\S]*?(?:\$\1\$|$)/g
/** A single-quoted string where backslash escapes a character (MySQL/MariaDB, `E'…'`). */
const SINGLE_BACKSLASH = /'(?:[^'\\]|\\[\s\S]|'')*(?:'|$)/g
const DOUBLE_BACKSLASH = /"(?:[^"\\]|\\[\s\S]|"")*(?:"|$)/g
const E_STRING = /(?<![A-Za-z0-9_])[Ee]'(?:[^'\\]|\\[\s\S]|'')*(?:'|$)/g
const SINGLE_STANDARD = /(?<![A-Za-z0-9_])[Nn]?'(?:[^']|'')*(?:'|$)/g
/** Numbers not part of an identifier or a `$1` / `?1` placeholder. */
const NUMBER =
  /(?<![A-Za-z0-9_$.?])(?:0[xX][0-9A-Fa-f]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?)(?![A-Za-z0-9_])/g

/**
 * Replace every literal value written into SQL by hand with `?`. Literals are data
 * (`PASSWORD '…'`, `WHERE id = 42`), and no key name marks them. Handled forms:
 *
 * - PostgreSQL dollar-quoted strings (`$$…$$`, `$tag$…$tag$`);
 * - single-quoted strings with `''` escapes and `E'…'` / `N'…'` prefixes, with backslash escapes
 *   where the dialect has them (`E'…'` strings; every string on MySQL/MariaDB);
 * - MySQL/MariaDB double-quoted strings (elsewhere `"…"` is a quoted identifier and is kept);
 * - numbers (integers, decimals, exponents, `0x…` hex), but not `$1` placeholders or digits that
 *   are part of an identifier.
 *
 * An unterminated string hides the rest of the text.
 *
 * @example
 * stripLiterals("SELECT * FROM t WHERE a = 'x''y' AND b > 10") // 'SELECT * FROM t WHERE a = ? AND b > ?'
 */
export function stripLiterals(sqlText: string, dialect = 'postgres'): string {
  let out = sqlText.replace(DOLLAR_QUOTED, '?')
  if (dialect === 'mysql' || dialect === 'mariadb')
    out = out.replace(SINGLE_BACKSLASH, '?').replace(DOUBLE_BACKSLASH, '?')
  else out = out.replace(E_STRING, '?').replace(SINGLE_STANDARD, '?')
  return out.replace(NUMBER, '?')
}

/**
 * The operation label for a statement: its first keyword when it is a known one, else `OTHER`.
 *
 * @example
 * sqlOperation('  select * from posts') // 'SELECT'
 */
export function sqlOperation(sqlText: string): string {
  const keyword = /^\s*\(?\s*([A-Za-z]+)/.exec(sqlText)?.[1]?.toUpperCase()
  return keyword !== undefined && SQL_OPERATIONS.has(keyword) ? keyword : 'OTHER'
}

/**
 * The query metric labels.
 *
 * @example
 * dbMetricAttributes(event, 'sqlite') // { 'db.system.name': 'sqlite', 'db.operation.name': 'SELECT' }
 */
export function dbMetricAttributes(event: QueryEvent, dialect: string): Attributes {
  return {
    'db.system.name': DB_SYSTEM[dialect] ?? 'other_sql',
    'db.operation.name': sqlOperation(event.sql),
  }
}

/**
 * The query span attributes (SQL text without literals, redacted, cut; never the bindings).
 *
 * @example
 * dbSpanAttributes(event, 'postgres', redactor)
 */
export function dbSpanAttributes(
  event: QueryEvent,
  dialect: string,
  redactor: Redactor,
): Attributes {
  return {
    ...dbMetricAttributes(event, dialect),
    'db.query.text': redactor.text(
      stripLiterals(event.sql, dialect).replace(/\s+/g, ' ').trim(),
      MAX_SQL,
    ),
    'strutvane.db.bindings': event.params.length,
  }
}

/** The job events that end a job's processing (and become spans). */
export const FINISHING_JOB_EVENTS: ReadonlySet<QueueEvent['type']> = new Set([
  'queue.job.processed',
  'queue.job.failed',
  'queue.job.released',
])

/** The job events counted by `strutvane.queue.jobs`. */
export const COUNTED_JOB_EVENTS: ReadonlySet<QueueEvent['type']> = new Set([
  'queue.job.queued',
  'queue.job.skipped',
  'queue.job.processed',
  'queue.job.released',
  'queue.job.failed',
])

/**
 * The job labels (queue, job name, outcome), redacted and cut.
 *
 * @example
 * jobMetricAttributes(event, redactor) // { 'messaging.destination.name': 'default', 'strutvane.job.name': 'send-invoice', 'strutvane.job.event': 'processed' }
 */
export function jobMetricAttributes(event: QueueEvent, redactor: Redactor): Attributes {
  return {
    'messaging.system': 'strutvane',
    'messaging.destination.name': redactor.text(event.queue ?? 'default', MAX_NAME),
    'strutvane.job.name': redactor.text(event.job ?? 'unknown', MAX_NAME),
    'strutvane.job.event': event.type.slice('queue.job.'.length),
  }
}

/**
 * The job span attributes.
 *
 * @example
 * jobSpanAttributes(event, redactor)
 */
export function jobSpanAttributes(event: QueueEvent, redactor: Redactor): Attributes {
  const attributes: Record<string, AttributeValue> = {
    ...jobMetricAttributes(event, redactor),
    'messaging.operation.type': 'process',
    'strutvane.queue.connection': redactor.text(event.connection, MAX_NAME),
  }
  if (event.jobId !== undefined)
    attributes['messaging.message.id'] = redactor.text(event.jobId, MAX_NAME)
  if (event.attempt !== undefined) attributes['strutvane.job.attempt'] = event.attempt
  if (event.errorCode !== undefined)
    attributes['error.type'] = redactor.text(event.errorCode, MAX_NAME)
  return attributes
}
