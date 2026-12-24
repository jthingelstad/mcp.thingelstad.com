// Who may ask for a token. Two ways in, as MCP authorization (2025-11-25 and
// later) asks:
//   - Client ID Metadata Documents: the client_id is an https URL serving the
//     client's own metadata (claude.ai, ChatGPT and others). Fetched, checked,
//     kept a day.
//   - Dynamic Client Registration (RFC 7591), for clients that have no such
//     document. Public clients only: no secret is issued or accepted.
import { readBounded } from '../bounded.mjs';
import { UNUSED_CLIENT_SECONDS } from '../config.mjs';
import { nowSeconds, randomToken, sha256 } from '../records.mjs';
import { ConditionFailed } from '../store.mjs';

export class ClientError extends Error {}

const CIMD_TTL = 86400;
const MAX_DOCUMENT_BYTES = 16 * 1024;
// Schemes no client receives a code at: the browser or the operating system
// answers them itself (runs script, shows a file, starts a call, a message, a
// download, an install or a settings pane). A native client's own scheme
// (cursor://, com.example.app:/) cannot be listed ahead of time (RFC 8252
// 7.1), so this is a refusal list, not an allow list. new URL() lowercases
// the scheme, so each entry is lowercase and ends with the colon.
const BLOCKED_SCHEMES = new Set(
  [
    // Script and documents the browser makes up itself.
    'javascript',
    'vbscript',
    'livescript',
    'mocha',
    'data',
    'blob',
    'about',
    'view-source',
    'filesystem',
    'file',
    'jar',
    'resource',
    'chrome',
    'chrome-extension',
    'moz-extension',
    'safari-extension',
    'safari-web-extension',
    'cid',
    'mid',
    'urn',
    'tag',
    // Other network protocols.
    'ftp',
    'ftps',
    'sftp',
    'tftp',
    'ws',
    'wss',
    'gopher',
    'ldap',
    'ldaps',
    'smb',
    'nfs',
    'afp',
    'ssh',
    'telnet',
    'rtsp',
    'rtmp',
    'news',
    'nntp',
    'irc',
    'ircs',
    'webcal',
    'feed',
    'magnet',
    'dict',
    'imap',
    'pop',
    'smtp',
    // Mail, calls and messages.
    'mailto',
    'tel',
    'sms',
    'smsto',
    'mms',
    'callto',
    'facetime',
    'facetime-audio',
    'facetime-group',
    'sip',
    'sips',
    'xmpp',
    'skype',
    'geo',
    'maps',
    // Handlers that install, open settings or run something on the device.
    'intent',
    'market',
    'android-app',
    'itms',
    'itms-apps',
    'itms-appss',
    'itms-books',
    'itms-services',
    'macappstore',
    'macappstores',
    'shortcuts',
    'workflow',
    'prefs',
    'app-prefs',
    'app-settings',
    'x-apple.systempreferences',
    'applescript',
    'x-man-page',
    'help',
    'ms-msdt',
    'ms-settings',
    'ms-officecmd',
    'ms-appinstaller',
    'ms-search',
    'search-ms',
    'ms-excel',
    'ms-word',
    'ms-powerpoint',
    'ms-cxh',
    'ms-cxh-full',
    'ms-windows-store',
    'microsoft-edge',
    'shell',
    'bitcoin',
    'ethereum'
  ].map((scheme) => `${scheme}:`)
);

// Characters no redirect URI carries: new URL() drops tabs and line breaks
// and trims spaces, so "java\tscript:" parses as javascript:, and what was
// checked would not be the text that was stored. A backslash reads as a
// slash in http(s) URLs.
function hasUnsafeCharacter(value) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    // Controls and the space, DEL and the C1 controls, and the backslash.
    if (code <= 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x5c) return true;
  }
  return false;
}

function isLoopback(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

/**
 * A redirect URI this server will send codes to: https anywhere, http only
 * to the loopback (RFC 8252 7.3), or an app's private scheme (cursor://...,
 * RFC 8252 7.1) that is not one the browser or the system answers itself.
 * Never a fragment, credentials, a space or a control character.
 */
export function acceptableRedirectUri(value) {
  if (typeof value !== 'string' || !value || value.length > 2000) return false;
  if (hasUnsafeCharacter(value)) return false;
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.hash || value.includes('#') || url.username || url.password) return false;
  if (url.protocol === 'https:') return true;
  if (url.protocol === 'http:') return isLoopback(url.hostname);
  if (BLOCKED_SCHEMES.has(url.protocol)) return false;
  // A private-use scheme: reverse-domain or app-named (RFC 8252 7.1).
  return /^[a-z][a-z0-9+.-]*:$/.test(url.protocol);
}

/**
 * Does the requested redirect match a registered one? Loopback ports may
 * differ (RFC 8252 7.3). The rule is asked again here, so a client that
 * registered before a scheme was refused cannot use it now.
 */
export function redirectMatches(registered, requested) {
  if (!acceptableRedirectUri(requested)) return false;
  if (registered.includes(requested)) return true;
  let asked;
  try {
    asked = new URL(requested);
  } catch {
    return false;
  }
  if (asked.protocol !== 'http:' || !isLoopback(asked.hostname)) return false;
  return registered.some((entry) => {
    try {
      const url = new URL(entry);
      return (
        url.protocol === 'http:' &&
        url.hostname === asked.hostname &&
        url.pathname === asked.pathname &&
        url.search === asked.search
      );
    } catch {
      return false;
    }
  });
}

/** A client_id that is a metadata document's URL. */
export function isMetadataUrl(clientId) {
  if (typeof clientId !== 'string' || !clientId.startsWith('https://') || clientId.length > 1000) return false;
  try {
    const url = new URL(clientId);
    if (url.hash || url.username || url.password || url.pathname === '/' || url.port) return false;
    // Never a bare address or an internal name.
    if (/^[\d.]+$/.test(url.hostname) || url.hostname.startsWith('[') || !url.hostname.includes('.')) return false;
    if (/(^|\.)(localhost|local|internal|amazonaws\.com)$/.test(url.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

function cleanName(value, fallback) {
  const name = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, 80) : '';
  return name || fallback;
}

// The document's host is whoever wrote the client_id: read at most
// MAX_DOCUMENT_BYTES and stop, never buffer what it sends.
async function boundedText(response) {
  let buffer;
  try {
    buffer = await readBounded(response, MAX_DOCUMENT_BYTES);
  } catch {
    throw new ClientError("The client's metadata document could not be read.");
  }
  if (!buffer) throw new ClientError("The client's metadata document is too large.");
  return buffer.toString('utf8');
}

async function fetchMetadata(clientId, fetchImpl) {
  let response;
  try {
    response = await fetchImpl(clientId, {
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(5000)
    });
  } catch {
    throw new ClientError("The client's metadata document could not be fetched.");
  }
  if (!response.ok) throw new ClientError(`The client's metadata document answered ${response.status}.`);
  const text = await boundedText(response);
  let document;
  try {
    document = JSON.parse(text);
  } catch {
    throw new ClientError("The client's metadata document is not JSON.");
  }
  if (document?.client_id !== clientId) throw new ClientError('The metadata document names a different client_id.');
  const redirects = Array.isArray(document.redirect_uris) ? document.redirect_uris : [];
  if (!redirects.length || !redirects.every(acceptableRedirectUri)) {
    throw new ClientError('The metadata document has no usable redirect_uris.');
  }
  // A document may prefer another method yet list none among those it
  // supports (ChatGPT prefers private_key_jwt): this server advertises only
  // none, so such a client connects as a public one, held by PKCE.
  const method = document.token_endpoint_auth_method || 'none';
  const supported = Array.isArray(document.token_endpoint_auth_methods_supported)
    ? document.token_endpoint_auth_methods_supported
    : [];
  if (method !== 'none' && !supported.includes('none')) {
    throw new ClientError('Only public clients (token_endpoint_auth_method none) are supported.');
  }
  return {
    client_id: clientId,
    client_name: cleanName(document.client_name, new URL(clientId).hostname),
    client_uri: typeof document.client_uri === 'string' ? document.client_uri.slice(0, 500) : '',
    redirect_uris: redirects.slice(0, 20),
    kind: 'cimd'
  };
}

/** The client behind a client_id, or a ClientError saying why not. */
export async function resolveClient(store, clientId, { fetchImpl = fetch } = {}) {
  if (typeof clientId !== 'string' || !clientId) throw new ClientError('client_id is required.');
  if (isMetadataUrl(clientId)) {
    const key = `client#${sha256(clientId)}`;
    const cached = await store.get(key, 'meta');
    if (cached) return cached;
    const client = await fetchMetadata(clientId, fetchImpl);
    await store.put({ pk: key, sk: 'meta', ...client, fetched_at: nowSeconds(), ttl: nowSeconds() + CIMD_TTL });
    return client;
  }
  if (!/^dcr_[A-Za-z0-9_-]{16,64}$/.test(clientId)) throw new ClientError('Unknown client.');
  const client = await store.get(`client#${sha256(clientId)}`, 'meta');
  if (!client) throw new ClientError('Unknown client: register again.');
  return client;
}

/**
 * RFC 7591 registration: the record, or a ClientError (invalid_client_metadata).
 * With owner, an app a reader set up by hand on the account page: only that
 * reader may authorize it.
 */
export async function registerClient(store, body, { owner = '' } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new ClientError('Send the client metadata as JSON.');
  const redirects = body.redirect_uris;
  if (!Array.isArray(redirects) || !redirects.length || redirects.length > 20) {
    throw new ClientError('redirect_uris must list one to twenty URIs.');
  }
  if (!redirects.every(acceptableRedirectUri)) throw new ClientError('A redirect_uri is not acceptable.');
  const method = body.token_endpoint_auth_method || 'none';
  if (method !== 'none') throw new ClientError('Only public clients (token_endpoint_auth_method none) are supported.');
  const grants = body.grant_types || ['authorization_code', 'refresh_token'];
  if (!Array.isArray(grants) || grants.some((grant) => !['authorization_code', 'refresh_token'].includes(grant))) {
    throw new ClientError('grant_types may be authorization_code and refresh_token.');
  }
  // 2026-07-28 asks registrations for application_type; older clients that
  // need registration most never send it, so it is checked, not required.
  const applicationType = body.application_type ?? 'native';
  if (!['web', 'native'].includes(applicationType)) throw new ClientError('application_type must be web or native.');
  const clientId = `dcr_${randomToken(24)}`;
  const issuedAt = nowSeconds();
  const client = {
    client_id: clientId,
    client_name: cleanName(body.client_name, 'An MCP client'),
    client_uri: typeof body.client_uri === 'string' ? body.client_uri.slice(0, 500) : '',
    redirect_uris: redirects,
    kind: owner ? 'manual' : 'dcr',
    application_type: applicationType,
    client_id_issued_at: issuedAt,
    // Registration is open to anyone, so a client nobody connects with is
    // forgotten. An app a reader set up by hand stays until they delete it.
    ...(owner ? { owner_account: owner } : { ttl: issuedAt + UNUSED_CLIENT_SECONDS })
  };
  await store.put({ pk: `client#${sha256(clientId)}`, sk: 'meta', ...client });
  return {
    client_id: clientId,
    client_id_issued_at: issuedAt,
    client_name: client.client_name,
    redirect_uris: redirects,
    application_type: applicationType,
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code']
  };
}

const expires = (client) => client.kind === 'dcr' && typeof client.ttl === 'number';
const clientKey = (client) => `client#${sha256(client.client_id)}`;

/**
 * A reader was sent to /authorize with this client: an unused registration
 * gets its full time again, written at most once a week. Never once the
 * client is kept (used_at): this request may hold a copy read before another
 * request's first exchange, and must not put a ttl back.
 */
export async function renewUnusedClient(store, client) {
  if (!expires(client) || client.used_at) return;
  const at = nowSeconds();
  if (client.ttl - at > UNUSED_CLIENT_SECONDS - 7 * 86400) return;
  try {
    await store.update(clientKey(client), 'meta', { ttl: at + UNUSED_CLIENT_SECONDS }, { ifMissing: 'used_at' });
  } catch (error) {
    if (!(error instanceof ConditionFailed)) throw error;
  }
}

/**
 * A reader connected with this client: it never expires now. used_at says
 * so for good, and a ttl that is not a number is no ttl, to DynamoDB and to
 * the store alike.
 */
export async function keepClient(store, client) {
  if (!expires(client)) return;
  try {
    await store.update(clientKey(client), 'meta', { ttl: null, used_at: client.used_at || nowSeconds() });
  } catch (error) {
    if (!(error instanceof ConditionFailed)) throw error;
  }
}

/** The name shown on the consent screen, with what vouches for it. */
export function clientDisplay(client, redirectUri) {
  const redirectHost = (() => {
    try {
      const url = new URL(redirectUri);
      return url.protocol === 'https:' || url.protocol === 'http:' ? url.host : url.protocol.replace(':', '');
    } catch {
      return '';
    }
  })();
  if (client.kind === 'cimd')
    return { name: client.client_name, vouchedBy: new URL(client.client_id).hostname, redirectHost };
  return { name: client.client_name, vouchedBy: '', redirectHost };
}
