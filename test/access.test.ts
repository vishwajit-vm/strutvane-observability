/**
 * Endpoint access in isolation: bearer matching (constant-time, header only), permissionGate
 * (exact grants, platform actors), and the hidden-by-default endpoint.
 */
import { describe, expect, it } from 'vitest'
import { bearerMatches, MIN_TOKEN_LENGTH, permissionGate } from '../src/access.ts'
import { createMetricsEndpoint } from '../src/endpoint.ts'
import { ACTORS, permissionsFor } from './helpers/app.ts'

const TOKEN = '0123456789abcdef'.repeat(3)

describe('bearerMatches', () => {
  it('matches only the exact token in a Bearer header', () => {
    expect(bearerMatches(`Bearer ${TOKEN}`, TOKEN)).toBe(true)
    expect(bearerMatches(`bearer   ${TOKEN} `, TOKEN)).toBe(true)
    for (const header of [
      null,
      '',
      TOKEN,
      `Basic ${TOKEN}`,
      `Bearer ${TOKEN}x`,
      `Bearer ${TOKEN} extra`,
      `Bearer ${'x'.repeat(2_000)}`,
    ])
      expect(bearerMatches(header, TOKEN)).toBe(false)
  })
  it('never admits with a token shorter than the minimum', () => {
    const short = 'x'.repeat(MIN_TOKEN_LENGTH - 1)
    expect(bearerMatches(`Bearer ${short}`, short)).toBe(false)
  })
})

describe('permissionGate', () => {
  const permissions = permissionsFor({
    'ops-1': ['observability.view'],
    'ops-2': ['*'],
    'a-1': ['observability.view'],
  })
  it('admits exact platform grants only', async () => {
    const gate = permissionGate()
    expect(await gate({ actor: ACTORS.operator, permissions })).toBe(true)
    expect(await gate({ actor: ACTORS.other, permissions })).toBe(false)
    expect(await gate({ actor: ACTORS.tenantAdmin, permissions })).toBe(false)
    expect(await gate({ actor: null, permissions })).toBe(false)
    expect(await gate({ actor: ACTORS.operator, permissions: undefined })).toBe(false)
    expect(
      await permissionGate({ permission: 'ops.metrics' })({ actor: ACTORS.operator, permissions }),
    ).toBe(false)
  })
})

describe('createMetricsEndpoint', () => {
  it('is hidden without token or gate, and matches its exact path only', async () => {
    const endpoint = createMetricsEndpoint({
      path: '/m',
      token: undefined,
      gate: () => undefined,
      collect: () => [],
      onGateError: () => undefined,
    })
    expect(endpoint.matches(new Request('http://x/m'))).toBe(true)
    expect(endpoint.matches(new Request('http://x/m/'))).toBe(false)
    expect(endpoint.matches(new Request('http://x/mm'))).toBe(false)
    expect(
      await endpoint.serve(new Request('http://x/m'), { actor: null, permissions: undefined }),
    ).toBeUndefined()
  })

  it('treats a gate returning non-true as a denial', async () => {
    const endpoint = createMetricsEndpoint({
      path: '/m',
      token: TOKEN,
      gate: () => () => 'yes' as unknown as boolean,
      collect: () => [],
      onGateError: () => undefined,
    })
    expect(
      await endpoint.serve(new Request('http://x/m'), {
        actor: ACTORS.operator,
        permissions: undefined,
      }),
    ).toBeUndefined()
    const ok = await endpoint.serve(
      new Request('http://x/m', { headers: { authorization: `Bearer ${TOKEN}` } }),
      {
        actor: null,
        permissions: undefined,
      },
    )
    expect(ok?.status).toBe(200)
    expect(await ok?.text()).toBe('')
  })
})
