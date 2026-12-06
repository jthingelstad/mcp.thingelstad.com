// A local run on http://127.0.0.1:4320 with a memory store and a stand-in
// Librarian (two tools), so the pages, the sign-in and an MCP client can be
// tried with no AWS. Sign-in codes are printed here instead of emailed, and
// every address is let in as a subscriber. Set MCP_DEV_LIBRARIAN=live to call
// the real Librarian with your AWS credentials instead (read-only tools).
import { makeApp, listen } from '../src/http.mjs';
import { makeDispatch } from '../src/app.mjs';
import { memoryStore } from '../src/store.mjs';
import { makeLibrarian } from '../src/librarian.mjs';
import { fakeLibrarian } from '../test/support/fake-librarian.mjs';

process.env.PORT ||= '4320';
const live = process.env.MCP_DEV_LIBRARIAN === 'live';
const deps = {
  store: memoryStore(),
  librarian: live
    ? makeLibrarian({ endpoint: 'https://8x1x3xlsw8db1pkl.btq.lambda-web.us-east-1.on.aws' })
    : fakeLibrarian(),
  secrets: async () => ({}),
  turnstile: async () => ({ ok: true, skipped: true }),
  membership: async () => 'active',
  sendCode: async ({ to, code }) => console.log(`[dev] sign-in code for ${to}: ${code}`),
  fetchImpl: fetch
};
listen(makeApp(makeDispatch(deps)));
console.log(`[dev] http://127.0.0.1:${process.env.PORT}/ (librarian: ${live ? 'live' : 'fake'})`);
