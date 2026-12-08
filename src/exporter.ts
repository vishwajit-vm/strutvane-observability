/**
 * OTLP/HTTP transport: a bounded, batching span queue and a periodic metric pusher.
 *
 * The rules (RFC §6), each because telemetry must never hurt the app it watches:
 *
 * - **Drop, never block.** `add()` is synchronous and O(1); a full queue drops the new span and
 *   counts it. Nothing on the request path awaits the network.
 * - **One export in flight** per signal, each with a timeout (`AbortSignal.timeout`), so a slow
 *   collector costs at most one open connection and a bounded queue.
 * - **No retries** in 0.1: retrying holds memory exactly while the collector is down. A failed
 *   batch is dropped, counted, and warned about (rate-limited, origin only: never the headers,
 *   which carry vendor API keys).
 * - **`redirect: 'error'`:** a redirect must not carry those headers to another host.
 * - **Timers are `unref()`ed:** telemetry never keeps a process alive. `stop()` makes one last,
 *   bounded flush.
 *
 * @module
 */
import type { FinishedSpan } from './otlp.ts'

/**
 * Where and how one signal is sent.
 *
 * @example
 * const target: ExportTarget = { url: 'http://localhost:4318/v1/traces', headers: {}, timeoutMs: 10_000 }
 */
export interface ExportTarget {
  readonly url: string
  /** Extra request headers (vendor API keys): secrets, never logged. */
  readonly headers: Readonly<Record<string, string>>
  readonly timeoutMs: number
}

/** The outcome of one export: success, or why it failed (an HTTP status or an error name). */
export type ExportResult = { readonly ok: true } | { readonly ok: false; readonly reason: string }

/** The fetch the transport uses (the global one; tests may pass their own). */
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>

/**
 * POST a JSON body to a collector. Never throws: every failure is an {@link ExportResult}.
 *
 * @example
 * const result = await postJson(target, body)
 * if (!result.ok) warn('export_failed', 'observability: export failed', { reason: result.reason })
 */
export async function postJson(
  target: ExportTarget,
  body: unknown,
  fetchImpl: FetchLike = fetch,
): Promise<ExportResult> {
  try {
    const response = await fetchImpl(target.url, {
      method: 'POST',
      headers: { ...target.headers, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(target.timeoutMs),
    })
    // The body is never read (it may be large or hostile); cancelling frees the connection.
    await response.body?.cancel().catch(() => undefined)
    return response.ok ? { ok: true } : { ok: false, reason: `http_${response.status}` }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.name : 'unknown_error' }
  }
}

/**
 * The collector's origin, for log messages (no path, query, or credentials).
 *
 * @example
 * originOf('https://user:pass@otel.example.com/v1/traces') // 'https://otel.example.com' // trufflehog:ignore
 */
export function originOf(url: string): string {
  try {
    return new URL(url).origin
  } catch {
    return 'invalid-url'
  }
}

/** Options for {@link SpanBatcher}. */
export interface SpanBatcherOptions {
  /** Send one batch; must not throw. */
  readonly send: (spans: readonly FinishedSpan[]) => Promise<ExportResult>
  readonly maxQueueSize: number
  readonly maxBatchSize: number
  readonly scheduleDelayMs: number
  /** Called with the number of spans dropped and why (`queue_full`, `export_failed`). */
  readonly onDrop: (count: number, reason: 'queue_full' | 'export_failed') => void
  /** Called when an export fails (after `onDrop`). */
  readonly onFailure: (reason: string) => void
}

/**
 * The bounded span queue (OpenTelemetry's batch span processor, minimal).
 *
 * @example
 * const batcher = new SpanBatcher({ send, maxQueueSize: 2048, maxBatchSize: 512, scheduleDelayMs: 5000, onDrop, onFailure })
 * batcher.start()
 * batcher.add(span)
 * await batcher.stop()
 */
export class SpanBatcher {
  readonly #options: SpanBatcherOptions
  #queue: FinishedSpan[] = []
  #timer: NodeJS.Timeout | undefined
  #inFlight: Promise<void> | undefined
  #stopped = false

  constructor(options: SpanBatcherOptions) {
    this.#options = options
  }

  /** Spans waiting to be sent. */
  get size(): number {
    return this.#queue.length
  }

  /** Start the periodic flush. */
  start(): void {
    if (this.#timer !== undefined || this.#stopped) return
    this.#timer = setInterval(() => {
      void this.flush()
    }, this.#options.scheduleDelayMs)
    this.#timer.unref()
  }

  /** Queue one span; drops it (counted) when the queue is full or the batcher is stopped. */
  add(span: FinishedSpan): void {
    if (this.#stopped || this.#queue.length >= this.#options.maxQueueSize) {
      this.#options.onDrop(1, 'queue_full')
      return
    }
    this.#queue.push(span)
    if (this.#queue.length >= this.#options.maxBatchSize) void this.flush()
  }

  /**
   * Send everything queued, one batch at a time. A flush already running is joined, not doubled:
   * there is never more than one export in flight.
   */
  flush(): Promise<void> {
    if (this.#inFlight !== undefined) return this.#inFlight
    if (this.#queue.length === 0) return Promise.resolve()
    const run = this.#drain().finally(() => {
      this.#inFlight = undefined
    })
    this.#inFlight = run
    return run
  }

  async #drain(): Promise<void> {
    while (this.#queue.length > 0) {
      const batch = this.#queue.splice(0, this.#options.maxBatchSize)
      const result = await this.#options.send(batch)
      if (!result.ok) {
        this.#options.onDrop(batch.length, 'export_failed')
        this.#options.onFailure(result.reason)
        // The collector is failing: don't hammer it with the rest now; the next tick tries again.
        return
      }
    }
  }

  /** Stop the timer and make one last flush (each export is bounded by its own timeout). */
  async stop(): Promise<void> {
    if (this.#timer !== undefined) clearInterval(this.#timer)
    this.#timer = undefined
    await this.flush()
    this.abandon()
  }

  /**
   * Stop accepting spans and drop (counting) whatever is still queued. The runtime calls it when
   * its overall shutdown deadline passes, so a slow collector can't hold shutdown open.
   */
  abandon(): void {
    if (this.#timer !== undefined) clearInterval(this.#timer)
    this.#timer = undefined
    this.#stopped = true
    if (this.#queue.length > 0) {
      this.#options.onDrop(this.#queue.length, 'export_failed')
      this.#queue = []
    }
  }
}

/** Options for {@link MetricPusher}. */
export interface MetricPusherOptions {
  /** Encode and send the current totals; must not throw. */
  readonly push: () => Promise<ExportResult>
  readonly intervalMs: number
  readonly onFailure: (reason: string) => void
}

/**
 * Pushes cumulative metrics every interval. A tick while the previous push is still running is
 * skipped (nothing is lost: the next push carries the totals).
 *
 * @example
 * const pusher = new MetricPusher({ push, intervalMs: 60_000, onFailure })
 * pusher.start()
 */
export class MetricPusher {
  readonly #options: MetricPusherOptions
  #timer: NodeJS.Timeout | undefined
  #inFlight: Promise<void> | undefined

  constructor(options: MetricPusherOptions) {
    this.#options = options
  }

  /** Start the periodic push. */
  start(): void {
    if (this.#timer !== undefined) return
    this.#timer = setInterval(() => {
      void this.push()
    }, this.#options.intervalMs)
    this.#timer.unref()
  }

  /** Push now (joins a push already running). */
  push(): Promise<void> {
    if (this.#inFlight !== undefined) return this.#inFlight
    const run = this.#options
      .push()
      .then((result) => {
        if (!result.ok) this.#options.onFailure(result.reason)
      })
      .finally(() => {
        this.#inFlight = undefined
      })
    this.#inFlight = run
    return run
  }

  /** Stop the timer and push the final totals once. */
  async stop(): Promise<void> {
    if (this.#timer !== undefined) clearInterval(this.#timer)
    this.#timer = undefined
    await this.push()
  }
}
