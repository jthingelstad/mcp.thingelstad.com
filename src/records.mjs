// What the table holds, one function per thing. Keys:
//   acct#<account>  profile                the account: email, entitlements, verified_at
//   acct#<account>  conn#<connection>      one connected client (a refresh-token family)
//   acct#<account>  call#<iso>#<request>   the audit of one tool call or resource read
//   acct#<account>  app#<client_id>        an app the reader set up by hand
//   acct#<account>  session#<sha>          index of a browser session, for deleting
//   client#<sha>    meta                   a registered (DCR) or fetched (CIMD) client; a registered
//                                          one expires after 30 days unless a reader connected with it
//                                          (used_at, and then no ttl)
//   pending#<id>    meta                   a sign-in under way
//   code#<sha>      meta                   an authorization code, single use; once used (spent_at) it
//                                          is kept a day with its connection: a second use ends it
//   token#<sha>     meta                   an access token
//   refresh#<sha>   meta                   a refresh token, single use
//   session#<sha>   meta                   a browser session (__Host-mcp_session)
//   count#<key>     <window>               a counter: quotas and rate limits
// Secrets (tokens, codes, sessions) are stored only as their SHA-256.
import crypto from 'node:crypto';
import {
  ACCESS_TOKEN_SECONDS,
  AUDIT_DAYS,
  CONNECTION_IDLE_SECONDS,
  DAILY_QUOTA,
  HOURLY_LIMIT,
  OWNER_EMAILS,
  SESSION_SECONDS
} from './config.mjs';
import { ConditionFailed } from './store.mjs';

export const nowSeconds = () => Math.floor(Date.now() / 1000);
export const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');

export function normalizeEmail(value) {
  return String(value || '')
    .trim()
    .toLowerCase();
}

export function validEmail(email) {
  return email.length <= 254 && /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[a-z]{2,}$/i.test(email);
}

/** An account is named by the hash of its address. */
export function accountId(email) {
  return sha256(normalizeEmail(email));
}

export function isOwner(email) {
  return OWNER_EMAILS.includes(normalizeEmail(email));
}

/** What a membership status (or the owner) is entitled to. */
export function entitlementsFor(email, status) {
  if (isOwner(email)) return ['reader', 'supporting_member', 'owner'];
  return status === 'premium' ? ['reader', 'supporting_member'] : ['reader'];
}

// ── Accounts ──────────────────────────────────────────────────────────────

export async function getAccount(store, account) {
  return store.get(`acct#${account}`, 'profile');
}

export async function saveAccount(store, { email, status, entitlements }) {
  const account = accountId(email);
  const existing = await getAccount(store, account);
  const at = new Date().toISOString();
  const record = {
    pk: `acct#${account}`,
    sk: 'profile',
    account,
    email: normalizeEmail(email),
    status,
    entitlements,
    verified_at: nowSeconds(),
    created_at: existing?.created_at || at,
    updated_at: at
  };
  await store.put(record);
  return record;
}

// ── Connections (one per connected client, a refresh-token family) ────────

export async function createConnection(store, { account, client }) {
  const connection = randomToken(12);
  const at = nowSeconds();
  const record = {
    pk: `acct#${account}`,
    sk: `conn#${connection}`,
    connection,
    client_id: client.client_id,
    client_name: client.client_name,
    client_kind: client.kind,
    created_at: at,
    last_used_at: at,
    ttl: at + CONNECTION_IDLE_SECONDS
  };
  await store.put(record);
  return record;
}

export async function getConnection(store, account, connection) {
  return store.get(`acct#${account}`, `conn#${connection}`);
}

/** Every live connection, however many: revoking an app must find them all. */
export async function listConnections(store, account) {
  return store.query(`acct#${account}`, 'conn#', { limit: Infinity });
}

export async function revokeConnection(store, account, connection) {
  await store.delete(`acct#${account}`, `conn#${connection}`);
}

/** Marks a connection used, at most every ten minutes, and slides its life. */
export async function touchConnection(store, record) {
  const at = nowSeconds();
  if (at - (record.last_used_at || 0) < 600) return;
  try {
    await store.update(record.pk, record.sk, { last_used_at: at, ttl: at + CONNECTION_IDLE_SECONDS });
  } catch (error) {
    if (!(error instanceof ConditionFailed)) throw error;
  }
}

// ── Tokens ───────────────────────────────────────────────────────────────

/** A new access and refresh token for a connection. */
export async function issueTokens(store, { account, connection, client_id, scope, resource }) {
  const access = `mcp_at_${randomToken()}`;
  const refresh = `mcp_rt_${randomToken()}`;
  const at = nowSeconds();
  const common = { account, connection, client_id, scope, resource, issued_at: at };
  await store.put({ pk: `token#${sha256(access)}`, sk: 'meta', ...common, ttl: at + ACCESS_TOKEN_SECONDS });
  await store.put({ pk: `refresh#${sha256(refresh)}`, sk: 'meta', ...common, ttl: at + CONNECTION_IDLE_SECONDS });
  return {
    access_token: access,
    token_type: 'Bearer',
    expires_in: ACCESS_TOKEN_SECONDS,
    refresh_token: refresh,
    scope
  };
}

/** The bearer's account and connection, or null. */
export async function authenticate(store, token) {
  if (typeof token !== 'string' || !token.startsWith('mcp_at_') || token.length > 200) return null;
  const record = await store.get(`token#${sha256(token)}`, 'meta');
  if (!record) return null;
  const connection = await getConnection(store, record.account, record.connection);
  if (!connection) return null;
  return { ...record, connectionRecord: connection };
}

// ── Browser sessions ─────────────────────────────────────────────────────

export const SESSION_COOKIE = '__Host-mcp_session';

// Each session is also listed under its account (sk session#<hash>), so
// deleting the account ends every browser's session, not only this one's.
export async function createSession(store, account) {
  const token = randomToken();
  const hash = sha256(token);
  const ttl = nowSeconds() + SESSION_SECONDS;
  await store.put({ pk: `session#${hash}`, sk: 'meta', account, ttl });
  await store.put({ pk: `acct#${account}`, sk: `session#${hash}`, ttl });
  return `${SESSION_COOKIE}=${token}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${SESSION_SECONDS}`;
}

export async function sessionAccount(store, request) {
  const token = request.cookies[SESSION_COOKIE];
  if (!token || token.length > 100) return null;
  const session = await store.get(`session#${sha256(token)}`, 'meta');
  return session ? getAccount(store, session.account) : null;
}

export async function endSession(store, request) {
  const token = request.cookies[SESSION_COOKIE];
  if (token && token.length <= 100) {
    const hash = sha256(token);
    const session = await store.get(`session#${hash}`, 'meta');
    await store.delete(`session#${hash}`, 'meta');
    if (session) await store.delete(`acct#${session.account}`, `session#${hash}`);
  }
  return `${SESSION_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`;
}

// ── Counters: the daily quota and the rate limits ─────────────────────────

export function utcDay(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

export function dailyQuotaFor(entitlements = []) {
  if (entitlements.includes('owner')) return Infinity;
  return entitlements.includes('supporting_member') ? DAILY_QUOTA * 2 : DAILY_QUOTA;
}

/**
 * Spends one call of the account's day and hour. Returns { ok, windows } (the
 * counters charged, for refundCall) or { ok: false, limit, window }. The
 * owner has no daily quota.
 */
export async function spendCall(store, account, entitlements) {
  const at = nowSeconds();
  const hour = { pk: `count#hour#${account}`, sk: new Date().toISOString().slice(0, 13), ttl: at + 7200 };
  const hourly = await store.increment(hour.pk, hour.sk, { max: HOURLY_LIMIT, ttl: hour.ttl });
  if (hourly === null) return { ok: false, limit: HOURLY_LIMIT, window: 'hour' };
  const max = dailyQuotaFor(entitlements);
  if (max === Infinity) return { ok: true, windows: [hour] };
  const day = { pk: `count#day#${account}`, sk: utcDay(), ttl: at + 3 * 86400 };
  const daily = await store.increment(day.pk, day.sk, { max, ttl: day.ttl });
  if (daily === null) {
    await store.increment(hour.pk, hour.sk, { by: -1, ttl: hour.ttl });
    return { ok: false, limit: max, window: 'day' };
  }
  return { ok: true, windows: [hour, day] };
}

/**
 * Gives back a call that spent nothing (refused arguments, an outage), to the
 * very windows spendCall charged, even when the clock has since passed into
 * the next hour or day.
 */
export async function refundCall(store, spent) {
  for (const window of spent?.windows || []) {
    await store.increment(window.pk, window.sk, { by: -1, ttl: window.ttl });
  }
}

export async function callsToday(store, account) {
  const record = await store.get(`count#day#${account}`, utcDay());
  return record?.count || 0;
}

/** A plain rate limit: true while under max per window. */
export async function underLimit(store, key, max, windowSeconds) {
  const at = nowSeconds();
  const window = String(Math.floor(at / windowSeconds));
  const count = await store.increment(`count#${key}`, window, { max, ttl: at + windowSeconds * 2 });
  return count !== null;
}

/** Whether key has already been counted max times in this window. Counts nothing. */
export async function atLimit(store, key, max, windowSeconds) {
  const row = await store.get(`count#${key}`, String(Math.floor(nowSeconds() / windowSeconds)));
  return (row?.count || 0) >= max;
}

const GMAIL = new Set(['gmail.com', 'googlemail.com']);

/**
 * The address the sign-in mail limits count: without a +tag and, at Gmail,
 * without dots, because every one of those reaches the same inbox.
 */
export function limitAddress(email) {
  const at = email.lastIndexOf('@');
  const domain = GMAIL.has(email.slice(at + 1)) ? 'gmail.com' : email.slice(at + 1);
  const local = email.slice(0, at);
  const bare = local.split('+')[0] || local;
  return `${domain === 'gmail.com' ? bare.replaceAll('.', '') || bare : bare}@${domain}`;
}

// ── Audit ────────────────────────────────────────────────────────────────

export async function recordCall(store, entry) {
  const at = new Date();
  await store.put({
    pk: `acct#${entry.account}`,
    sk: `call#${at.toISOString()}#${entry.requestId}`,
    kind: entry.kind,
    name: entry.name,
    // The argument names, never their values.
    argument_keys: Object.keys(entry.arguments && typeof entry.arguments === 'object' ? entry.arguments : {})
      .slice(0, 20)
      .map((key) => key.slice(0, 40)),
    outcome: entry.outcome,
    duration_ms: entry.durationMs,
    result_chars: entry.resultChars || 0,
    truncated: Boolean(entry.truncated),
    client_id: entry.clientId,
    connection: entry.connection,
    protocol: entry.protocol || '',
    server_version: entry.serverVersion,
    ttl: nowSeconds() + AUDIT_DAYS * 86400
  });
}
