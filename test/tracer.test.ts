/**
 * The tracer: joining children to their request, late children, roots, sampling, and the bounds
 * on held children (attack-style: a flood of request ids can't grow memory).
 */
import { describe, expect, it } from 'vitest'
import type { FinishedSpan } from '../src/otlp.ts'
import { type SpanData, Tracer, type TracerOptions } from '../src/tracer.ts'

const child = (name = 'SELECT'): SpanData => ({
  name,
  kind: 3,
  startMs: 1,
  endMs: 2,
  attributes: {},
  status: 0,
})

function make(options: Partial<TracerOptions> = {}) {
  const spans: FinishedSpan[] = []
  let dropped = 0
  let time = 1_000
  const tracer = new Tracer({
    sampler: { kind: 'parentbased_always_on', ratio: 1 },
    acceptTraceparent: true,
    emit: (span) => spans.push(span),
    onDrop: (count) => {
      dropped += count
    },
    now: () => time,
    ...options,
  })
  return {
    tracer,
    spans,
    dropped: () => dropped,
    advance: (ms: number) => {
      time += ms
    },
  }
}

const end = { name: 'GET /x', kind: 2, attributes: {}, status: 0 }

describe('Tracer', () => {
  it('joins children held by request id to the server span', () => {
    const { tracer, spans } = make()
    const request = new Request('http://localhost/x')
    tracer.startRequest(request)
    expect(tracer.startedAt(request)).toBe(1_000)
    tracer.child('req-1', child())
    tracer.child('req-1', child('INSERT'))
    expect(tracer.pendingRequests).toBe(1)
    tracer.endRequest(request, 'req-1', end)
    expect(tracer.pendingRequests).toBe(0)
    const [server, ...children] = spans
    expect(children).toHaveLength(2)
    for (const c of children) {
      expect(c.traceId).toBe(server?.traceId)
      expect(c.parentSpanId).toBe(server?.spanId)
    }
    // A late child (after the response) still joins the trace.
    tracer.child('req-1', child('late'))
    expect(spans.at(-1)?.parentSpanId).toBe(server?.spanId)
  })

  it('drops children without a request id unless asked to make them roots', () => {
    const { tracer, spans } = make()
    tracer.child(undefined, child())
    expect(spans).toHaveLength(0)
    tracer.child(undefined, child(), true)
    expect(spans).toHaveLength(1)
    expect(spans[0]?.parentSpanId).toBeUndefined()
  })

  it('emits nothing for unsampled traces, nor for requests it never saw', () => {
    const { tracer, spans, dropped } = make({ sampler: { kind: 'always_off', ratio: 1 } })
    const request = new Request('http://localhost/x')
    tracer.startRequest(request)
    tracer.child('r', child())
    tracer.endRequest(request, 'r', end)
    tracer.child('r', child())
    tracer.root(child())
    expect(spans).toHaveLength(0)
    tracer.child('never-started', child())
    tracer.endRequest(new Request('http://localhost/y'), 'never-started', end)
    expect(dropped()).toBe(1)
  })

  it('ignores traceparent when told to', () => {
    const { tracer, spans } = make({ acceptTraceparent: false })
    const request = new Request('http://localhost/x', {
      headers: { traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01' },
    })
    tracer.startRequest(request)
    tracer.endRequest(request, 'r', end)
    expect(spans[0]?.traceId).not.toBe('4bf92f3577b34da6a3ce929d0e0e4736')
    expect(spans[0]?.parentSpanId).toBeUndefined()
  })

  it('bounds children per request and held requests, and expires old ones (attack-style)', () => {
    const { tracer, dropped, advance } = make({
      maxChildrenPerRequest: 3,
      maxPendingRequests: 5,
      pendingTtlMs: 1_000,
    })
    for (let i = 0; i < 10; i++) tracer.child('one', child())
    expect(dropped()).toBe(7)
    for (let i = 0; i < 100; i++) tracer.child(`flood-${i}`, child())
    expect(tracer.pendingRequests).toBeLessThanOrEqual(5)
    advance(5_000)
    tracer.child('fresh', child())
    expect(tracer.pendingRequests).toBe(1)
  })

  it('remembers a bounded number of finished requests', () => {
    const { tracer, spans } = make({ completedSize: 2 })
    for (const id of ['a', 'b', 'c']) {
      const request = new Request('http://localhost/x')
      tracer.startRequest(request)
      tracer.endRequest(request, id, end)
    }
    const before = spans.length
    tracer.child('a', child())
    expect(spans.length).toBe(before)
    expect(tracer.pendingRequests).toBe(1)
    tracer.child('c', child())
    expect(spans.length).toBe(before + 1)
  })
})
