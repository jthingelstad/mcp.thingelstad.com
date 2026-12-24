// The Web Function's HTTP server. A native request becomes a small request
// record the routes read; a route answers with { status, headers, body,
// cookies }. No API Gateway event, no Lambda adapter.
import crypto from 'node:crypto';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { serve } from '@hono/node-server';
import { log, errorName } from './log.mjs';

export function parseCookies(header = '') {
  const cookies = {};
  for (const part of String(header).split(';')) {
    const index = part.indexOf('=');
    if (index < 1) continue;
    const name = part.slice(0, index).trim();
    if (!(name in cookies)) cookies[name] = part.slice(index + 1).trim();
  }
  return cookies;
}

/** The request record for a fetch Request. */
export async function requestRecord(raw) {
  const url = new URL(raw.url);
  const headers = {};
  for (const [name, value] of raw.headers) headers[name.toLowerCase()] = value;
  return {
    method: raw.method,
    path: url.pathname,
    query: url.searchParams,
    rawQuery: url.search.slice(1),
    headers,
    cookies: parseCookies(headers.cookie),
    body: ['GET', 'HEAD'].includes(raw.method) ? '' : await raw.text(),
    requestId: crypto.randomUUID()
  };
}

export function toResponse(request, reply) {
  const headers = new Headers(reply.headers || {});
  // Nothing private is cached unless a route says it may be.
  if (!headers.has('cache-control')) headers.set('cache-control', 'no-store');
  for (const cookie of reply.cookies || []) headers.append('set-cookie', cookie);
  const empty = request.method === 'HEAD' || [204, 304].includes(reply.status);
  return new Response(empty ? null : (reply.body ?? ''), { status: reply.status || 200, headers });
}

// Every response carries these, set at the HTTP boundary (errors and the
// body limit's 413 included) rather than in a CloudFront policy:
// no framing (the consent screen must never sit in another site's frame),
// HSTS, no sniffing, and a referrer that stops at the origin. No form-action:
// Chrome applies it to the redirect after the consent form, and a native
// client's callback may be a private-use scheme.
export const SECURITY_HEADERS = {
  'content-security-policy':
    "default-src 'self'; script-src 'self' https://challenges.cloudflare.com https://tinylytics.app; frame-src https://challenges.cloudflare.com; img-src 'self' https://micro.blog https://*.micro.blog https://www.thingelstad.com data:; style-src 'self'; font-src 'self'; connect-src 'self' https://tinylytics.app; frame-ancestors 'none'; base-uri 'none'",
  'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'strict-transport-security': 'max-age=63072000'
};

function secure(headers) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
}

export function makeApp(dispatch) {
  const app = new Hono();
  // First, so it wraps everything after it: routes, the body limit, errors.
  app.use('*', async (c, next) => {
    await next();
    secure(c.res.headers);
  });
  // Answer 413 here: the default throws, and onError would make it a 500.
  app.use(
    '*',
    bodyLimit({
      maxSize: 1024 * 1024,
      onError: (c) => {
        c.header('cache-control', 'no-store');
        return c.json({ error: 'too_large' }, 413);
      }
    })
  );
  app.all('*', async (c) => {
    const start = Date.now();
    const request = await requestRecord(c.req.raw);
    let reply;
    try {
      reply = await dispatch(request);
    } finally {
      log('info', 'http_request', {
        method: request.method,
        // The path, never the query: /authorize carries state and challenges.
        path: request.path.slice(0, 120),
        status: reply?.status ?? 500,
        ms: Date.now() - start,
        request_id: request.requestId
      });
    }
    return toResponse(request, reply);
  });
  app.onError((error, c) => {
    log('error', 'http_error', { error_type: errorName(error) });
    c.header('cache-control', 'no-store');
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) c.header(name, value);
    return c.json({ error: 'unavailable' }, 500);
  });
  return app;
}

export function listen(app) {
  const endpoint = process.env.AWS_LAMBDA_HTTP_ENDPOINT;
  const address = endpoint
    ? new URL(endpoint.includes('://') ? endpoint : `http://${endpoint}`)
    : new URL(`http://127.0.0.1:${process.env.PORT || 4320}`);
  const server = serve({ fetch: app.fetch, hostname: address.hostname, port: Number(address.port || 80) });
  server.on('listening', () => log('info', 'http_listening', {}));
  process.once('SIGTERM', () => {
    // A Web Function allows about a second to drain.
    server.close();
    setTimeout(() => {
      server.closeAllConnections?.();
      process.exit(0);
    }, 800).unref();
  });
  return server;
}

// Reply helpers.
export function json(status, payload, headers = {}) {
  return { status, headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(payload) };
}

export function html(status, body, headers = {}) {
  return { status, headers: { 'content-type': 'text/html; charset=utf-8', ...headers }, body };
}

export function redirect(location, cookies = []) {
  return { status: 303, headers: { location }, body: '', cookies };
}

/** The viewer's address, from the header CloudFront sets (ip:port). */
export function viewerAddress(request) {
  const value = String(request.headers['cloudfront-viewer-address'] || '');
  if (!value) return '';
  if (value.startsWith('[')) return value.slice(1, value.indexOf(']'));
  const index = value.lastIndexOf(':');
  return index > 0 ? value.slice(0, index) : value;
}

/**
 * The network an address is on, which is what the sign-in limits count: the
 * IPv4 address, or the IPv6 /64, written out in full first so that one network
 * has one name however its zeros were shortened.
 */
export function network(ip) {
  if (!ip.includes(':')) return ip;
  const [head, tail] = ip.toLowerCase().split('%')[0].split('::');
  const front = head ? head.split(':') : [];
  const back = tail ? tail.split(':') : [];
  // An IPv4 tail (::ffff:192.0.2.7) stands for two groups.
  const backLength = back.length + (back.at(-1)?.includes('.') ? 1 : 0);
  const groups =
    tail === undefined ? front : [...front, ...Array(Math.max(0, 8 - front.length - backLength)).fill('0'), ...back];
  const first = groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, ''));
  while (first.length < 4) first.push('0');
  return `${first.join(':')}::/64`;
}

export function formBody(request) {
  return new URLSearchParams(request.body || '');
}

export function jsonBody(request) {
  try {
    return JSON.parse(request.body || 'null');
  } catch {
    return undefined;
  }
}

/** A form post from one of this site's own pages (Origin, or Referer when a browser sends no Origin). */
export function sameOrigin(request, issuer) {
  const origin = request.headers.origin;
  if (origin) return origin === issuer;
  const referer = request.headers.referer || '';
  return referer === issuer || referer.startsWith(`${issuer}/`);
}
