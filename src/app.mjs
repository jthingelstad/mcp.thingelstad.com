// The router: every path this server answers, and the wiring of what the
// routes depend on (deps), so tests run the same router on a memory store
// and a fake Librarian.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PACKAGE_VERSION } from './config.mjs';
import { html, json, jsonBody, viewerAddress } from './http.mjs';
import { log } from './log.mjs';
import { sha256, underLimit } from './records.mjs';
import { accountPage, accountStep } from './account.mjs';
import { authorize, authorizeStep } from './oauth/authorize.mjs';
import { token } from './oauth/token.mjs';
import { ClientError, registerClient } from './oauth/clients.mjs';
import { authorizationServerMetadata, protectedResourceMetadata } from './oauth/metadata.mjs';
import { handleMcp } from './mcp/server.mjs';
import { connectPage, homePage, llmsTxt, notFoundPage, robots, serverCard, toolsPage } from './pages/site.mjs';

// The site/ folder: beside the bundle in dist/, one level up from src/.
const here = path.dirname(fileURLToPath(import.meta.url));
const SITE_DIR = [path.join(here, 'site'), path.join(here, '..', 'site')].find((dir) =>
  fs.existsSync(path.join(dir, 'site.css'))
);

const ASSET_TYPES = {
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8'
};
const ASSET_NAME = /^\/assets\/((?:fonts\/)?[a-z0-9-]+\.(?:css|svg|woff2|txt)|fonts\/OFL-[A-Za-z]+\.txt)$/;
const assetCache = new Map();

function asset(request) {
  const name = ASSET_NAME.exec(request.path)?.[1];
  if (!name || !SITE_DIR) return null;
  if (!assetCache.has(name)) {
    const file = path.join(SITE_DIR, name);
    assetCache.set(name, fs.existsSync(file) ? fs.readFileSync(file) : null);
  }
  const body = assetCache.get(name);
  if (!body) return null;
  return {
    status: 200,
    headers: {
      'content-type': ASSET_TYPES[path.extname(name)],
      'cache-control': 'public, max-age=86400',
      ...(name.endsWith('.woff2') ? { 'access-control-allow-origin': '*' } : {})
    },
    body
  };
}

const OPEN_CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers':
    'authorization, content-type, mcp-protocol-version, mcp-method, mcp-name, mcp-session-id, last-event-id',
  'access-control-expose-headers': 'www-authenticate, mcp-protocol-version',
  'access-control-max-age': '86400'
};

// Browser clients call these from their own origin; the rest are this
// site's own pages and forms.
function corsOpen(pathname) {
  return (
    pathname === '/mcp' ||
    pathname === '/token' ||
    pathname === '/register' ||
    pathname === '/mcp/server-card' ||
    pathname.startsWith('/.well-known/')
  );
}

function withCors(reply) {
  return { ...reply, headers: { ...OPEN_CORS, ...reply.headers } };
}

const METADATA_CACHE = { 'cache-control': 'public, max-age=3600' };

async function register(deps, request) {
  if (request.method !== 'POST') return json(405, { error: 'invalid_request' }, { allow: 'POST, OPTIONS' });
  const ip = viewerAddress(request);
  if (ip && !(await underLimit(deps.store, `register#ip#${sha256(ip)}`, 20, 3600))) {
    return json(429, { error: 'invalid_request', error_description: 'Too many registrations from here this hour.' });
  }
  if (!String(request.headers['content-type'] || '').includes('application/json')) {
    return json(400, { error: 'invalid_client_metadata', error_description: 'Send the client metadata as JSON.' });
  }
  try {
    const registered = await registerClient(deps.store, jsonBody(request));
    log('info', 'client_registered', { kind: 'dcr' });
    return json(201, registered, { 'cache-control': 'no-store' });
  } catch (error) {
    if (!(error instanceof ClientError)) throw error;
    return json(400, { error: 'invalid_client_metadata', error_description: error.message });
  }
}

async function health(deps, request) {
  const body = { ok: true, version: PACKAGE_VERSION };
  if (request.query.get('probe') === 'librarian') {
    try {
      const listed = await deps.librarian.list();
      body.librarian = { ok: true, version: listed.librarian_version, tools: listed.tools.length };
    } catch (error) {
      body.ok = false;
      body.librarian = { ok: false, reason: String(error?.message || 'unavailable').slice(0, 80) };
    }
  }
  return json(body.ok ? 200 : 503, body);
}

const STEP = /^\/(authorize|account)\/([a-z-]{2,20})$/;

/** The dispatch function the HTTP server calls with each request record. */
// Every response carries these, set here rather than in a CloudFront policy:
// no framing (the consent screen must never sit in another site's frame),
// HSTS, no sniffing, and a referrer that stops at the origin. No form-action:
// Chrome applies it to the redirect after the consent form, and a native
// client's callback may be a private-use scheme.
export const SECURITY_HEADERS = {
  'content-security-policy':
    "default-src 'self'; script-src 'self' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; img-src 'self' https://micro.blog https://*.micro.blog https://www.thingelstad.com data:; style-src 'self'; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
  'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'strict-transport-security': 'max-age=63072000'
};

export function makeDispatch(deps) {
  const route = makeRoute(deps);
  return async function dispatch(request) {
    const reply = await route(request);
    return { ...reply, headers: { ...reply.headers, ...SECURITY_HEADERS } };
  };
}

function makeRoute(deps) {
  return async function route(request) {
    const { method, path: pathname } = request;
    if (method === 'OPTIONS') {
      return corsOpen(pathname)
        ? withCors({ status: 204, body: '' })
        : { status: 204, headers: { allow: 'GET, POST' } };
    }
    const read = method === 'GET' || method === 'HEAD';

    if (pathname === '/mcp') return handleMcp(deps, request);
    if (pathname === '/token') {
      if (method !== 'POST') return withCors(json(405, { error: 'invalid_request' }, { allow: 'POST, OPTIONS' }));
      return withCors(await token(deps, request));
    }
    if (pathname === '/register') return withCors(await register(deps, request));

    if (read) {
      switch (pathname) {
        case '/':
          return homePage();
        case '/connect/':
          return connectPage();
        case '/tools/':
          return toolsPage(deps);
        case '/account/':
          return accountPage(deps, request);
        case '/authorize':
          return authorize(deps, request);
        case '/mcp/server-card':
          return serverCard();
        case '/robots.txt':
          return robots();
        case '/llms.txt':
          return llmsTxt();
        case '/health':
          return health(deps, request);
        case '/.well-known/oauth-authorization-server':
        case '/.well-known/openid-configuration':
          return withCors(json(200, authorizationServerMetadata(), METADATA_CACHE));
        case '/.well-known/oauth-protected-resource':
        case '/.well-known/oauth-protected-resource/mcp':
          return withCors(json(200, protectedResourceMetadata(), METADATA_CACHE));
        case '/.well-known/mcp/server-card.json':
        case '/.well-known/mcp.json':
          return serverCard();
        case '/connect':
        case '/tools':
        case '/account':
          return { status: 301, headers: { location: `${pathname}/`, 'cache-control': 'public, max-age=86400' } };
      }
      const file = asset(request);
      if (file) return file;
      return notFoundPage();
    }

    if (method === 'POST') {
      const step = STEP.exec(pathname);
      if (step?.[1] === 'authorize') return authorizeStep(deps, request, step[2]);
      if (step?.[1] === 'account') return accountStep(deps, request, step[2]);
    }
    return html(405, '<!doctype html><title>Not allowed</title><p>That method is not allowed here.</p>', {
      allow: 'GET, POST'
    });
  };
}
