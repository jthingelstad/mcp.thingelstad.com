// /authorize: the browser half of OAuth 2.1 with PKCE. A client sends the
// reader here; the reader signs in by emailed code (or is already signed in
// and confirms), and goes back to the client with a single-use code.
//
// Nothing redirects until the reader has seen a page here and acted on it.
// Anyone may register a client, so a redirect_uri that matches its client is
// still an address a stranger chose: a request this server refuses outright
// (a wrong response_type, no PKCE challenge, another resource) is answered
// with a page, never a redirect, or /authorize would forward a link on this
// hostname to any site (RFC 9700 4.11.2). What the reader decides (the code,
// or Cancel) goes back to the client with state and iss (RFC 9207).
import { AUTH_CODE_SECONDS, ISSUER, MEMBERSHIP_RECHECK_SECONDS, SCOPE } from '../config.mjs';
import { html, formBody, redirect, sameOrigin } from '../http.mjs';
import { escapeHtml, page, turnstileScript, turnstileWidget } from '../pages/layout.mjs';
import { createSession, nowSeconds, randomToken, sessionAccount, sha256 } from '../records.mjs';
import { endFlow, loadFlow, requestCode, startFlow, updateFlow, verifyCode } from '../signin.mjs';
import { log } from '../log.mjs';
import {
  ClientError,
  clientDisplay,
  isMetadataUrl,
  redirectMatches,
  renewUnusedClient,
  resolveClient
} from './clients.mjs';
import { acceptableResource } from './metadata.mjs';

const CHALLENGE = /^[A-Za-z0-9_-]{43,128}$/;

function errorPage(status, title, message) {
  return html(
    status,
    page({
      title: `${title} · thingelstad.com MCP`,
      body: `<h1>${escapeHtml(title)}</h1>\n<p>${escapeHtml(message)}</p>\n<p>Go back to the app you came from and connect again. <a href="/connect/">How connecting works</a>.</p>`
    })
  );
}

function backToClient(flow, params) {
  const url = new URL(flow.redirect_uri);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  if (flow.state) url.searchParams.set('state', flow.state);
  url.searchParams.set('iss', ISSUER);
  return redirect(url.toString());
}

function clientIntro(flow) {
  const who = flow.vouched_by
    ? `<strong>${escapeHtml(flow.client_name)}</strong> (from ${escapeHtml(flow.vouched_by)})`
    : `An app that calls itself <strong>${escapeHtml(flow.client_name)}</strong>`;
  const back = flow.redirect_host ? ` It will return you to <strong>${escapeHtml(flow.redirect_host)}</strong>.` : '';
  return `<p>${who} wants to read Jamie Thingelstad's archive for you: The Weekly Thing, the blog, the podcast, Things I've built and Linking Things. It can read, never write.${back}</p>`;
}

function hidden(flow) {
  return `<input type="hidden" name="flow" value="${escapeHtml(flow.id)}">`;
}

function cancelForm(flow) {
  return `<form method="post" action="/authorize/cancel" class="quiet">${hidden(flow)}<button type="submit" class="link">Cancel and go back</button></form>`;
}

function emailForm(flow, { message = '', email = '' } = {}) {
  return html(
    200,
    page({
      title: `Connect ${flow.client_name} · thingelstad.com MCP`,
      head: turnstileScript(),
      body: `<h1>Connect ${escapeHtml(flow.client_name)}</h1>
${clientIntro(flow)}
<p>The thingelstad.com MCP is for subscribers to <a href="https://weekly.thingelstad.com/?ref=mcp-signin">The Weekly Thing</a>, free or paid. Enter the address you subscribe with and a six-digit code will be emailed to it.</p>
${message ? `<p class="notice" role="alert">${escapeHtml(message)}</p>` : ''}
<form method="post" action="/authorize/email" class="stack">
  ${hidden(flow)}
  <label for="email">Email address</label>
  <input id="email" name="email" type="email" autocomplete="email" required value="${escapeHtml(email)}">
  ${turnstileWidget('mcp-signin')}
  <button type="submit">Email me a code</button>
</form>
${cancelForm(flow)}`
    })
  );
}

function codeForm(flow, { message = '' } = {}) {
  return html(
    200,
    page({
      title: `Enter your code · thingelstad.com MCP`,
      body: `<h1>Check your email</h1>
<p>If <strong>${escapeHtml(flow.email)}</strong> subscribes to The Weekly Thing, a code from mcp@thingelstad.com is on its way. It works for fifteen minutes.</p>
<p>No email? Check spam, or <a href="https://weekly.thingelstad.com/?ref=mcp-signin">subscribe</a> (it is free), confirm, and start again.</p>
${message ? `<p class="notice" role="alert">${escapeHtml(message)}</p>` : ''}
<form method="post" action="/authorize/code" class="stack">
  ${hidden(flow)}
  <label for="code">Six-digit code</label>
  <input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" maxlength="7" required>
  <button type="submit">Connect ${escapeHtml(flow.client_name)}</button>
</form>
<form method="post" action="/authorize/change" class="quiet">${hidden(flow)}<button type="submit" class="link">Use another address</button></form>
${cancelForm(flow)}`
    })
  );
}

function consentPage(flow, account) {
  return html(
    200,
    page({
      title: `Connect ${flow.client_name} · thingelstad.com MCP`,
      body: `<h1>Connect ${escapeHtml(flow.client_name)}</h1>
${clientIntro(flow)}
<p>You are signed in as <strong>${escapeHtml(account.email)}</strong>. You can disconnect it any time on <a href="/account/">your account</a>.</p>
<form method="post" action="/authorize/allow" class="stack">
  ${hidden(flow)}
  <button type="submit">Connect</button>
</form>
<form method="post" action="/authorize/change" class="quiet">${hidden(flow)}<button type="submit" class="link">Not you? Use another address</button></form>
${cancelForm(flow)}`
    })
  );
}

/** Issues the authorization code and sends the reader back to the client. */
async function finish(store, flow, account, cookies = []) {
  if (flow.owner_account && flow.owner_account !== account.account) {
    await endFlow(store, flow);
    const reply = errorPage(
      403,
      'This app belongs to another reader',
      'It was set up by hand on another account, so only that account can connect it.'
    );
    reply.cookies = cookies;
    return reply;
  }
  const code = randomToken(32);
  await store.put({
    pk: `code#${sha256(code)}`,
    sk: 'meta',
    account: account.account,
    client_id: flow.client_id,
    redirect_uri: flow.redirect_uri,
    code_challenge: flow.code_challenge,
    scope: SCOPE,
    ttl: nowSeconds() + AUTH_CODE_SECONDS
  });
  await endFlow(store, flow);
  const reply = backToClient(flow, { code });
  reply.cookies = cookies;
  return reply;
}

function fresh(account) {
  return account && nowSeconds() - (account.verified_at || 0) < MEMBERSHIP_RECHECK_SECONDS;
}

// What the log may say about a client: a metadata document's URL is public,
// a registered id is only named by its kind.
function clientLabel(clientId) {
  if (isMetadataUrl(clientId)) return String(clientId).slice(0, 200);
  if (typeof clientId === 'string' && clientId.startsWith('dcr_')) return 'dcr';
  return clientId ? 'other' : 'none';
}

function hostOf(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.host : url.protocol;
  } catch {
    return 'unparsable';
  }
}

const MAX_STATE = 4000;

/** GET /authorize */
export async function authorize(deps, request) {
  const q = request.query;
  let client;
  try {
    client = await resolveClient(deps.store, q.get('client_id'), { fetchImpl: deps.fetchImpl });
  } catch (error) {
    if (error instanceof ClientError) {
      log('warn', 'authorize_client_refused', { client: clientLabel(q.get('client_id')), reason: error.message });
      return errorPage(400, 'This app cannot connect', error.message);
    }
    throw error;
  }
  const redirectUri = q.get('redirect_uri') || '';
  if (!redirectUri || !redirectMatches(client.redirect_uris, redirectUri)) {
    log('warn', 'authorize_redirect_refused', {
      client: clientLabel(client.client_id),
      redirect_host: hostOf(redirectUri)
    });
    return errorPage(400, 'This app cannot connect', 'The redirect_uri is not one the app registered.');
  }
  await renewUnusedClient(deps.store, client);
  const display = clientDisplay(client, redirectUri);
  const base = {
    kind: 'authorize',
    client_id: client.client_id,
    client_name: display.name,
    vouched_by: display.vouchedBy,
    redirect_host: display.redirectHost,
    redirect_uri: redirectUri,
    owner_account: client.owner_account || '',
    state: q.get('state') || ''
  };
  // The reader has done nothing yet, so these stay here: no automatic redirect.
  const fail = (error, description) => {
    log('warn', 'authorize_request_refused', { client: clientLabel(client.client_id), error });
    return errorPage(400, 'This app cannot connect', `${description} (${error})`);
  };
  if (q.get('response_type') !== 'code') return fail('unsupported_response_type', 'Only response_type=code.');
  const challenge = q.get('code_challenge') || '';
  if (!CHALLENGE.test(challenge)) return fail('invalid_request', 'A PKCE code_challenge is required.');
  if (q.get('code_challenge_method') !== 'S256') return fail('invalid_request', 'code_challenge_method must be S256.');
  // Refused here, never cut: a client checks that its state came back whole.
  if (base.state.length > MAX_STATE) return fail('invalid_request', `state is longer than ${MAX_STATE} characters.`);
  if (!acceptableResource(q.getAll('resource'))) return fail('invalid_target', `The resource must be ${ISSUER}/mcp.`);

  const { id, cookies } = await startFlow(deps.store, request, { ...base, code_challenge: challenge });
  const flow = { ...base, code_challenge: challenge, id };
  const account = await sessionAccount(deps.store, request);
  const reply = fresh(account) ? consentPage(flow, account) : emailForm(flow);
  reply.cookies = cookies;
  return reply;
}

/** POST /authorize/<step> */
export async function authorizeStep(deps, request, step) {
  if (!sameOrigin(request, ISSUER))
    return errorPage(403, 'Not from this site', 'That form did not come from this site.');
  const form = formBody(request);
  const flow = await loadFlow(deps.store, request, form.get('flow'));
  if (!flow || flow.kind !== 'authorize') {
    return errorPage(
      400,
      'This sign-in has expired',
      'Sign-ins last thirty minutes, in the browser that started them.'
    );
  }
  switch (step) {
    case 'cancel':
      await endFlow(deps.store, flow);
      return backToClient(flow, { error: 'access_denied', error_description: 'The reader cancelled.' });
    case 'change':
      return emailForm(await updateFlow(deps.store, flow, { email: '', code_hash: null, code_expires: 0 }));
    case 'allow': {
      const account = await sessionAccount(deps.store, request);
      if (!fresh(account)) return emailForm(flow);
      return finish(deps.store, flow, account);
    }
    case 'email': {
      const result = await requestCode(deps, request, flow, {
        email: form.get('email'),
        turnstileToken: form.get('cf-turnstile-response'),
        action: 'mcp-signin'
      });
      if (!result.ok) return emailForm(flow, { message: result.message, email: form.get('email') || '' });
      return codeForm(result.flow);
    }
    case 'code': {
      if (!flow.email) return emailForm(flow);
      const result = await verifyCode(deps, request, flow, form.get('code'));
      if (!result.ok) {
        return result.spent
          ? errorPage(400, 'Too many tries', result.message)
          : codeForm(flow, { message: result.message });
      }
      const sessionCookie = await createSession(deps.store, result.account.account);
      return finish(deps.store, flow, result.account, [sessionCookie]);
    }
    default:
      return errorPage(404, 'Not found', 'There is no such step.');
  }
}
