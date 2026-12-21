import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { contentSecurityPolicy, effectiveRequestUrl, limiterKey } from './index'

describe('limiterKey', () => {
  it('keeps IPv4 addresses as-is', () => {
    expect(limiterKey('203.0.113.7')).toBe('203.0.113.7')
  })

  it('maps IPv4-mapped IPv6 addresses to the embedded IPv4 bucket', () => {
    expect(limiterKey('::ffff:203.0.113.7')).toBe('203.0.113.7')
    expect(limiterKey('::FFFF:198.51.100.2')).toBe('198.51.100.2')
  })

  it('groups IPv6 addresses by /64 so one network cannot rotate past the limit', () => {
    expect(limiterKey('2001:db8:abcd:12:1:2:3:4')).toBe('2001:db8:abcd:12::/64')
    expect(limiterKey('2001:db8:abcd:12:ffff::9')).toBe('2001:db8:abcd:12::/64')
    expect(limiterKey('2001:0DB8::1')).toBe('2001:db8:0:0::/64')
    expect(limiterKey('::1')).toBe('0:0:0:0::/64')
  })
})

describe('contentSecurityPolicy', () => {
  it('pins sockets to the serving host and forbids inline styles', () => {
    const csp = contentSecurityPolicy('https://airtext.example/room/AB12CD34')
    expect(csp).toContain("connect-src 'self' wss://airtext.example;")
    expect(csp).not.toMatch(/connect-src[^;]* wss: /)
    expect(csp).toContain("style-src 'self';")
    expect(csp).not.toContain("'unsafe-inline'")
  })

  it('uses ws: for plain-HTTP local dev', () => {
    expect(contentSecurityPolicy('http://localhost:8787/')).toContain('ws://localhost:8787')
  })

  it('pins CSP to the Host header the browser actually used (wrangler dev custom-domain route)', () => {
    const request = new Request('https://airtext.alkaiyali.com/', { headers: { Host: '127.0.0.1:8787' } })
    expect(effectiveRequestUrl(request)).toBe('https://127.0.0.1:8787/')
    const hostile = new Request('https://airtext.alkaiyali.com/', { headers: { Host: 'evil.example"; script-src *' } })
    expect(effectiveRequestUrl(hostile)).toBe('https://airtext.alkaiyali.com/')
  })
})

describe('static _headers rules', () => {
  it('replaces the document fallback CSP on /sw.js with a self-only policy', () => {
    // Service workers enforce CSP on their own script response; inheriting
    // default-src 'none' blocks every fetch/cache.addAll and breaks install.
    const headers = readFileSync('public/_headers', 'utf8')
    expect(headers).toMatch(/\/sw\.js[\s\S]*?! Content-Security-Policy[\s\S]*?Content-Security-Policy: default-src 'self'; connect-src 'self'/)
  })
})
