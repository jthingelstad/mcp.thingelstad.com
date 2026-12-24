// Drives the router the way a browser and an MCP client do: request records
// in, replies out, with a cookie jar per browser. No sockets.
import crypto from 'node:crypto';
import { makeDispatch } from '../../src/app.mjs';
import { memoryStore } from '../../src/store.mjs';
import { parseCookies } from '../../src/http.mjs';
import { fakeLibrarian } from './fake-librarian.mjs';

export const ISSUER = 'https://mcp.thingelstad.com';

export function makeDeps(overrides = {}) {
  const sent = [];
  const deps = {
    store: memoryStore(),
    librarian: fakeLibrarian(),
    secrets: async () => ({ buttondown_api_key: 'test', turnstile_secret_key: 'test' }),
    turnstile: async () => ({ ok: true }),
    membership: async (email) =>
      email.startsWith('lapsed') ? 'unsubscribed' : email.startsWith('paid') ? 'premium' : 'active',
    sendCode: async (message) => sent.push(message),
    // Production answers a code request no sooner than a second; the tests do not wait.
    signinFloorMs: 0,
    fetchImpl: async () => {
      throw new Error('no network in tests');
    },
    ...overrides
  };
  deps.sent = sent;
  return deps;
}

export function makeClient(deps) {
  const dispatch = makeDispatch(deps);
  const jar = {};
  async function request(method, target, { headers = {}, body = '', form, json } = {}) {
    const url = new URL(target, ISSUER);
    const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    let text = body;
    if (form) {
      text = new URLSearchParams(form).toString();
      lower['content-type'] ||= 'application/x-www-form-urlencoded';
      lower.origin ??= ISSUER;
    }
    if (json !== undefined) {
      text = JSON.stringify(json);
      lower['content-type'] ||= 'application/json';
    }
    const cookieHeader = Object.entries(jar)
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
    if (cookieHeader) lower.cookie = cookieHeader;
    const reply = await dispatch({
      method,
      path: url.pathname,
      query: url.searchParams,
      rawQuery: url.search.slice(1),
      headers: lower,
      cookies: parseCookies(lower.cookie),
      body: text,
      requestId: crypto.randomUUID()
    });
    for (const cookie of reply.cookies || []) {
      const [pair, ...attributes] = cookie.split(';');
      const index = pair.indexOf('=');
      const name = pair.slice(0, index).trim();
      const value = pair.slice(index + 1).trim();
      const expired = attributes.some((a) => /max-age=0\b/i.test(a.trim())) || value === '';
      if (expired) delete jar[name];
      else jar[name] = value;
    }
    const headersOut = Object.fromEntries(Object.entries(reply.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
    const raw = reply.body ? String(reply.body) : '';
    let parsed;
    if (String(headersOut['content-type'] || '').includes('json') && raw) parsed = JSON.parse(raw);
    return { status: reply.status, headers: headersOut, text: raw, json: parsed, cookies: reply.cookies || [] };
  }
  return { request, jar };
}

export function pkce() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export function hiddenFlow(html) {
  return /name="flow" value="([^"]+)"/.exec(html)?.[1];
}

/** Registers a DCR client, signs in as email and returns tokens. */
export async function connect(
  deps,
  client,
  { email = 'reader@example.com', redirectUri = 'http://127.0.0.1:33418/callback' } = {}
) {
  const registered = await client.request('POST', '/register', {
    json: { client_name: 'Test Client', redirect_uris: [redirectUri], application_type: 'native' }
  });
  const clientId = registered.json.client_id;
  const { verifier, challenge } = pkce();
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'xyz',
    scope: 'archive:read',
    resource: `${ISSUER}/mcp`
  });
  let page = await client.request('GET', `/authorize?${query}`);
  let flow = hiddenFlow(page.text);
  if (/action="\/authorize\/email"/.test(page.text)) {
    page = await client.request('POST', '/authorize/email', { form: { flow, email } });
    flow = hiddenFlow(page.text) || flow;
    const code = deps.sent.at(-1).code;
    page = await client.request('POST', '/authorize/code', { form: { flow, code } });
  } else {
    page = await client.request('POST', '/authorize/allow', { form: { flow } });
  }
  const location = new URL(page.headers.location);
  const code = location.searchParams.get('code');
  const tokens = await client.request('POST', '/token', {
    form: {
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
      redirect_uri: redirectUri,
      code_verifier: verifier,
      resource: `${ISSUER}/mcp`
    },
    headers: { origin: undefined }
  });
  return { clientId, location, tokens: tokens.json, tokenReply: tokens };
}

export async function rpc(client, token, message, headers = {}) {
  return client.request('POST', '/mcp', {
    json: { jsonrpc: '2.0', ...message },
    headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream', ...headers }
  });
}
