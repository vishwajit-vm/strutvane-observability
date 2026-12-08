/**
 * Builds span trees from the framework's separate signals.
 *
 * The framework's `Application.handle()` runs every request, its `http.onRequest` hooks
 * included, inside a request context (`currentContext().requestId`). So:
 *
 * 1. `startRequest(request, requestId)` runs in the earliest request hook (before
 *    `auth.identity`, so requests that hook answers are timed too). It decides the trace
 *    (continue an accepted `traceparent` or start one, then sample) and notes the start time,
 *    keyed by the `Request` object (a `WeakMap`: nothing leaks if the response hook never runs)
 *    and, while the request runs, by its request id.
 * 2. `child(requestId, span)` attaches a query or job span to the running request with that id
 *    **at once** (it goes straight to the bounded export queue: nothing is held here). Children
 *    of unknown, ignored or unsampled requests are discarded immediately.
 * 3. `endRequest(request, …)` emits the server span and forgets the request id.
 *
 * **One request id, one request.** A request id can come from a trusted proxy's
 * `X-Request-Id`, so two running requests may share one. Such an id becomes ambiguous: children
 * that carry it are discarded (counted) rather than attached to the wrong trace, and a request
 * never replaces or removes another request's entry. The table of running requests is bounded
 * ({@link TracerOptions.maxActiveRequests}); past the bound a request is still timed and gets its
 * server span, but its children are discarded (counted).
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
  /** Continue an upstream `traceparent` (decided by the runtime: trusted proxies or opt-in). */
  readonly acceptTraceparent: boolean
  /** Receives every finished, sampled span. Must not throw. */
  readonly emit: (span: FinishedSpan) => void
  /** Called with the number of child spans discarded because of a bound or an ambiguous id. */
  readonly onDrop: (count: number) => void
  /** Epoch ms (fractional). */
  readonly now: () => number
  /** Most running requests whose children can be attached. Default 10,000. */
  readonly maxActiveRequests?: number
}

interface Root {
  readonly traceId: string
  readonly spanId: string
  readonly parentSpanId: string | undefined
  readonly sampled: boolean
  readonly startMs: number
  readonly requestId: string | undefined
}

/** A running request id: its root, or `undefined` when several running requests share it. */
interface Active {
  root: Root | undefined
  count: number
}

/**
 * The tracer (see the module docs).
 *
 * @example
 * const tracer = new Tracer({ sampler, acceptTraceparent: false, emit: (s) => batcher.add(s), onDrop, now })
 */
export class Tracer {
  readonly #options: TracerOptions
  readonly #maxActive: number
  readonly #started = new WeakMap<Request, Root>()
  readonly #active = new Map<string, Active>()

  constructor(options: TracerOptions) {
    this.#options = options
    this.#maxActive = options.maxActiveRequests ?? 10_000
  }

  /** Running requests whose children can be attached (for tests and docs). */
  get activeRequests(): number {
    return this.#active.size
  }

  /** Note the start of a request and decide its trace. */
  startRequest(request: Request, requestId: string | undefined): void {
    if (this.#started.has(request)) return
    const parent: ParentContext | undefined = this.#options.acceptTraceparent
      ? parseTraceparent(request.headers.get('traceparent'))
      : undefined
    const traceId = parent?.traceId ?? newTraceId()
    const root: Root = {
      traceId,
      spanId: newSpanId(),
      parentSpanId: parent?.spanId,
      sampled: shouldSample(this.#options.sampler, traceId, parent),
      startMs: this.#options.now(),
      requestId,
    }
    this.#started.set(request, root)
    if (requestId === undefined) return
    const existing = this.#active.get(requestId)
    if (existing !== undefined) {
      // Shared id: neither request may claim it.
      existing.root = undefined
      existing.count += 1
      return
    }
    if (this.#active.size >= this.#maxActive) return
    this.#active.set(requestId, { root, count: 1 })
  }

  /** When the request started (epoch ms), if `startRequest` saw it. */
  startedAt(request: Request): number | undefined {
    return this.#started.get(request)?.startMs
  }

  /**
   * End a request: emit its server span (named and described by the caller). A request
   * `startRequest` never saw emits nothing.
   */
  endRequest(
    request: Request,
    span: Omit<SpanData, 'startMs' | 'endMs' | 'kind'> & { readonly kind: number },
  ): void {
    const root = this.#started.get(request)
    if (root === undefined) return
    this.#started.delete(request)
    this.#release(root)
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
  }

  /** Forget a request without emitting anything (ignored paths, metrics-only mode). */
  forget(request: Request): void {
    const root = this.#started.get(request)
    if (root === undefined) return
    this.#started.delete(request)
    this.#release(root)
  }

  /**
   * A child of the running request with this id, emitted at once. Without a request id the span
   * is discarded unless `orRoot` is set, in which case it becomes the root of its own trace.
   */
  child(requestId: string | undefined, span: SpanData, orRoot = false): void {
    if (requestId === undefined) {
      if (orRoot) this.root(span)
      return
    }
    const active = this.#active.get(requestId)
    // Inside a request that isn't traced (ignored path, finished, untracked): discarded, never
    // turned into a trace of its own.
    if (active === undefined) return
    if (active.root === undefined) {
      this.#options.onDrop(1)
      return
    }
    if (active.root.sampled) this.#emitChild(active.root, span)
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

  #release(root: Root): void {
    if (root.requestId === undefined) return
    const active = this.#active.get(root.requestId)
    if (active === undefined) return
    if (active.root !== undefined && active.root !== root) return
    active.count -= 1
    if (active.count <= 0) this.#active.delete(root.requestId)
  }
}
