// Which redirect URIs a client may register (src/oauth/clients.mjs). The rule
// is a refusal list, because a native client's own scheme cannot be known
// ahead of time (RFC 8252 7.1): these tests pin what is refused and what
// honest clients keep.
import test from 'node:test';
import assert from 'node:assert/strict';
import { acceptableRedirectUri, redirectMatches } from '../src/oauth/clients.mjs';
import { sha256 } from '../src/records.mjs';
import { makeClient, makeDeps, pkce } from './support/harness.mjs';

const TAB = String.fromCharCode(9);
const NEWLINE = String.fromCharCode(10);
const NUL = String.fromCharCode(0);
const BACKSLASH = String.fromCharCode(92);

test('honest clients keep their redirect URIs: https, loopback http, an app scheme', () => {
  for (const uri of [
    'https://claude.ai/api/mcp/auth_callback',
    'https://chatgpt.com/connector_platform_oauth_redirect',
    'https://vscode.dev/redirect',
    'https://example.com:8443/cb?tenant=a',
    'http://127.0.0.1:33418/callback',
    'http://127.0.0.1/callback',
    'http://localhost:5000/cb',
    'http://[::1]:7777/cb',
    'cursor://anysphere.cursor-mcp/oauth/callback',
    'vscode://vscode.github-authentication/did-authenticate',
    'com.example.app:/oauth2redirect',
    'com.example.app://callback',
    'ms-app://s-1-15-2-1234/',
    'msal12345678-abcd://auth',
    'myapp://cb'
  ]) {
    assert.equal(acceptableRedirectUri(uri), true, uri);
  }
});

test('http is for the loopback only, and no URI carries credentials', () => {
  for (const uri of [
    'http://example.com/cb',
    'http://127.0.0.2/cb',
    'http://localhost.example.com/cb',
    'http://127.0.0.1.example.com/cb',
    'http://localhost@example.com/cb',
    'https://user:pass@example.com/cb',
    'https://user@example.com/cb',
    'https://',
    'HTTP://EXAMPLE.COM/cb'
  ]) {
    assert.equal(acceptableRedirectUri(uri), false, uri);
  }
});

test('schemes the browser or the system answers itself are refused, in any case', () => {
  for (const uri of [
    'javascript:alert(1)',
    'JavaScript:alert(1)',
    'JAVASCRIPT://example.com/%0Aalert(1)',
    'vbscript:msgbox(1)',
    'data:text/html,<script>alert(1)</script>',
    'DATA:text/html;base64,PHNjcmlwdD4=',
    'file:///etc/passwd',
    'File://localhost/etc/passwd',
    'blob:https://example.com/0b9c-1',
    'about:blank',
    'about:srcdoc',
    'view-source:https://example.com/',
    'filesystem:https://example.com/temporary/x',
    'jar:https://example.com/x.jar!/',
    'resource://gre/modules/x',
    'chrome://settings/',
    'chrome-extension://abcdefghijklmnop/cb.html',
    'ftp://example.com/cb',
    'ws://example.com/cb',
    'wss://example.com/cb',
    'smb://example.com/share',
    'ssh://example.com',
    'mailto:someone@example.com',
    'MailTo:someone@example.com',
    'tel:+15555550100',
    'sms:+15555550100',
    'facetime:someone@example.com',
    'intent://scan/#Intent;scheme=zxing;end',
    'intent:x',
    'market://details?id=com.example',
    'itms-services://?action=download-manifest&url=https://example.com/m.plist',
    'itms-apps://apps.apple.com/app/id1',
    'shortcuts://run-shortcut?name=x',
    'x-apple.systempreferences:com.apple.preference.security',
    'ms-settings:privacy',
    'ms-msdt:/id PCWDiagnostic',
    'ms-msdt:id',
    'search-ms:query=x',
    'ms-officecmd:x',
    'ms-appinstaller:?source=https://example.com/x.msix',
    'magnet:?xt=urn:btih:abc',
    'urn:ietf:wg:oauth:2.0:oob',
    'bitcoin:1abc'
  ]) {
    assert.equal(acceptableRedirectUri(uri), false, uri);
  }
});

test('a URI is refused when the parser would read it differently from its text', () => {
  for (const uri of [
    ` javascript:alert(1)`,
    `java${TAB}script:alert(1)`,
    `java${NEWLINE}script:alert(1)`,
    `${NUL}javascript:alert(1)`,
    `https://example.com/cb `,
    `https://example.com/${TAB}cb`,
    `https://example.com/cb${NEWLINE}`,
    `https:${BACKSLASH}${BACKSLASH}example.com/cb`,
    `https://example.com${BACKSLASH}@evil.example/cb`,
    `http://127.0.0.1${BACKSLASH}@evil.example/cb`,
    'https://example.com/cb#frag',
    'https://example.com/cb#',
    'cursor://anysphere/cb#x',
    '',
    'not a url',
    '//example.com/cb',
    '/cb',
    `https://example.com/${'a'.repeat(2000)}`
  ]) {
    assert.equal(acceptableRedirectUri(uri), false, JSON.stringify(uri));
  }
  for (const value of [undefined, null, 7, {}, ['https://example.com/cb']]) {
    assert.equal(acceptableRedirectUri(value), false);
  }
});

test('registration refuses a client when any one redirect URI is refused', async () => {
  const client = makeClient(makeDeps());
  for (const bad of ['mailto:someone@example.com', 'INTENT://x', 'ms-settings:privacy', `java${TAB}script:alert(1)`]) {
    const reply = await client.request('POST', '/register', {
      json: { client_name: 'X', redirect_uris: ['https://example.com/cb', bad] }
    });
    assert.equal(reply.status, 400, JSON.stringify(bad));
    assert.equal(reply.json.error, 'invalid_client_metadata');
  }
});

test('a metadata document with a refused redirect URI cannot connect', async () => {
  const documentUrl = 'https://client.example.com/oauth/client.json';
  const deps = makeDeps({
    fetchImpl: async () =>
      Response.json({
        client_id: documentUrl,
        client_name: 'Example',
        redirect_uris: ['https://client.example.com/cb', 'tel:+15555550100']
      })
  });
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: documentUrl,
    redirect_uri: 'tel:+15555550100',
    code_challenge: pkce().challenge,
    code_challenge_method: 'S256'
  });
  const page = await makeClient(deps).request('GET', `/authorize?${query}`);
  assert.equal(page.status, 400);
  assert.equal(page.headers.location, undefined);
  assert.match(page.text, /no usable redirect_uris/);
});

test('a client registered before a scheme was refused cannot use it now', async () => {
  const deps = makeDeps();
  const clientId = 'dcr_registeredBeforeTheRule0';
  await deps.store.put({
    pk: `client#${sha256(clientId)}`,
    sk: 'meta',
    client_id: clientId,
    client_name: 'Old',
    redirect_uris: ['mailto:someone@example.com', 'https://example.com/cb'],
    kind: 'dcr'
  });
  const ask = (redirectUri) =>
    makeClient(deps).request(
      'GET',
      `/authorize?${new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: pkce().challenge,
        code_challenge_method: 'S256'
      })}`
    );
  const refused = await ask('mailto:someone@example.com');
  assert.equal(refused.status, 400);
  assert.equal(refused.headers.location, undefined);
  assert.match(refused.text, /redirect_uri is not one the app registered/);
  // Its good address still works.
  assert.equal((await ask('https://example.com/cb')).status, 200);
  assert.equal(redirectMatches(['http://127.0.0.1/cb'], 'http://127.0.0.1:5123/cb'), true);
  assert.equal(redirectMatches(['javascript:alert(1)'], 'javascript:alert(1)'), false);
});
