/**
 * `traceparent` parsing (strict W3C grammar, fuzzed), id generation and sampling.
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { shouldSample } from '../src/sampler.ts'
import { newSpanId, newTraceId, parseTraceparent } from '../src/traceparent.ts'

const VALID = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'

describe('parseTraceparent', () => {
  it('reads a valid header', () => {
    expect(parseTraceparent(VALID)).toEqual({
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
      sampled: true,
    })
    expect(parseTraceparent(VALID.replace(/01$/, '00'))?.sampled).toBe(false)
  })

  it('refuses every malformed form', () => {
    for (const bad of [
      null,
      undefined,
      '',
      'ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      '00-00000000000000000000000000000000-00f067aa0ba902b7-01',
      '00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01',
      '00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-01',
      `${VALID}-extra`,
      '00-4bf92f3577b34da6a3ce929d0e0e473-00f067aa0ba902b7-01',
      `00-${'a'.repeat(600)}`,
    ])
      expect(parseTraceparent(bad)).toBeUndefined()
    expect(
      parseTraceparent(`01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-future`),
    ).toBeDefined()
  })

  it('never throws and only returns well-formed ids (fuzzed)', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 700 }), (input) => {
        const parsed = parseTraceparent(input)
        if (parsed !== undefined) {
          expect(parsed.traceId).toMatch(/^[0-9a-f]{32}$/)
          expect(parsed.spanId).toMatch(/^[0-9a-f]{16}$/)
        }
      }),
      { numRuns: 500 },
    )
  })
})

describe('ids', () => {
  it('are hex of the right length and differ', () => {
    expect(newTraceId()).toMatch(/^[0-9a-f]{32}$/)
    expect(newSpanId()).toMatch(/^[0-9a-f]{16}$/)
    expect(newTraceId()).not.toBe(newTraceId())
  })
})

describe('shouldSample', () => {
  const parent = { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), sampled: false }
  it('follows the parent for parentbased samplers', () => {
    expect(shouldSample({ kind: 'parentbased_always_on', ratio: 1 }, parent.traceId, parent)).toBe(
      false,
    )
    expect(
      shouldSample({ kind: 'parentbased_always_off', ratio: 1 }, parent.traceId, {
        ...parent,
        sampled: true,
      }),
    ).toBe(true)
    expect(shouldSample({ kind: 'always_on', ratio: 1 }, parent.traceId, parent)).toBe(true)
  })
  it('handles on, off and ratio deterministically', () => {
    expect(shouldSample({ kind: 'always_off', ratio: 1 }, newTraceId(), undefined)).toBe(false)
    expect(
      shouldSample({ kind: 'parentbased_always_off', ratio: 1 }, newTraceId(), undefined),
    ).toBe(false)
    expect(shouldSample({ kind: 'traceidratio', ratio: 0 }, newTraceId(), undefined)).toBe(false)
    expect(shouldSample({ kind: 'traceidratio', ratio: 1 }, newTraceId(), undefined)).toBe(true)
    const id = `${'0'.repeat(18)}${'0'.repeat(13)}1`
    expect(shouldSample({ kind: 'parentbased_traceidratio', ratio: 0.5 }, id, undefined)).toBe(true)
    expect(
      shouldSample(
        { kind: 'traceidratio', ratio: 0.5 },
        `${'0'.repeat(18)}ffffffffffffff`,
        undefined,
      ),
    ).toBe(false)
    let kept = 0
    for (let i = 0; i < 2_000; i++)
      if (shouldSample({ kind: 'traceidratio', ratio: 0.25 }, newTraceId(), undefined)) kept++
    expect(kept).toBeGreaterThan(350)
    expect(kept).toBeLessThan(650)
  })
})
