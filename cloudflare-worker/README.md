# CardDAV CORS Proxy - Cloudflare Worker

A CORS proxy for **iCloud CardDAV only**. It lets the browser app talk to
`contacts.icloud.com` / `caldav.icloud.com`, which do not send CORS headers.
Other CardDAV servers (Baikal, Radicale, Nextcloud) are **not** supported by
this Worker — it rejects any non-iCloud target (SSRF protection).

Deployed at: `https://carddav-proxy.data4-9de.workers.dev`

## What it does

- Forwards `PROPFIND`, `REPORT`, `PUT`, `DELETE` etc. to iCloud
- Forwards the conditional headers `If-Match`, `If-None-Match`, `Prefer`
  so ETag-based optimistic concurrency works (a stale `If-Match` gets a
  real 412 from iCloud — see `ICLOUD_SYNC_REVIEW.md` IS-10)
- Enforces an exact-match origin allowlist (`ALLOWED_ORIGINS`, production only)
- Enforces an iCloud-only hostname allowlist over `https:`
- Requires an `Authorization` header (401 otherwise); the caller's own iCloud
  credentials are the only secret and are never stored or logged
- Allows only `GET, HEAD, PUT, DELETE, PROPFIND, REPORT, MKCOL, OPTIONS` (405 otherwise)
- Rejects request bodies over 1 MB (413)
- Strips upstream `Set-Cookie` and does not enable credentialed CORS
- Optional rate limits (429), each active when its binding exists in `wrangler.toml`:
  `RATE_LIMITER` (600/min per IP), `QUERY_RATE_LIMITER` (120/min per IP for
  PROPFIND/REPORT), `ACCOUNT_RATE_LIMITER` (300/min per iCloud account, keyed by
  a SHA-256 of the `Authorization` header)

## Security model — read this

The Worker has **no caller authentication**. The former static `X-Worker-Token`
was removed: it shipped in the public bundle and protected nothing. Origin
checks only constrain browsers, since `Origin` is a plain header for any other
client. The residual risk is a script using the Worker as an anonymous relay to
iCloud (e.g. credential stuffing). It is bounded by:

- SSRF allowlist (iCloud hosts only, https only, redirects rejected)
- Exact origin allowlist
- Per-IP, per-query and per-account rate limits (see above)
- Optionally a Cloudflare WAF rate-limiting rule on the Worker route

**Future option (TODO):** gate the Worker with Cloudflare Turnstile plus
short-lived HMAC-signed tokens. This needs a Turnstile site key (app) and secret
(Worker), and adds `challenges.cloudflare.com` to the app CSP. Do this if
Cloudflare analytics show relay abuse.

After deploying this version, delete the obsolete secret:
`wrangler secret delete WORKER_TOKEN`.

## Deploy

```bash
cd cloudflare-worker
npm install            # first time only
wrangler login         # first time only

# Deploy the Worker code:
node_modules/.bin/wrangler deploy
```

## Configuration

`wrangler.toml`:

- `ALLOWED_ORIGINS` — comma-separated list of exact origins (source of truth;
  the Worker falls back to the production origins if unset). Localhost origins
  live only in `[env.dev.vars]`; run `wrangler dev --env dev` for local work.

Removed/dead config (do not re-add): `ALLOWED_CARDDAV_SERVERS` was never
read by the Worker — the host allowlist is hardcoded in
`carddav-proxy.js` (`ALLOWED_ICLOUD_HOSTNAMES`).

## Testing

```bash
# CORS preflight
curl -X OPTIONS "https://carddav-proxy.data4-9de.workers.dev/" \
  -H "Origin: https://e2econtacts.org" \
  -H "Access-Control-Request-Method: PROPFIND" -v

# Verify conditional headers survive the hop (expect 412 from iCloud on a stale If-Match)
curl "https://carddav-proxy.data4-9de.workers.dev/?target=https%3A%2F%2Fcontacts.icloud.com%2F" \
  -X PUT \
  -H "Origin: https://e2econtacts.org" \
  -H "Authorization: Basic <base64 user:app-password>" \
  -H "If-Match: \"stale-etag\"" \
  -H "Content-Type: text/vcard" \
  --data "BEGIN:VCARD" -v
```

The automated check is `tests/worker/carddav-proxy.test.js` (jest).

## Troubleshooting

- **"Forbidden" (403)** — `Origin` is not an exact match in `ALLOWED_ORIGINS`.
- **"Authorization required" (401)** — request had no `Authorization` header.
- **"Too many requests" (429)** — a rate limit binding denied the request.
- **"Invalid target URL" (403)** — target is not an iCloud hostname.
