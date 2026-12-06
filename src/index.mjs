// The Web Function's entry: wire the production dependencies and listen.
import { makeApp, listen } from './http.mjs';
import { makeDispatch } from './app.mjs';
import { dynamoStore } from './store.mjs';
import { makeLibrarian } from './librarian.mjs';
import { runtimeSecret } from './secrets.mjs';
import { verifyTurnstile } from './turnstile.mjs';
import { lookupMembership } from './buttondown.mjs';
import { sendSigninCode } from './mail.mjs';

const table = process.env.MCP_TABLE;
if (!table) throw new Error('MCP_TABLE is not set');

const deps = {
  store: dynamoStore(table),
  librarian: makeLibrarian(),
  secrets: runtimeSecret,
  turnstile: (params) => verifyTurnstile(params),
  membership: (email, key) => lookupMembership(email, key),
  sendCode: (message) => sendSigninCode(message),
  fetchImpl: fetch
};

listen(makeApp(makeDispatch(deps)));
