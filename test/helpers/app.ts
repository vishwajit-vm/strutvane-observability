/**
 * Shared test setup: a memory logger, real SQLite connections, and a real booted Application
 * with the observability provider.
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Application, DatabaseConnectionToken, defineConfig } from '@strutvane/framework'
import type {
  Actor,
  LogFields,
  Logger,
  LogLevel,
  PermissionProvider,
} from '@strutvane/framework/contracts'
import { LoggerToken, PermissionProviderToken } from '@strutvane/framework/core'
import {
  type Connection,
  Connection as SqlConnection,
  sqliteDriver,
} from '@strutvane/framework/database'
import { afterEach } from 'vitest'
import type { MetricsGate } from '../../src/access.ts'
import {
  ObservabilityMetricsGateToken,
  ObservabilityServiceProvider,
  TelemetryToken,
} from '../../src/provider.ts'
import type { Telemetry } from '../../src/runtime.ts'

/** A generated 32-byte key (never a fixed test value). */
export const APP_KEY: string = `base64:${randomBytes(32).toString('base64')}`

/** A logger that keeps every entry. */
export class MemoryLogger implements Logger {
  readonly entries: { level: LogLevel; message: string; fields: LogFields | undefined }[] = []
  trace(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'trace', message, fields })
  }
  debug(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'debug', message, fields })
  }
  info(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'info', message, fields })
  }
  warn(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'warn', message, fields })
  }
  error(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'error', message, fields })
  }
  fatal(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'fatal', message, fields })
  }
  child(): Logger {
    return this
  }
  isLevelEnabled(): boolean {
    return true
  }
  async flush(): Promise<void> {}
  /** Messages at one level. */
  messages(level: LogLevel): string[] {
    return this.entries.filter((e) => e.level === level).map((e) => e.message)
  }
  /** Everything logged, as one string (for "no secret anywhere" checks). */
  dump(): string {
    return JSON.stringify(this.entries)
  }
}

const temps: string[] = []
const cleanups: (() => Promise<void>)[] = []

/** A fresh temp folder, removed after the test. */
export function tempDir(prefix = 'observability-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

/** A real in-memory SQLite connection, closed after the test. */
export function sqliteConnection(): Connection {
  const connection = new SqlConnection(sqliteDriver(':memory:'))
  cleanups.push(() => connection.close())
  return connection
}

/** Run `fn` after the current test. */
export function onCleanup(fn: () => Promise<void>): void {
  cleanups.push(fn)
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined)
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Tenant id (the framework requires UUIDs). */
export const TENANT_A = '01937e2a-0000-7000-8000-00000000000a'

/** Actors for the access matrix. */
export const ACTORS: {
  readonly operator: Actor
  readonly other: Actor
  readonly tenantAdmin: Actor
} = {
  operator: { id: 'ops-1', type: 'user', roles: ['admin'], attrs: {} },
  other: { id: 'ops-2', type: 'user', roles: ['support'], attrs: {} },
  tenantAdmin: { id: 'a-1', type: 'user', roles: ['admin'], tenantId: TENANT_A, attrs: {} },
}

/** A PermissionProvider granting each actor id exactly the listed permissions ('*' = all). */
export function permissionsFor(
  grants: Readonly<Record<string, readonly string[]>>,
): PermissionProvider {
  return {
    async can(actor, permission) {
      const list = actor === null ? [] : (grants[actor.id] ?? [])
      const allowed = list.includes(permission) || list.includes('*')
      return allowed
        ? { allowed: true, reason: 'allow:test' }
        : { allowed: false, reason: 'default-deny' }
    },
    async filterFor() {
      throw new Error('not used by observability')
    },
  }
}

/** The part of the router the tests use. */
export interface TestRouter {
  get(path: string, action: () => Response | Promise<Response>): unknown
}

/** How {@link ObsApp.call} is called. */
export type CallInit = RequestInit & { actor?: Actor | null }

/** What {@link obsApp} returns. */
export interface ObsApp {
  readonly app: Application
  readonly logger: MemoryLogger
  readonly connection: Connection
  /** The running telemetry (throws when not started). */
  telemetry(): Telemetry
  call(path: string, init?: CallInit): Promise<Response>
}

/** Options for {@link obsApp}. */
export interface ObsAppOptions {
  /** `config/observability.ts`; `null` or absent for no config file. */
  readonly settings?: Readonly<Record<string, unknown>> | null
  readonly env?: Readonly<Record<string, string>>
  readonly gate?: MetricsGate
  readonly permissions?: PermissionProvider
  /** Routes on the web router, given the app's database connection. */
  readonly routes?: (router: TestRouter, connection: Connection) => void
}

/** A real Application with the observability provider, booted (APP_ENV=testing). */
export async function obsApp(options: ObsAppOptions = {}): Promise<ObsApp> {
  const basePath = tempDir('observability-app-')
  mkdirSync(join(basePath, 'storage', 'framework'), { recursive: true })
  mkdirSync(join(basePath, 'storage', 'logs'), { recursive: true })
  const env = {
    APP_NAME: 'Obs Test',
    APP_ENV: 'testing',
    APP_DEBUG: 'false',
    APP_URL: 'http://localhost',
    APP_KEY,
    ...options.env,
  }
  const connection = sqliteConnection()
  const settings = options.settings
  let builder = Application.configure({ basePath, env })
    .withConfig({
      app: defineConfig((reader) => ({
        name: reader.string('APP_NAME', 'app'),
        env: reader.string('APP_ENV', 'production'),
        debug: reader.boolean('APP_DEBUG', false),
        url: reader.string('APP_URL', 'http://localhost'),
        key: reader.string('APP_KEY', ''),
      })),
      ...(settings === undefined || settings === null
        ? {}
        : { observability: defineConfig(() => settings) }),
    })
    .withProviders([ObservabilityServiceProvider])
  const routes = options.routes
  if (routes !== undefined) {
    builder = builder.withRouting({
      web: (router: TestRouter) => routes(router, connection),
    } as unknown as Parameters<typeof builder.withRouting>[0])
  }
  const app = builder.create()
  const logger = new MemoryLogger()
  app.container.value(LoggerToken, logger)
  app.container.value(DatabaseConnectionToken, connection)
  if (options.gate !== undefined) app.container.value(ObservabilityMetricsGateToken, options.gate)
  if (options.permissions !== undefined)
    app.container.value(PermissionProviderToken, options.permissions)
  await app.boot()
  cleanups.push(async () => {
    await app.shutdown()
  })
  return {
    app,
    logger,
    connection,
    telemetry: () => app.make(TelemetryToken),
    call(path, init = {}) {
      const { actor = null, ...rest } = init
      return app.handle(new Request(`http://localhost${path}`, rest), {
        ip: '127.0.0.1',
        testing: { ...(actor === null ? {} : { actor }) },
      })
    },
  }
}
