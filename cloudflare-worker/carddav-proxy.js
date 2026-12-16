// Cloudflare Worker for CardDAV CORS Proxy
// Deploy this at: https://carddav-proxy.data4-9de.workers.dev

// Fallback allowed origins (production only). The list comes from the
// ALLOWED_ORIGINS var in wrangler.toml, which overrides this. Localhost
// origins belong only in the dev environment (`wrangler dev --env dev`).
//
// TODO(security, option A): the Worker has no caller authentication — a
// non-browser client can fake Origin and use it as a relay to iCloud. If abuse
// shows up in Cloudflare analytics, gate it with Cloudflare Turnstile: the
// browser solves a challenge, the Worker verifies it (siteverify) and issues a
// short-lived HMAC-signed token bound to the origin, and proxied requests must
// carry that token. This needs a Turnstile site key (app) + secret (Worker) and
// adds challenges.cloudflare.com to the app CSP. The old static X-Worker-Token
// was removed because it shipped in the public bundle and protected nothing.
const DEFAULT_ALLOWED_ORIGINS = [
  'https://e2econtacts.org',
  'https://www.e2econtacts.org',
]

// Allowed iCloud CardDAV hostnames (exact hostname match only — prevents SSRF)
const ALLOWED_ICLOUD_HOSTNAMES = [
  'contacts.icloud.com',
  'caldav.icloud.com',
]

// Only the verbs CardDAV needs; anything else is rejected before proxying
const ALLOWED_METHODS = ['GET', 'HEAD', 'PUT', 'DELETE', 'PROPFIND', 'REPORT', 'MKCOL', 'OPTIONS']

// vCards and REPORT/PROPFIND bodies are small; cap request bodies to bound relay abuse
const MAX_BODY_BYTES = 1024 * 1024

addEventListener('fetch', event => {
  event.respondWith(handleRequest(event.request))
})

async function handleRequest(request) {
  const origin = request.headers.get('Origin')

  // Reject requests from unknown origins (CORS enforcement)
  if (!isAllowedOrigin(origin)) {
    return new Response('Forbidden', { status: 403 })
  }

  // Handle CORS preflight
  if (request.method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: getCORSHeaders(origin)
    })
  }

  if (!ALLOWED_METHODS.includes(request.method)) {
    return new Response('Method not allowed', {
      status: 405,
      headers: getCORSHeaders(origin)
    })
  }

  const contentLength = parseInt(request.headers.get('Content-Length') || '0', 10)
  if (contentLength > MAX_BODY_BYTES) {
    return new Response('Request body too large', {
      status: 413,
      headers: getCORSHeaders(origin)
    })
  }

  // Every proxied request must carry the user's iCloud credentials. Requests
  // without them cannot succeed upstream, so reject them before spending quota.
  const authorization = request.headers.get('Authorization')
  if (!authorization) {
    return new Response('Authorization required', {
      status: 401,
      headers: getCORSHeaders(origin)
    })
  }

  // Optional rate limits. Each is active only when the matching binding is
  // configured in wrangler.toml; otherwise it is skipped.
  const clientIp = request.headers.get('CF-Connecting-IP') || 'unknown'
  const limits = [['RATE_LIMITER', clientIp]]
  if (request.method === 'PROPFIND' || request.method === 'REPORT') {
    limits.push(['QUERY_RATE_LIMITER', clientIp])
  }
  // Per-account limit: stops one iCloud account being hammered (credential
  // stuffing) through many IPs. Keyed by a hash so the credential is never a key.
  limits.push(['ACCOUNT_RATE_LIMITER', () => hashKey(authorization)])

  for (const [bindingName, key] of limits) {
    const limiter = getBinding(bindingName)
    if (!limiter) continue
    const { success } = await limiter.limit({ key: typeof key === 'function' ? await key() : key })
    if (!success) {
      return new Response('Too many requests', {
        status: 429,
        headers: { ...getCORSHeaders(origin), 'Retry-After': '60' }
      })
    }
  }

  // Get target URL from query parameter
  const url = new URL(request.url)
  const targetUrl = url.searchParams.get('target')

  if (!targetUrl) {
    return new Response('Missing target parameter', {
      status: 400,
      headers: getCORSHeaders(origin)
    })
  }

  // Validate target hostname is an allowed iCloud host (prevents SSRF)
  let parsedTarget
  try {
    parsedTarget = new URL(targetUrl)
  } catch {
    return new Response('Invalid target URL', {
      status: 400,
      headers: getCORSHeaders(origin)
    })
  }

  if (parsedTarget.protocol !== 'https:' || !ALLOWED_ICLOUD_HOSTNAMES.includes(parsedTarget.hostname)) {
    return new Response('Invalid target URL', {
      status: 403,
      headers: getCORSHeaders(origin)
    })
  }

  // Strip newlines from forwarded credential header to prevent header injection
  const safeAuth = authorization.replace(/[\r\n]/g, '')

  try {
    // Forward conditional (ETag) headers so iCloud can enforce optimistic
    // concurrency. Without If-Match, every PUT/DELETE is unconditional and
    // remote edits are silently overwritten (see ICLOUD_SYNC_REVIEW IS-10).
    const headers = {
      'Authorization': safeAuth,
      'Content-Type': request.headers.get('Content-Type') || 'application/xml; charset=utf-8',
      'Depth': request.headers.get('Depth') || '0',
      'User-Agent': 'CardDAV-Client/1.0',
      'Accept': '*/*'
    }
    for (const header of ['If-Match', 'If-None-Match', 'Prefer']) {
      const value = request.headers.get(header)
      if (value) {
        headers[header] = value.replace(/[\r\n]/g, '')
      }
    }

    const hasBody = request.method !== 'GET' && request.method !== 'HEAD'
    const body = hasBody ? await request.text() : undefined

    // Content-Length can be absent or wrong (chunked), so re-check the real size
    if (body !== undefined && body.length > MAX_BODY_BYTES) {
      return new Response('Request body too large', {
        status: 413,
        headers: getCORSHeaders(origin)
      })
    }

    // Forward request to target
    const targetRequest = new Request(parsedTarget, {
      method: request.method,
      headers,
      body,
      redirect: 'manual'
    })

    const response = await fetch(targetRequest)

    // Reject all redirects to prevent escaping the hostname allowlist
    if (response.status >= 300 && response.status < 400) {
      return new Response('Redirects not allowed', {
        status: 403,
        headers: getCORSHeaders(origin)
      })
    }

    // Return response with CORS headers
    const responseHeaders = new Headers(response.headers)
    // Never relay upstream cookies to the app origin
    responseHeaders.delete('Set-Cookie')
    responseHeaders.delete('Set-Cookie2')
    const corsHeaders = getCORSHeaders(origin)

    for (const [key, value] of Object.entries(corsHeaders)) {
      responseHeaders.set(key, value)
    }

    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: responseHeaders
    })
  } catch (error) {
    // Log internally; return a generic message to avoid leaking server details
    console.error('Proxy error:', error.message)
    return new Response('Proxy request failed', {
      status: 500,
      headers: getCORSHeaders(origin)
    })
  }
}

function getBinding(name) {
  switch (name) {
    case 'RATE_LIMITER': return typeof RATE_LIMITER !== 'undefined' ? RATE_LIMITER : null
    case 'QUERY_RATE_LIMITER': return typeof QUERY_RATE_LIMITER !== 'undefined' ? QUERY_RATE_LIMITER : null
    case 'ACCOUNT_RATE_LIMITER': return typeof ACCOUNT_RATE_LIMITER !== 'undefined' ? ACCOUNT_RATE_LIMITER : null
    default: return null
  }
}

async function hashKey(value) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')
}

function getAllowedOrigins() {
  // Production list comes from the ALLOWED_ORIGINS var in wrangler.toml.
  // Accept a comma-separated string or an array; fall back to built-in defaults.
  if (typeof ALLOWED_ORIGINS !== 'undefined' && ALLOWED_ORIGINS) {
    return typeof ALLOWED_ORIGINS === 'string'
      ? ALLOWED_ORIGINS.split(',').map(s => s.trim()).filter(Boolean)
      : ALLOWED_ORIGINS
  }
  return DEFAULT_ALLOWED_ORIGINS
}

// Exact origin match: the header must be a bare, canonical origin that appears
// verbatim in the allowlist (no prefix matching, no paths).
function isAllowedOrigin(origin) {
  if (!origin) return false
  let parsed
  try {
    parsed = new URL(origin)
  } catch {
    return false
  }
  if (parsed.origin !== origin) return false
  return getAllowedOrigins().includes(origin)
}

function getCORSHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Vary': 'Origin',
    'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, DELETE, OPTIONS, PROPFIND, REPORT',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, Depth, If-Match, If-None-Match, Prefer',
    'Access-Control-Expose-Headers': 'ETag, Content-Type, DAV, Location',
    'Access-Control-Max-Age': '86400'
  }
}
