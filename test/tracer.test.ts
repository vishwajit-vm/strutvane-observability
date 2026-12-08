/**
 * The tracer: children attach at once to their running request, nothing is held, children of
 * untraced or unsampled requests are discarded, shared request ids never cross traces, and the
 * table of running requests is bounded.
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
  const tracer = new Tracer({
    sampler: { kind: 'parentbased_always_on', ratio: 1 },
    acceptTraceparent: true,
    emit: (span) => spans.push(span),
    onDrop: (count) => {
      dropped += count
    },
    now: () => 1_000,
    ...options,
  })
  return { tracer, spans, dropped: () => dropped }
}

const end = { name: 'GET /x', kind: 2, attributes: {}, status: 0 }
const req = (headers: Record<string, string> = {}) => new Request('http://localhost/x', { headers })

describe('Tracer', () => {
  it('attaches children to the running request at once, under its server span', () => {
    const { tracer, spans } = make()
    const request = req()
    tracer.startRequest(request, 'req-1')
    tracer.startRequest(request, 'req-1')
    expect(tracer.startedAt(request)).toBe(1_000)
    tracer.child('req-1', child())
    tracer.child('req-1', child('INSERT'))
    expect(spans).toHaveLength(2)
    expect(tracer.activeRequests).toBe(1)
    tracer.endRequest(request, end)
    expect(tracer.activeRequests).toBe(0)
    const server = spans.at(-1)
    for (const c of spans.slice(0, 2)) {
      expect(c.traceId).toBe(server?.traceId)
      expect(c.parentSpanId).toBe(server?.spanId)
    }
  })

  it('discards children of finished, unknown or untraced requests (nothing is held)', () => {
    const { tracer, spans } = make()
    const request = req()
    tracer.startRequest(request, 'req-1')
    tracer.endRequest(request, end)
    tracer.child('req-1', child())
    tracer.child('never-started', child())
    tracer.child('never-started', child(), true)
    expect(spans).toHaveLength(1)
  })

  it('makes roots only for spans outside any request, when asked', () => {
    const { tracer, spans } = make()
    tracer.child(undefined, child())
    expect(spans).toHaveLength(0)
    tracer.child(undefined, child(), true)
    expect(spans).toHaveLength(1)
    expect(spans[0]?.parentSpanId).toBeUndefined()
  })

  it('emits nothing for unsampled traces or for requests it never saw', () => {
    const { tracer, spans } = make({ sampler: { kind: 'always_off', ratio: 1 } })
    const request = req()
    tracer.startRequest(request, 'r')
    tracer.child('r', child())
    tracer.endRequest(request, end)
    tracer.root(child())
    tracer.endRequest(req(), end)
    tracer.forget(req())
    expect(spans).toHaveLength(0)
  })

  it('forget() releases the request without a span', () => {
    const { tracer, spans } = make()
    const request = req()
    tracer.startRequest(request, 'r')
    tracer.forget(request)
    expect(tracer.activeRequests).toBe(0)
    tracer.child('r', child())
    expect(spans).toHaveLength(0)
  })

  it('continues or ignores an upstream traceparent as told', () => {
    const header = { traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01' }
    const on = make()
    const a = req(header)
    on.tracer.startRequest(a, undefined)
    on.tracer.endRequest(a, end)
    expect(on.spans[0]?.traceId).toBe('4bf92f3577b34da6a3ce929d0e0e4736')
    expect(on.spans[0]?.parentSpanId).toBe('00f067aa0ba902b7')
    const off = make({ acceptTraceparent: false })
    const b = req(header)
    off.tracer.startRequest(b, undefined)
    off.tracer.endRequest(b, end)
    expect(off.spans[0]?.traceId).not.toBe('4bf92f3577b34da6a3ce929d0e0e4736')
    expect(off.spans[0]?.parentSpanId).toBeUndefined()
  })

  it('a reused request id neither attaches to nor removes another request', () => {
    const { tracer, spans, dropped } = make()
    const first = req()
    const second = req()
    tracer.startRequest(first, 'same')
    tracer.startRequest(second, 'same')
    tracer.child('same', child())
    expect(spans).toHaveLength(0)
    expect(dropped()).toBe(1)
    tracer.endRequest(second, end)
    tracer.child('same', child())
    expect(spans).toHaveLength(1) // only the second server span
    tracer.endRequest(first, end)
    expect(tracer.activeRequests).toBe(0)
    // A later request with the same id starts clean.
    const third = req()
    tracer.startRequest(third, 'same')
    tracer.child('same', child())
    tracer.endRequest(third, end)
    expect(spans.at(-2)?.parentSpanId).toBe(spans.at(-1)?.spanId)
  })

  it('bounds the running-request table; past it requests get a server span but no children', () => {
    const { tracer, spans } = make({ maxActiveRequests: 2 })
    const requests = [req(), req(), req()]
    requests.forEach((r, i) => {
      tracer.startRequest(r, `r${i}`)
    })
    expect(tracer.activeRequests).toBe(2)
    tracer.child('r2', child())
    expect(spans).toHaveLength(0)
    // Ending an untracked request doesn't remove another's entry with the same id.
    const late = req()
    tracer.endRequest(requests[0] ?? late, end)
    tracer.startRequest(late, 'r1')
    tracer.endRequest(late, end)
    expect(tracer.activeRequests).toBe(1)
    tracer.endRequest(requests[2] ?? late, end)
    expect(spans.filter((s) => s.kind === 2)).toHaveLength(3)
  })
})
