// /account/: a reader's own page. Sign in by emailed code (the same gate as
// connecting a client), then see today's use against the quota, the
// connected clients (and disconnect any), and the last calls made.
import { HOURLY_LIMIT, ISSUER, RESOURCE, SCOPE } from './config.mjs';
import { formBody, html, redirect, sameOrigin } from './http.mjs';
import { escapeHtml, page, turnstileScript, turnstileWidget } from './pages/layout.mjs';
import {
  callsToday,
  createSession,
  dailyQuotaFor,
  endSession,
  listConnections,
  revokeConnection,
  sessionAccount,
  sha256
} from './records.mjs';
import { endFlow, loadFlow, requestCode, startFlow, verifyCode } from './signin.mjs';
import { log } from './log.mjs';
import { ClientError, registerClient } from './oauth/clients.mjs';

const MAX_APPS = 10;

const TITLE = 'Your account · thingelstad.com MCP';

function when(value) {
  if (!value) return '';
  const date = typeof value === 'number' ? new Date(value * 1000) : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const text = `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  return `<time datetime="${date.toISOString()}">${text}</time>`;
}

function signinPage({ message = '', email = '' } = {}) {
  return html(
    200,
    page({
      title: TITLE,
      current: '/account/',
      head: turnstileScript(),
      body: `<h1>Your account</h1>
<p>Sign in to see what your connected apps have read, how much of today's allowance is left, and to disconnect an app. Use the address you subscribe to <a href="https://weekly.thingelstad.com/?ref=mcp-account">The Weekly Thing</a> with; a six-digit code will be emailed to it.</p>
${message ? `<p class="notice" role="alert">${escapeHtml(message)}</p>` : ''}
<form method="post" action="/account/email" class="stack">
  <label for="email">Email address</label>
  <input id="email" name="email" type="email" autocomplete="email" required value="${escapeHtml(email)}">
  ${turnstileWidget('mcp-account')}
  <button type="submit">Email me a code</button>
</form>`
    })
  );
}

function codePage(flow, { message = '' } = {}) {
  return html(
    200,
    page({
      title: TITLE,
      current: '/account/',
      body: `<h1>Check your email</h1>
<p>If <strong>${escapeHtml(flow.email)}</strong> subscribes to The Weekly Thing, a code from mcp@thingelstad.com is on its way. It works for fifteen minutes.</p>
${message ? `<p class="notice" role="alert">${escapeHtml(message)}</p>` : ''}
<form method="post" action="/account/code" class="stack">
  <input type="hidden" name="flow" value="${escapeHtml(flow.id)}">
  <label for="code">Six-digit code</label>
  <input id="code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" maxlength="7" required>
  <button type="submit">Sign in</button>
</form>
<p><a href="/account/">Use another address</a></p>`
    })
  );
}

function membershipLabel(account) {
  const entitlements = account.entitlements || [];
  if (entitlements.includes('owner')) return 'Owner';
  if (entitlements.includes('supporting_member')) return 'Weekly Thing supporting member';
  return 'Weekly Thing subscriber';
}

function appSettings(app) {
  const rows = [
    ['Client ID', app.client_id],
    ['Client secret', '(none: leave it empty)'],
    ['Authorization URL', `${ISSUER}/authorize`],
    ['Token URL', `${ISSUER}/token`],
    ['MCP server URL', RESOURCE],
    ['Scope', SCOPE],
    ['PKCE', 'on (S256)'],
    ['Callback URL', app.redirect_uris[0]]
  ];
  return `<dl class="settings">${rows.map(([term, value]) => `<dt>${term}</dt><dd><code>${escapeHtml(value)}</code></dd>`).join('')}</dl>`;
}

async function dashboard(deps, account, notice = '', { appMessage = '' } = {}) {
  const [used, connections, calls, apps] = await Promise.all([
    callsToday(deps.store, account.account),
    listConnections(deps.store, account.account),
    // Only this account's own calls: rows a deleted account with the same
    // address left behind are older than this profile.
    deps.store
      .query(`acct#${account.account}`, 'call#', { limit: 25, newestFirst: true })
      .then((rows) => rows.filter((row) => !account.created_at || row.sk >= `call#${account.created_at}`)),
    deps.store.query(`acct#${account.account}`, 'app#')
  ]);
  const quota = dailyQuotaFor(account.entitlements);
  const allowance =
    quota === Infinity
      ? `<p>${used} calls today. The owner has no daily allowance; the hourly limit of ${HOURLY_LIMIT} still applies.</p>`
      : `<p><strong>${used}</strong> of ${quota} calls used today (the day turns over at midnight UTC), and at most ${HOURLY_LIMIT} in any hour. Tool calls and resource reads count; a call the server refused for its arguments does not.</p>`;
  const connectionRows = connections.length
    ? connections
        .sort((a, b) => (b.last_used_at || 0) - (a.last_used_at || 0))
        .map(
          (connection) => `<tr>
  <td>${escapeHtml(connection.client_name)}</td>
  <td>${when(connection.created_at)}</td>
  <td>${when(connection.last_used_at)}</td>
  <td><form method="post" action="/account/disconnect"><input type="hidden" name="connection" value="${escapeHtml(connection.connection)}"><button type="submit" class="link">Disconnect</button></form></td>
</tr>`
        )
        .join('\n')
    : '';
  const callRows = calls
    .map(
      (call) => `<tr>
  <td>${when(call.sk.split('#')[1])}</td>
  <td><code>${escapeHtml(call.name)}</code>${
    Array.isArray(call.argument_keys) && call.argument_keys.length
      ? ` <span class="muted">(${call.argument_keys.map((key) => escapeHtml(key)).join(', ')})</span>`
      : ''
  }</td>
  <td>${escapeHtml(call.outcome)}</td>
  <td>${escapeHtml(connections.find((c) => c.connection === call.connection)?.client_name || '')}</td>
</tr>`
    )
    .join('\n');
  return html(
    200,
    page({
      title: TITLE,
      current: '/account/',
      body: `<h1>Your account</h1>
${notice ? `<p class="notice" role="status">${escapeHtml(notice)}</p>` : ''}
<p>Signed in as <strong>${escapeHtml(account.email)}</strong>, ${escapeHtml(membershipLabel(account))}. Subscription last checked ${when(account.verified_at)}.</p>
<h2>Today</h2>
${allowance}
<h2>Connected apps</h2>
${
  connectionRows
    ? `<div class="table-wrap"><table>
<thead><tr><th scope="col">App</th><th scope="col">Connected</th><th scope="col">Last used</th><th scope="col"><span class="visually-hidden">Disconnect</span></th></tr></thead>
<tbody>
${connectionRows}
</tbody>
</table></div>
<p>A connection ends on its own after thirty days unused. Disconnecting ends it now; the app has to connect again.</p>`
    : '<p>No apps are connected. <a href="/connect/">Connect one</a>.</p>'
}
<h2>Recent calls</h2>
${
  callRows
    ? `<div class="table-wrap"><table>
<thead><tr><th scope="col">When</th><th scope="col">Tool or resource</th><th scope="col">Outcome</th><th scope="col">App</th></tr></thead>
<tbody>
${callRows}
</tbody>
</table></div>
<p>The last 25. Calls are kept 45 days, then deleted.</p>`
    : '<p>None yet.</p>'
}
<h2>Apps set up by hand</h2>
<p>Most apps connect by themselves. A few (AWS DevOps Agent, for one) ask you for a client ID and a set of addresses instead. Give the app a name and the callback URL it shows you, and this page gives you every value it asks for. Only you can connect an app you set up here.</p>
${
  apps.length
    ? apps
        .map(
          (app) => `<section class="app">
<h3>${escapeHtml(app.client_name)}</h3>
${appSettings(app)}
<form method="post" action="/account/delete-app"><input type="hidden" name="client" value="${escapeHtml(app.client_id)}"><button type="submit" class="link">Delete this app</button></form>
</section>`
        )
        .join('\n')
    : ''
}
${appMessage ? `<p class="notice" role="alert">${escapeHtml(appMessage)}</p>` : ''}
${
  apps.length < MAX_APPS
    ? `<form method="post" action="/account/add-app" class="stack">
  <label for="app-name">App name</label>
  <input id="app-name" name="name" required maxlength="80">
  <label for="app-callback">Callback URL the app shows you</label>
  <input id="app-callback" name="redirect_uri" type="url" required>
  <button type="submit">Set up the app</button>
</form>`
    : `<p>That is ${MAX_APPS} apps, the most one account keeps; delete one to add another.</p>`
}
<h2>Leave</h2>
<form method="post" action="/account/signout" class="quiet"><button type="submit" class="link">Sign out</button></form>
<form method="post" action="/account/delete" class="stack">
  <p>Deleting your account disconnects every app, deletes the apps you set up and the record of your calls, and signs you out. If your record is very long, any calls left over are hidden at once and expire within 45 days. Your Weekly Thing subscription is not touched.</p>
  <label><input type="checkbox" name="confirm" value="yes" required> Yes, delete my thingelstad.com MCP account</label>
  <button type="submit" class="danger">Delete my account</button>
</form>`
    })
  );
}

async function deleteApp(store, account, clientId) {
  for (const connection of await listConnections(store, account)) {
    if (connection.client_id === clientId) await revokeConnection(store, account, connection.connection);
  }
  await store.delete(`client#${sha256(clientId)}`, 'meta');
  await store.delete(`acct#${account}`, `app#${clientId}`);
}

// Time a deletion may spend on the call record before it answers, under the
// web function's 58 seconds (infra/mcp.yaml).
const CALL_PURGE_MS = 15_000;

/**
 * Deletes the account. Access goes first and in full (apps, connections,
 * sessions, the profile), so a deleted account stops working at once. Then
 * the call record, as much as the time allows: a long one (up to 22,500 rows
 * in one partition) can outlast a request. Rows left behind are never shown,
 * since the dashboard reads only calls after its profile was created, and
 * each expires on its own 45-day ttl. Returns whether the record is all gone.
 */
export async function deleteAccount(store, account, { budgetMs = CALL_PURGE_MS } = {}) {
  const pk = `acct#${account}`;
  for (const app of await store.query(pk, 'app#', { limit: Infinity })) await deleteApp(store, account, app.client_id);
  for (const connection of await listConnections(store, account)) {
    await revokeConnection(store, account, connection.connection);
  }
  for (const session of await store.query(pk, 'session#', { limit: Infinity })) {
    await store.delete(session.sk, 'meta');
    await store.delete(pk, session.sk);
  }
  await store.delete(pk, 'profile');
  const stopAt = Date.now() + budgetMs;
  while (Date.now() < stopAt) {
    const rows = await store.query(pk, '', { limit: 500 });
    if (!rows.length) return true;
    await store.deleteMany(rows);
  }
  return false;
}

const NOTICES = {
  disconnected: 'Disconnected.',
  app: 'The app is set up: give it the values below.',
  'app-deleted': 'The app is deleted, and anything it had connected is disconnected.'
};

/** GET /account/ */
export async function accountPage(deps, request) {
  const account = await sessionAccount(deps.store, request);
  const notice = request.query.get('notice') || '';
  if (!account) {
    return notice === 'deleted'
      ? signinPage({ message: 'Your account is deleted. Thank you for reading.' })
      : signinPage();
  }
  return dashboard(deps, account, NOTICES[notice] || '');
}

/** POST /account/<step> */
export async function accountStep(deps, request, step) {
  if (!sameOrigin(request, ISSUER))
    return html(403, page({ title: TITLE, body: '<p>That form did not come from this site.</p>' }));
  const form = formBody(request);
  switch (step) {
    case 'email': {
      const { id, cookies } = await startFlow(deps.store, request, { kind: 'account' });
      const result = await requestCode(
        deps,
        request,
        { id, kind: 'account' },
        {
          email: form.get('email'),
          turnstileToken: form.get('cf-turnstile-response'),
          action: 'mcp-account'
        }
      );
      const reply = result.ok
        ? codePage(result.flow)
        : signinPage({ message: result.message, email: form.get('email') || '' });
      reply.cookies = cookies;
      return reply;
    }
    case 'code': {
      const flow = await loadFlow(deps.store, request, form.get('flow'));
      if (!flow || flow.kind !== 'account' || !flow.email) {
        return signinPage({ message: 'That sign-in has expired. Start again.' });
      }
      const result = await verifyCode(deps, request, flow, form.get('code'));
      if (!result.ok)
        return result.spent ? signinPage({ message: result.message }) : codePage(flow, { message: result.message });
      await endFlow(deps.store, flow);
      return redirect('/account/', [await createSession(deps.store, result.account.account)]);
    }
    case 'disconnect': {
      const account = await sessionAccount(deps.store, request);
      if (!account) return signinPage();
      const connection = form.get('connection') || '';
      if (/^[A-Za-z0-9_-]{8,40}$/.test(connection)) await revokeConnection(deps.store, account.account, connection);
      return redirect('/account/?notice=disconnected');
    }
    case 'signout':
      return redirect('/account/', [await endSession(deps.store, request)]);
    case 'add-app': {
      const account = await sessionAccount(deps.store, request);
      if (!account) return signinPage();
      const apps = await deps.store.query(`acct#${account.account}`, 'app#');
      if (apps.length >= MAX_APPS) return dashboard(deps, account, '', { appMessage: `${MAX_APPS} apps is the most.` });
      try {
        const client = await registerClient(
          deps.store,
          { client_name: form.get('name'), redirect_uris: [String(form.get('redirect_uri') || '').trim()] },
          { owner: account.account }
        );
        await deps.store.put({
          pk: `acct#${account.account}`,
          sk: `app#${client.client_id}`,
          client_id: client.client_id,
          client_name: client.client_name,
          redirect_uris: client.redirect_uris
        });
      } catch (error) {
        if (!(error instanceof ClientError)) throw error;
        return dashboard(deps, account, '', { appMessage: error.message });
      }
      return redirect('/account/?notice=app');
    }
    case 'delete-app': {
      const account = await sessionAccount(deps.store, request);
      if (!account) return signinPage();
      const clientId = String(form.get('client') || '');
      const app = /^dcr_[A-Za-z0-9_-]{16,64}$/.test(clientId)
        ? await deps.store.get(`acct#${account.account}`, `app#${clientId}`)
        : null;
      if (app) {
        await deleteApp(deps.store, account.account, clientId);
      }
      return redirect('/account/?notice=app-deleted');
    }
    case 'delete': {
      const account = await sessionAccount(deps.store, request);
      if (!account) return signinPage();
      if (form.get('confirm') !== 'yes') return dashboard(deps, account, 'Tick the box to delete the account.');
      const complete = await deleteAccount(deps.store, account.account);
      if (!complete) log('warn', 'account_delete_calls_left', { reason: 'time budget' });
      return redirect('/account/?notice=deleted', [await endSession(deps.store, request)]);
    }
    default:
      return html(404, page({ title: TITLE, body: '<p>Not found.</p>' }));
  }
}
