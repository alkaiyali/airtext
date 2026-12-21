import Room from './Room'
import Limiter from './Limiter'
import { LIMIT_KEY_HEADER } from './protocol'

interface Env {
  ASSETS: Fetcher
  ROOMS: DurableObjectNamespace
  LIMITER: DurableObjectNamespace
}

export { Room, Limiter }

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(self), clipboard-read=(self), clipboard-write=(self), geolocation=(), microphone=(), payment=(), usb=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  // HSTS is ignored over plain HTTP (local dev), honored over HTTPS (prod).
  'Strict-Transport-Security': 'max-age=63072000; includeSubDomains; preload',
}

/** Vite emits same-origin module scripts + external CSS; images may be
 * data:/blob: (camera/gallery). Sockets are pinned to this exact host rather
 * than any wss: endpoint, so injected script cannot ship data elsewhere
 * (older Safari does not treat 'self' as covering ws/wss). */
export function contentSecurityPolicy(requestUrl: string): string {
  const { host, protocol } = new URL(requestUrl)
  const socketOrigin = `${protocol === 'https:' ? 'wss:' : 'ws:'}//${host}`
  return (
    "default-src 'self'; script-src 'self'; style-src 'self'; " +
    `img-src 'self' data: blob:; media-src blob: data:; connect-src 'self' ${socketOrigin}; ` +
    "worker-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'self'; " +
    "form-action 'self'; frame-ancestors 'none'"
  )
}

/** Browser-facing URL: wrangler dev with a custom-domain route can report the
 * production host in request.url while the browser is on localhost. Use the
 * validated Host header when it differs, so CSP (and its socket origin) still
 * pins to the host actually serving the page. */
export function effectiveRequestUrl(request: Request): string {
  const url = new URL(request.url)
  const host = request.headers.get('Host')
  if (
    host &&
    host.toLowerCase() !== url.host.toLowerCase() &&
    /^(?:[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/.test(host)
  ) {
    url.host = host
  }
  return url.toString()
}

function withSecurityHeaders(response: Response, requestUrl: string): Response {
  const headers = new Headers(response.headers)
  // The Worker's values always win: _headers mirrors these for direct asset
  // serving, and a weaker mirror must never silently override the worker.
  // Exception: a stricter per-path CSP already on the response (the 404
  // document's `default-src 'none'`) is kept, never downgraded.
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    headers.set(name, value)
  }
  // A 404 document is the static link-only page: keep its stricter CSP when
  // the asset layer supplied one, or pin the strict policy ourselves. Key on
  // the response status, not the request path (a Worker error page can be a
  // 404 for any pathname).
  if (response.status === 404) {
    if (!headers.has('Content-Security-Policy')) {
      headers.set('Content-Security-Policy', "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'")
    }
  } else {
    headers.set('Content-Security-Policy', contentSecurityPolicy(requestUrl))
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}

/** Rate-limit key for a client address. IPv6 users typically control a whole
 * /64, so keying on the full address would let one network rotate past the
 * limit; IPv4 addresses are used as-is. */
export function limiterKey(ip: string): string {
  const lower = ip.toLowerCase()
  // Cloudflare normally returns IPv4 as a dotted quad, but if it ever presents
  // an IPv4-mapped IPv6 address, every mapped address would otherwise collapse
  // into the same 0:0:0:0::/64 bucket and exhaust one global room budget.
  // Handle every mapped spelling — dotted, hex-compressed, and expanded —
  // by reducing the last 32 bits to a dotted quad.
  const mapped = ipv4MappedAddress(lower)
  if (mapped) return mapped
  if (!lower.includes(':')) return lower
  const [head, tail = ''] = lower.split('::')
  const headGroups = head ? head.split(':') : []
  const tailGroups = lower.includes('::') && tail ? tail.split(':') : []
  const missing = Math.max(0, 8 - headGroups.length - tailGroups.length)
  const groups = [...headGroups, ...Array<string>(missing).fill('0'), ...tailGroups]
  return `${groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, '')).join(':')}::/64`
}

/** Dotted quad if `ip` is an IPv4-mapped IPv6 address (::ffff:a.b.c.d in
 * dotted, hex, or expanded form), else null. */
function ipv4MappedAddress(ip: string): string | null {
  const dotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip)
  if (dotted) {
    const octets = dotted[1].split('.').map(Number)
    return octets.every((octet) => octet >= 0 && octet <= 255) ? octets.join('.') : null
  }
  // Expand to eight groups, converting a dotted tail to two hex groups.
  const dottedTail = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip)
  let normalized = ip
  if (dottedTail) {
    const [a, b, c, d] = dottedTail.slice(1).map(Number)
    if (![a, b, c, d].every((octet) => octet <= 255)) return null
    const hi = ((a << 8) | b).toString(16)
    const lo = ((c << 8) | d).toString(16)
    normalized = `${ip.slice(0, dottedTail.index)}${hi}:${lo}`
  }
  const [head, tail = ''] = normalized.split('::')
  const headGroups = head ? head.split(':') : []
  const tailGroups = normalized.includes('::') && tail ? tail.split(':') : []
  if (headGroups.length + tailGroups.length > 8) return null
  const groups = [...headGroups, ...Array<string>(8 - headGroups.length - tailGroups.length).fill('0'), ...tailGroups]
  if (groups.length !== 8 || !groups.every((group) => /^[0-9a-f]{1,4}$/.test(group))) return null
  if (groups.slice(0, 5).some((group) => Number.parseInt(group, 16) !== 0)) return null
  if (Number.parseInt(groups[5], 16) !== 0xffff) return null
  const hi = Number.parseInt(groups[6], 16)
  const lo = Number.parseInt(groups[7], 16)
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`
}

function clientKey(request: Request): string {
  const ip = request.headers.get('CF-Connecting-IP') ?? ''
  // No address header: one bounded shared bucket, not a free pass.
  return ip ? limiterKey(ip) : 'unknown'
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await handleFetch(request, env)
    } catch (error) {
      // Details go to the Worker logs, never to the client.
      console.error('airtext error', error)
      return withSecurityHeaders(new Response('Something went wrong. Try again in a moment.', { status: 500 }), effectiveRequestUrl(request))
    }
  },
}

async function handleFetch(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url)
  const effectiveUrl = effectiveRequestUrl(request)
  const roomMatch = url.pathname.match(/^\/room\/([A-Z0-9]{8})$/i)
  if (roomMatch) {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return withSecurityHeaders(new Response('WebSocket upgrade required', { status: 426 }), effectiveUrl)
    }
    // The room decides whether this upgrade creates it (counted against the
    // network) or joins/reconnects to it (free), so it needs the network key.
    // Set it here, overwriting anything the client sent: the Room is only
    // reachable through this Worker.
    const headers = new Headers(request.headers)
    headers.set(LIMIT_KEY_HEADER, clientKey(request))
    const forwarded = new Request(request, { headers })
    const roomId = env.ROOMS.idFromName(roomMatch[1].toUpperCase())
    try {
      return await env.ROOMS.get(roomId).fetch(forwarded)
    } catch (error) {
      console.error('airtext room error', error)
      return withSecurityHeaders(new Response('Could not open the room. Try again in a moment.', { status: 500 }), effectiveUrl)
    }
  }

  return withSecurityHeaders(await env.ASSETS.fetch(request), effectiveUrl)
}
