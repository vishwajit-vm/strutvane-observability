/**
 * Span and metric attributes: closed label sets, no secrets, no bindings, header refuse-list.
 */
import type { QueueEvent } from '@strutvane/framework/queue'
import { describe, expect, it } from 'vitest'
import { createRedactor } from '../src/redact.ts'
import {
  dbMetricAttributes,
  dbSpanAttributes,
  headerAllowList,
  httpMetricAttributes,
  httpSpanAttributes,
  httpSpanName,
  jobMetricAttributes,
  jobSpanAttributes,
  normaliseMethod,
  sqlOperation,
  stripLiterals,
} from '../src/spans.ts'

const redactor = createRedactor({ extraKeys: ['email'] })

describe('HTTP attributes', () => {
  it('normalises methods into a closed set', () => {
    expect(normaliseMethod('get')).toBe('GET')
    expect(normaliseMethod('PURGE')).toBe('_OTHER')
    expect(httpSpanName('GET', undefined)).toBe('GET')
  })

  it('keeps the route template, never the path or query, and refuses credential headers', () => {
    const request = new Request('https://shop.test/reset/abc123token?token=zzz', {
      headers: {
        'user-agent': 'ua Bearer abcdefghijkl',
        authorization: 'Bearer x',
        'x-team': 'ops',
      },
    })
    const facts = { request, status: 502, route: '/reset/{token}', requestId: 'req-1' }
    const headers = headerAllowList(['User-Agent', 'Authorization', 'Cookie', ' x-team ', ''])
    expect(headers).toEqual(['user-agent', 'x-team'])
    const attrs = httpSpanAttributes(facts, redactor, headers)
    expect(attrs).toMatchObject({
      'http.request.method': 'GET',
      'http.route': '/reset/{token}',
      'http.response.status_code': 502,
      'url.scheme': 'https',
      'error.type': '502',
      'strutvane.request_id': 'req-1',
      'http.request.header.x-team': 'ops',
    })
    expect(JSON.stringify(attrs)).not.toContain('abc123token')
    expect(JSON.stringify(attrs)).not.toContain('zzz')
    expect(JSON.stringify(attrs)).not.toContain('abcdefghijkl')
    expect(httpMetricAttributes({ ...facts, route: undefined }, redactor)).not.toHaveProperty(
      'http.route',
    )
  })
})

describe('SQL attributes', () => {
  it('strips literals, keeps no bindings, and labels the operation', () => {
    const event = {
      sql: "SELECT *\n FROM users WHERE name = $1 AND note = 'password=hunter2' AND x = E'a''b'",
      params: ['a@b.c'],
      durationMs: 3,
      // Required by framework 0.7 (RFC-0042 O1); extra fields on a variable also suit 0.5/0.6.
      startedAt: 0,
      connection: 'default',
    }
    const attrs = dbSpanAttributes(event, 'postgres', redactor)
    expect(attrs['db.query.text']).toBe(
      'SELECT * FROM users WHERE name = $1 AND note = ? AND x = ?',
    )
    expect(attrs['db.system.name']).toBe('postgresql')
    expect(attrs['strutvane.db.bindings']).toBe(1)
    expect(JSON.stringify(attrs)).not.toContain('a@b.c')
    expect(dbMetricAttributes(event, 'weird')['db.system.name']).toBe('other_sql')
    expect(stripLiterals("x = 'unterminated secret")).toBe('x = ?')
  })

  it('labels operations from an allow-list only', () => {
    expect(sqlOperation('  ( select 1')).toBe('SELECT')
    expect(sqlOperation('insert into t')).toBe('INSERT')
    expect(sqlOperation('DROP DATABASE x')).toBe('DROP')
    expect(sqlOperation('secretkeyword stuff')).toBe('OTHER')
    expect(sqlOperation('')).toBe('OTHER')
  })
})

describe('job attributes', () => {
  it('redacts names, codes and ids, and labels by queue, job and event', () => {
    const event: QueueEvent = {
      type: 'queue.job.failed',
      at: 10,
      connection: 'database',
      queue: 'mail',
      job: 'send-invoice',
      jobId: 'j-1',
      attempt: 2,
      durationMs: 5,
      errorCode: 'smtp failed password=hunter2',
    }
    expect(jobMetricAttributes(event, redactor)).toEqual({
      'messaging.system': 'strutvane',
      'messaging.destination.name': 'mail',
      'strutvane.job.name': 'send-invoice',
      'strutvane.job.event': 'failed',
    })
    const attrs = jobSpanAttributes(event, redactor)
    expect(attrs['strutvane.job.attempt']).toBe(2)
    expect(attrs['messaging.message.id']).toBe('j-1')
    expect(String(attrs['error.type'])).not.toContain('hunter2')
    const bare = jobSpanAttributes(
      { type: 'queue.job.processed', at: 1, connection: 'sync' },
      redactor,
    )
    expect(bare).toMatchObject({
      'messaging.destination.name': 'default',
      'strutvane.job.name': 'unknown',
    })
    expect(bare).not.toHaveProperty('error.type')
  })
})

describe('redactor', () => {
  it('hides secrets in free text and sensitive keys', () => {
    const text = redactor.text(
      'Bearer abc.def.ghi https://u:pw@h/x token=t1 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig email: a@b.c', // trufflehog:ignore
    )
    for (const secret of ['abc.def.ghi', 'pw@', 't1', 'eyJzdWIiOiIxIn0', 'a@b.c'])
      expect(text).not.toContain(secret)
    expect(redactor.value({ password: 'x', nested: { apiKey: 'y' }, ok: 1 })).toEqual({
      password: '[REDACTED]',
      nested: { apiKey: '[REDACTED]' },
      ok: 1,
    })
    expect(redactor.text('a'.repeat(5_000), 10)).toMatch(/\(5000 characters\)$/)
  })
})
