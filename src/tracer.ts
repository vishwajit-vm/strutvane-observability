/**
 * Builds span trees from the framework's separate signals.
 *
 * **The problem:** `http.onRequest` sees the `Request` (and its `traceparent`) but not the
 * request id; `Connection.onQuery` sees only the request id (`currentContext()`); and only
 * `http.onResponse` sees both (RFC §9, first gap). So:
 *
 * 1. `startRequest(request)` decides the trace (continue `traceparent` or start one, then sample)
 *    and notes the start time, keyed by the `Request` object (a `WeakMap`: nothing leaks if the
 *    response hook never runs).
 * 2. `child(requestId, span)` holds child spans per request id until the request ends. Bounded:
 *    at most {@link TracerOptions.maxChildrenPerRequest} per request and
 *    {@link TracerOptions.maxPendingRequests} requests, each for at most
 *    {@link TracerOptions.pendingTtlMs}; what doesn't fit is dropped and counted.
 * 3. `endRequest(...)` emits the server span and its children with the right trace and parent
 *    ids, then remembers the request's ids for a while, so a child that ends after the response
 *    (an after-commit query) still joins its trace.
 *
 * Unsampled traces are never emitted, but their children are still held and discarded the same
 * way (memory is bounded either way).
 *
 * @module
 */

import type { Attributes } from './metrics.ts'
import type { FinishedSpan } from './otlp.ts'
import { type SamplerSettings, shouldSample } from './sampler.ts'
import { newSpanId, newTraceId, type ParentContext, parseTraceparent } from './traceparent.ts'

/**
 * A span without ids yet (the tracer assigns them).
 *
 * @example
 * tracer.child(requestId, { name: 'SELECT', kind: SPAN_KIND.client, startMs, endMs, attributes, status: STATUS_CODE.unset })
 */
export interface SpanData {
  readonly name: string
  readonly kind: number
  readonly startMs: number
  readonly endMs: number
  readonly attributes: Attributes
  readonly status: number
}

/** Options for {@link Tracer}. */
export interface TracerOptions {
  readonly sampler: SamplerSettings
  /** Continue an upstream `traceparent` (default true). */
  readonly acceptTraceparent: boolean
  /** Receives every finished, sampled span. Must not throw. */
  readonly emit: (span: FinishedSpan) => void
  /** Called with the number of child spans dropped because a bound was reached. */
  readonly onDrop: (count: number) => void
  /** Epoch ms (fractional). */
  readonly now: () => number
  readonly maxPendingRequests?: number
  readonly maxChildrenPerRequest?: number
  readonly pendingTtlMs?: number
  readonly completedSize?: number
}

interface Root {
  readonly traceId: string
  readonly spanId: string
  readonly parentSpanId: string | undefined
  readonly sampled: boolean
  readonly startMs: number
}

interface Pending {
  readonly createdAt: number
  readonly children: SpanData[]
}

/**
 * The tracer (see the module docs).
 *
 * @example
 * const tracer = new Tracer({ sampler, acceptTraceparent: true, emit: (s) => batcher.add(s), onDrop, now })
 */
export class Tracer {
  readonly #options: TracerOptions
  readonly #maxPending: number
  readonly #maxChildren: number
  readonly #ttl: number
  readonly #completedSize: number
  readonly #started = new WeakMap<Request, Root>()
  readonly #pending = new Map<string, Pending>()
  readonly #completed = new Map<string, Root>()

  constructor(options: TracerOptions) {
    this.#options = options
    this.#maxPending = options.maxPendingRequests ?? 1_000
    this.#maxChildren = options.maxChildrenPerRequest ?? 128
    this.#ttl = options.pendingTtlMs ?? 300_000
    this.#completedSize = options.completedSize ?? 1_000
  }

  /** Requests whose children are being held (for tests and the self-monitoring docs). */
  get pendingRequests(): number {
    return this.#pending.size
  }

  /** Note the start of a request and decide its trace. */
  startRequest(request: Request): void {
    const parent: ParentContext | undefined = this.#options.acceptTraceparent
      ? parseTraceparent(request.headers.get('traceparent'))
      : undefined
    const traceId = parent?.traceId ?? newTraceId()
    this.#started.set(request, {
      traceId,
      spanId: newSpanId(),
      parentSpanId: parent?.spanId,
      sampled: shouldSample(this.#options.sampler, traceId, parent),
      startMs: this.#options.now(),
    })
  }

  /** When the request started (epoch ms), if `startRequest` saw it. */
  startedAt(request: Request): number | undefined {
    return this.#started.get(request)?.startMs
  }

  /**
   * End a request: emit its server span (named and described by the caller) and its children.
   * A request `startRequest` never saw (another hook answered first) emits nothing.
   */
  endRequest(
    request: Request,
    requestId: string,
    span: Omit<SpanData, 'startMs' | 'endMs' | 'kind'> & { readonly kind: number },
  ): void {
    const root = this.#started.get(request)
    const pending = this.#pending.get(requestId)
    this.#pending.delete(requestId)
    if (root === undefined) {
      if (pending !== undefined) this.#options.onDrop(pending.children.length)
      return
    }
    this.#started.delete(request)
    this.#remember(requestId, root)
    if (!root.sampled) return
    this.#options.emit({
      traceId: root.traceId,
      spanId: root.spanId,
      ...(root.parentSpanId === undefined ? {} : { parentSpanId: root.parentSpanId }),
      name: span.name,
      kind: span.kind,
      startMs: root.startMs,
      endMs: this.#options.now(),
      attributes: span.attributes,
      status: span.status,
    })
    for (const child of pending?.children ?? []) this.#emitChild(root, child)
  }

  /**
   * A child of the request with this id. Without a request id the span is dropped unless
   * `orRoot` is set, in which case it becomes the root of its own trace.
   */
  child(requestId: string | undefined, span: SpanData, orRoot = false): void {
    if (requestId === undefined) {
      if (orRoot) this.root(span)
      return
    }
    const done = this.#completed.get(requestId)
    if (done !== undefined) {
      if (done.sampled) this.#emitChild(done, span)
      return
    }
    let pending = this.#pending.get(requestId)
    if (pending === undefined) {
      this.#makeRoom()
      pending = { createdAt: this.#options.now(), children: [] }
      this.#pending.set(requestId, pending)
    }
    if (pending.children.length >= this.#maxChildren) {
      this.#options.onDrop(1)
      return
    }
    pending.children.push(span)
  }

  /** A span that starts its own trace (a job or query outside any request). */
  root(span: SpanData): void {
    const traceId = newTraceId()
    if (!shouldSample(this.#options.sampler, traceId, undefined)) return
    this.#options.emit({ traceId, spanId: newSpanId(), ...span })
  }

  #emitChild(root: Root, span: SpanData): void {
    this.#options.emit({
      traceId: root.traceId,
      spanId: newSpanId(),
      parentSpanId: root.spanId,
      ...span,
    })
  }

  #remember(requestId: string, root: Root): void {
    this.#completed.delete(requestId)
    this.#completed.set(requestId, root)
    if (this.#completed.size > this.#completedSize) {
      const oldest = this.#completed.keys().next()
      if (oldest.done !== true) this.#completed.delete(oldest.value)
    }
  }

  /** Expire old pending requests, then evict the oldest if still full (counting its children). */
  #makeRoom(): void {
    const cutoff = this.#options.now() - this.#ttl
    for (const [id, pending] of this.#pending) {
      if (pending.createdAt >= cutoff && this.#pending.size < this.#maxPending) break
      this.#pending.delete(id)
      this.#options.onDrop(pending.children.length)
    }
  }
}
