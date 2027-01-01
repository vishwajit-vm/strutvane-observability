/**
 * Endpoint access in isolation: bearer matching (constant-time, header only), permissionGate
 * (exact grants, platform actors), and the hidden-by-default endpoint.
 */
import type { PermissionProvider } from '@strutvane/framework/contracts'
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

/**
 * `@strutvane/auth`'s role-map semantics (its `policy/roles.ts`): `*` and `*.<action>` reach every
 * resource except those in `wildcardExclude`, which only exact grants reach; `<resource>.*`
 * reaches that resource's actions. Every question asked is recorded.
 */
function authRoles(patterns: readonly string[], excluded: readonly string[] = []) {
  const asked: string[] = []
  const provider: PermissionProvider = {
    async can(_actor, permission) {
      asked.push(permission)
      const [resource = '', action = ''] = permission.split('.')
      const allowed = patterns.some((pattern) => {
        const [r, a] = pattern === '*' ? ['*', '*'] : pattern.split('.')
        if (a !== '*' && a !== action) return false
        return r === '*' ? !excluded.includes(resource) : r === resource
      })
      return { allowed, reason: allowed ? 'allow:test' : 'default-deny' }
    },
    async filterFor() {
      throw new Error('not used by observability')
    },
  }
  return { provider, asked }
}

describe('permissionGate and wildcards (observability#29)', () => {
  const admit = (patterns: readonly string[], excluded: readonly string[] = []) =>
    permissionGate()({
      actor: ACTORS.operator,
      permissions: authRoles(patterns, excluded).provider,
    })

  it('admits an admin holding * when observability is excluded from wildcards and granted by name', async () => {
    expect(await admit(['*', 'observability.view'], ['observability'])).toBe(true)
  })

  it('admits an exact grant, with or without other exact grants', async () => {
    expect(await admit(['observability.view'])).toBe(true)
    expect(await admit(['observability.view', 'posts.view', 'posts.update'])).toBe(true)
  })

  it.each([
    [
      '* with observability not excluded (the grant may come from *)',
      ['*', 'observability.view'],
      [],
    ],
    ['* alone', ['*'], []],
    ['*.view with observability not excluded', ['*.view'], []],
    [
      '*.view and an exact grant (they can not be told apart)',
      ['*.view', 'observability.view'],
      [],
    ],
    ['observability.* (a resource wildcard)', ['observability.*'], []],
    ['* excluded, observability not granted by name', ['*'], ['observability']],
    ['*.view excluded, observability not granted by name', ['*.view'], ['observability']],
    ['another exact grant only', ['observability.export'], []],
    ['nothing', [], []],
  ] as const)('refuses %s', async (_name, patterns, excluded) => {
    expect(await admit(patterns, excluded)).toBe(false)
  })

  it('still refuses tenant actors and anonymous callers holding *', async () => {
    const { provider } = authRoles(['*', 'observability.view'], ['observability'])
    const gate = permissionGate()
    expect(await gate({ actor: ACTORS.tenantAdmin, permissions: provider })).toBe(false)
    expect(await gate({ actor: null, permissions: provider })).toBe(false)
  })

  it('asks an exact grant three questions, with probe names fixed per gate', async () => {
    const gate = permissionGate()
    const first = authRoles(['observability.view'])
    const second = authRoles(['observability.view'])
    await gate({ actor: ACTORS.operator, permissions: first.provider })
    await gate({ actor: ACTORS.operator, permissions: second.provider })
    expect(first.asked).toHaveLength(3)
    expect(second.asked).toEqual(first.asked)
    expect(first.asked[0]).toBe('observability.view')
    // Probes are names nobody can have been granted: a random word, never the real permission.
    expect(first.asked.slice(1).every((p) => /zprobe[0-9a-f]{16}/.test(p))).toBe(true)
    // Another gate draws other names.
    const other = authRoles(['observability.view'])
    await permissionGate()({ actor: ACTORS.operator, permissions: other.provider })
    expect(other.asked.slice(1)).not.toEqual(first.asked.slice(1))
  })

  it('honours a custom permission the same way', async () => {
    const gate = permissionGate({ permission: 'ops.metrics' })
    const { provider } = authRoles(['*', 'ops.metrics'], ['ops'])
    expect(await gate({ actor: ACTORS.operator, permissions: provider })).toBe(true)
    const open = authRoles(['*', 'ops.metrics'])
    expect(await gate({ actor: ACTORS.operator, permissions: open.provider })).toBe(false)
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
