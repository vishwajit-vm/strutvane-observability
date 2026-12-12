/**
 * `@strutvane/observability/installer`: what `node strut add observability` (and, from
 * framework 0.5, `node strut install:observability`) does to an app. Declared in package.json `strutvane.installer`.
 *
 * Install:
 * 1. writes `config/observability.ts` (never overwriting yours);
 * 2. adds `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_SERVICE_NAME` and `OBSERVABILITY_METRICS_TOKEN` to
 *    `.env` and `.env.example`, **empty**: installing never starts exporting and never opens the
 *    metrics endpoint (no token is generated: the operator chooses to open it);
 * 3. lists `ObservabilityServiceProvider` in `bootstrap/providers.ts` and `observability` in
 *    `config/index.ts`.
 *
 * Every step is idempotent and independent of other packages, so the install order never changes
 * the result (ECOSYSTEM rule 3). A file in a shape the installer doesn't recognise is left
 * untouched, with the exact line to add printed instead. No migration: the package stores
 * nothing.
 *
 * Uninstall removes the provider, the config-index entry and the env keys, and keeps the config
 * file.
 *
 * @module
 */
import type { DevkitInstallContext, DevkitInstaller } from '@strutvane/framework/devkit'
import {
  addToConfigIndex,
  addToProviders,
  CONFIG_INDEX_EDIT,
  type ListEdit,
  PROVIDER_EDIT,
  removeFromConfigIndex,
  removeFromProviders,
} from './install/patch.ts'
import { CONFIG_PATH, CONFIG_SOURCE } from './install/stubs.ts'

const PROVIDERS_FILE = 'bootstrap/providers.ts'
const CONFIG_INDEX_FILE = 'config/index.ts'
/** The env keys the installer adds (and uninstall removes). */
export const ENV_KEYS = [
  'OTEL_EXPORTER_OTLP_ENDPOINT',
  'OTEL_SERVICE_NAME',
  'OBSERVABILITY_METRICS_TOKEN',
] as const

/**
 * The installer (see the module docs).
 *
 * @example
 * await runInstaller(installer, { projectRoot: '/srv/shop' })
 */
export const installer: DevkitInstaller = {
  name: '@strutvane/observability',
  description: 'Observability: config, env keys and provider',
  async install(ctx: DevkitInstallContext): Promise<void> {
    if (await ctx.fs.exists(CONFIG_PATH)) ctx.log.info(`${CONFIG_PATH} exists; kept as it is.`)
    else await ctx.fs.write(CONFIG_PATH, CONFIG_SOURCE)
    await ctx.env.add('Observability (@strutvane/observability)', [
      {
        key: 'OTEL_EXPORTER_OTLP_ENDPOINT',
        value: '',
        comment:
          'OpenTelemetry collector (OTLP/HTTP JSON), e.g. http://localhost:4318; empty = no export',
      },
      {
        key: 'OTEL_SERVICE_NAME',
        value: '',
        comment: 'Service name on spans and metrics; empty = APP_NAME',
      },
      {
        key: 'OBSERVABILITY_METRICS_TOKEN',
        value: '',
        comment:
          'Bearer token for GET /_strutvane/metrics (32+ characters); empty = endpoint closed',
      },
    ])
    await patch(ctx, PROVIDERS_FILE, PROVIDER_EDIT, addToProviders)
    await patch(ctx, CONFIG_INDEX_FILE, CONFIG_INDEX_EDIT, addToConfigIndex)
    ctx.log.info(
      'Set OTEL_EXPORTER_OTLP_ENDPOINT in .env to send traces and metrics to an OpenTelemetry collector.',
    )
    ctx.log.info(
      'The metrics endpoint is closed until you set OBSERVABILITY_METRICS_TOKEN (32+ random characters) or bind a gate: app.container.value(ObservabilityMetricsGateToken, permissionGate()) in a provider register().',
    )
  },
  async uninstall(ctx: DevkitInstallContext): Promise<void> {
    await unpatch(ctx, PROVIDERS_FILE, PROVIDER_EDIT, removeFromProviders)
    await unpatch(ctx, CONFIG_INDEX_FILE, CONFIG_INDEX_EDIT, removeFromConfigIndex)
    await ctx.env.remove(ENV_KEYS)
    ctx.log.info(`Kept ${CONFIG_PATH}. Remove it yourself if you no longer need it.`)
  },
}

export default installer

async function patch(
  ctx: DevkitInstallContext,
  file: string,
  edit: ListEdit,
  apply: (source: string, edit: ListEdit) => string | undefined,
): Promise<void> {
  if (!(await ctx.fs.exists(file))) {
    ctx.log.warn(`${file} not found. Add by hand: ${edit.importLine}, and list ${edit.name}.`)
    return
  }
  const source = await ctx.fs.read(file)
  const next = apply(source, edit)
  if (next === undefined) {
    ctx.log.warn(
      `${file} has a shape the installer does not edit. Add by hand: ${edit.importLine}, and list ${edit.name}.`,
    )
    return
  }
  if (next !== source) await ctx.fs.write(file, next, { overwrite: true })
}

async function unpatch(
  ctx: DevkitInstallContext,
  file: string,
  edit: ListEdit,
  apply: (source: string, edit: ListEdit) => string,
): Promise<void> {
  if (!(await ctx.fs.exists(file))) return
  const source = await ctx.fs.read(file)
  const next = apply(source, edit)
  if (next !== source) await ctx.fs.write(file, next, { overwrite: true })
}
