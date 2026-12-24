// /token: codes and refresh tokens for access tokens (OAuth 2.1, public
// clients, PKCE S256, RFC 8707 resource binding).
//
// An authorization code is single use too. A second use is refused and ends
// the connection the first use made.
//
// A refresh token is single use. Presenting a spent one revokes its whole
// connection (the family), since only a thief or a broken client would.
// A refresh is also when membership is looked at again: once an account's
// check is nine days old, Buttondown is asked; a lapsed subscriber's
// connection ends, and a Buttondown outage lets the refresh through.
import crypto from 'node:crypto';
import { MEMBERSHIP_RECHECK_SECONDS, RESOURCE, SCOPE, SPENT_CODE_SECONDS } from '../config.mjs';
import { admits } from '../buttondown.mjs';
import { formBody, json } from '../http.mjs';
import { log, errorName } from '../log.mjs';
import {
  createConnection,
  entitlementsFor,
  getAccount,
  getConnection,
  isOwner,
  issueTokens,
  nowSeconds,
  revokeConnection,
  saveAccount,
  sha256,
  touchConnection
} from '../records.mjs';
import { ConditionFailed } from '../store.mjs';
import { acceptableResource } from './metadata.mjs';
import { ClientError, keepClient, resolveClient } from './clients.mjs';

const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

function tokenError(error, description, status = 400) {
  return json(status, { error, error_description: description }, { 'cache-control': 'no-store', pragma: 'no-cache' });
}

function pkceMatches(verifier, challenge) {
  if (!VERIFIER.test(verifier || '')) return false;
  const computed = crypto.createHash('sha256').update(verifier).digest('base64url');
  return computed.length === challenge.length && crypto.timingSafeEqual(Buffer.from(computed), Buffer.from(challenge));
}

async function exchangeCode(deps, form) {
  const code = form.get('code') || '';
  if (!code || code.length > 200) return tokenError('invalid_request', 'code is required.');
  const pk = `code#${sha256(code)}`;
  const refused = () => tokenError('invalid_grant', 'The code is unknown, expired or already used.');
  const found = await deps.store.get(pk, 'meta');
  if (!found) return refused();
  // The first use marks the code spent and keeps its row for a day; the
  // row is never deleted here, so a second use always finds it.
  let record = null;
  if (!found.spent_at) {
    try {
      const at = nowSeconds();
      record = await deps.store.update(
        pk,
        'meta',
        { spent_at: at, ttl: at + SPENT_CODE_SECONDS },
        { ifMissing: 'spent_at' }
      );
    } catch (error) {
      if (!(error instanceof ConditionFailed)) throw error;
    }
  }
  if (!record) {
    // A code presented again is in two hands: the connection its first use
    // made ends, access and refresh tokens with it (RFC 6749 4.1.2). The
    // answer is the same either way. The mark is for a first use still
    // under way, which reads it when it writes its connection below.
    let spent = null;
    try {
      spent = await deps.store.update(pk, 'meta', { replayed_at: nowSeconds() });
    } catch (error) {
      if (!(error instanceof ConditionFailed)) throw error;
    }
    if (spent?.connection) await revokeConnection(deps.store, spent.account, spent.connection);
    log('warn', 'code_reuse_revoked', {});
    return refused();
  }
  if (record.client_id !== form.get('client_id'))
    return tokenError('invalid_grant', 'The code was issued to another client.');
  if (record.redirect_uri !== form.get('redirect_uri'))
    return tokenError('invalid_grant', 'redirect_uri does not match.');
  if (!pkceMatches(form.get('code_verifier'), record.code_challenge)) {
    return tokenError('invalid_grant', 'The PKCE code_verifier does not match.');
  }
  // The client must still exist: an app deleted on the account page between
  // consent and this exchange gets nothing. A metadata document whose cached
  // copy has lapsed is fetched again.
  let client;
  try {
    client = await resolveClient(deps.store, record.client_id, { fetchImpl: deps.fetchImpl });
  } catch (error) {
    if (!(error instanceof ClientError)) throw error;
    return tokenError('invalid_grant', 'The client is no longer registered.');
  }
  const account = await getAccount(deps.store, record.account);
  if (!account) return tokenError('invalid_grant', 'The account is gone.');
  const connection = await createConnection(deps.store, { account: record.account, client });
  // One write names the connection on the spent code and reads whether the
  // code came again meanwhile, so one of the two requests always ends it.
  const marked = await deps.store.update(pk, 'meta', { connection: connection.connection });
  if (marked.replayed_at) {
    await revokeConnection(deps.store, record.account, connection.connection);
    return refused();
  }
  log('info', 'connection_created', { client_kind: connection.client_kind });
  // A reader connected with this client: it never expires now.
  await keepClient(deps.store, client);
  return json(
    200,
    await issueTokens(deps.store, {
      account: record.account,
      connection: connection.connection,
      client_id: record.client_id,
      scope: SCOPE,
      resource: RESOURCE
    }),
    { 'cache-control': 'no-store', pragma: 'no-cache' }
  );
}

/** Looks membership up again when the last look is nine days old. False when it has lapsed. */
async function membershipHolds(deps, account) {
  if (isOwner(account.email)) return true;
  if (nowSeconds() - (account.verified_at || 0) < MEMBERSHIP_RECHECK_SECONDS) return true;
  let status;
  try {
    const secrets = await deps.secrets();
    status = await deps.membership(account.email, secrets.buttondown_api_key);
  } catch (error) {
    log('warn', 'refresh_membership_unavailable', { error_type: errorName(error) });
    return true;
  }
  if (!admits(status)) return false;
  await saveAccount(deps.store, { email: account.email, status, entitlements: entitlementsFor(account.email, status) });
  return true;
}

async function refresh(deps, form) {
  const token = form.get('refresh_token') || '';
  if (!token.startsWith('mcp_rt_') || token.length > 200)
    return tokenError('invalid_grant', 'The refresh token is not valid.');
  const pk = `refresh#${sha256(token)}`;
  const record = await deps.store.get(pk, 'meta');
  if (!record) return tokenError('invalid_grant', 'The refresh token is unknown or expired.');
  if (record.client_id !== form.get('client_id'))
    return tokenError('invalid_grant', 'The token was issued to another client.');
  try {
    await deps.store.update(pk, 'meta', { used_at: nowSeconds() }, { ifMissing: 'used_at' });
  } catch (error) {
    if (!(error instanceof ConditionFailed)) throw error;
    // A client that lost the answer and retried at once is not a thief: a
    // minute's grace refuses without closing the connection.
    const spent = await deps.store.get(pk, 'meta');
    if (spent && nowSeconds() - (spent.used_at || 0) < 60) {
      return tokenError('invalid_grant', 'The refresh token was already used.');
    }
    await revokeConnection(deps.store, record.account, record.connection);
    log('warn', 'refresh_reuse_revoked', {});
    return tokenError('invalid_grant', 'The refresh token was already used; the connection is closed. Connect again.');
  }
  try {
    return await renew(deps, record);
  } catch (error) {
    // Nothing was issued, so the token was not used: the client's retry
    // must work, not find it spent and ask the reader to connect again.
    await deps.store.put(record).catch(() => {});
    throw error;
  }
}

/** A refresh token that checks out: new tokens, or why its connection has ended. */
async function renew(deps, record) {
  // A registered app that was deleted (set up by hand, then removed) stops refreshing.
  if (record.client_id.startsWith('dcr_')) {
    const client = await deps.store.get(`client#${sha256(record.client_id)}`, 'meta');
    if (!client) {
      await revokeConnection(deps.store, record.account, record.connection);
      return tokenError('invalid_grant', 'The app was deleted. Set it up again.');
    }
    // A client that is refreshing has issued a token: it must carry no ttl.
    await keepClient(deps.store, client);
  }
  const connection = await getConnection(deps.store, record.account, record.connection);
  const account = await getAccount(deps.store, record.account);
  if (!connection || !account) return tokenError('invalid_grant', 'The connection is closed. Connect again.');
  if (!(await membershipHolds(deps, account))) {
    await revokeConnection(deps.store, record.account, record.connection);
    log('info', 'refresh_membership_lapsed', {});
    return tokenError(
      'invalid_grant',
      'The Weekly Thing subscription has lapsed. Subscribe again, then connect again.'
    );
  }
  await touchConnection(deps.store, { ...connection, last_used_at: 0 });
  return json(
    200,
    await issueTokens(deps.store, {
      account: record.account,
      connection: record.connection,
      client_id: record.client_id,
      scope: SCOPE,
      resource: RESOURCE
    }),
    { 'cache-control': 'no-store', pragma: 'no-cache' }
  );
}

/** POST /token */
export async function token(deps, request) {
  const type = String(request.headers['content-type'] || '')
    .split(';')[0]
    .trim();
  if (type !== 'application/x-www-form-urlencoded') {
    return tokenError('invalid_request', 'Send the token request as application/x-www-form-urlencoded.');
  }
  const form = formBody(request);
  if (request.headers.authorization || form.get('client_secret')) {
    return tokenError('invalid_client', 'This server has public clients only; send no client secret.', 401);
  }
  if (!form.get('client_id')) return tokenError('invalid_request', 'client_id is required.');
  if (!acceptableResource(form.getAll('resource')))
    return tokenError('invalid_target', `The resource must be ${RESOURCE}.`);
  const grant = form.get('grant_type');
  if (grant === 'authorization_code') return exchangeCode(deps, form);
  if (grant === 'refresh_token') return refresh(deps, form);
  return tokenError('unsupported_grant_type', 'grant_type must be authorization_code or refresh_token.');
}
