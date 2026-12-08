/**
 * A local, in-process OTLP/HTTP collector stub (a network boundary, not SQL): records every
 * request it receives, and can answer slowly, with an error status, or with a redirect.
 */
import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'

/** One request the collector received. */
export interface Received {
  readonly path: string
  readonly headers: IncomingHttpHeaders
  readonly body: unknown
  readonly raw: string
}

/** How the collector answers. */
export interface CollectorMode {
  status: number
  delayMs: number
  redirectTo?: string
}

/** A running collector. */
export interface Collector {
  /** Base URL (`http://127.0.0.1:<port>`). */
  readonly url: string
  readonly received: Received[]
  readonly mode: CollectorMode
  /** Requests for one signal path (`/v1/traces`, `/v1/metrics`). */
  on(path: string): Received[]
  close(): Promise<void>
}

/** Start a collector on a random loopback port. */
export async function startCollector(mode: Partial<CollectorMode> = {}): Promise<Collector> {
  const state: CollectorMode = { status: 200, delayMs: 0, ...mode }
  const received: Received[] = []
  const timers = new Set<NodeJS.Timeout>()
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      let body: unknown = raw
      try {
        body = JSON.parse(raw)
      } catch {
        // Not JSON: kept as text.
      }
      received.push({ path: request.url ?? '', headers: request.headers, body, raw })
      const answer = (): void => {
        if (state.redirectTo !== undefined) {
          response.writeHead(307, { location: state.redirectTo })
          response.end()
          return
        }
        response.writeHead(state.status, { 'content-type': 'application/json' })
        response.end('{}')
      }
      if (state.delayMs === 0) answer()
      else {
        const timer = setTimeout(() => {
          timers.delete(timer)
          answer()
        }, state.delayMs)
        timers.add(timer)
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}`,
    received,
    mode: state,
    on: (path) => received.filter((r) => r.path === path),
    async close() {
      for (const timer of timers) clearTimeout(timer)
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

/** Every span in a list of OTLP trace export bodies. */
export function spansOf(requests: readonly Received[]): Record<string, unknown>[] {
  const spans: Record<string, unknown>[] = []
  for (const request of requests) {
    const body = request.body as {
      resourceSpans?: { scopeSpans?: { spans?: Record<string, unknown>[] }[] }[]
    }
    for (const resource of body.resourceSpans ?? [])
      for (const scope of resource.scopeSpans ?? []) spans.push(...(scope.spans ?? []))
  }
  return spans
}

/** A span's attributes as a plain object. */
export function attributesOf(span: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const kv of (span['attributes'] ?? []) as { key: string; value: Record<string, unknown> }[])
    out[kv.key] = Object.values(kv.value)[0]
  return out
}
