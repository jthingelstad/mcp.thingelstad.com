# mcp.thingelstad.com

The thingelstad.com MCP: Jamie Thingelstad's archive for AI clients, through
the [Model Context Protocol](https://modelcontextprotocol.io). The Weekly
Thing, the blog, the Another Thing podcast, Things I've built and Linking
Things, with the [Escaping Things](https://escape.thingelstad.com/) escape room
log, searched, read and cited by Claude, ChatGPT, Claude Code, Codex or any MCP
client.

```
https://mcp.thingelstad.com/mcp
```

Readers of [The Weekly Thing](https://weekly.thingelstad.com/) sign in with
the address they subscribe with and a six-digit code. The pages at
[mcp.thingelstad.com](https://mcp.thingelstad.com/) say how to connect each
client, list every tool, and let a reader see and manage their account.

## What this repository holds

The front door, not the archive. This server owns the protocol, the OAuth
server, the accounts, the sign-in mail, quotas, the call record, the pages and
the server card. The tools themselves (their behaviour, arguments and limits)
belong to the Librarian in
[`librarian-thing`](https://github.com/jthingelstad/librarian-thing), which
this server calls over its IAM-signed `tools/v1` contract. The Escaping Things
tools are this server's own, over escape's public
[`/rooms.json`](https://escape.thingelstad.com/rooms.json) (version 1).

| Path | What |
| --- | --- |
| `src/mcp/` | The MCP endpoint: both protocol eras, tools, resources, prompts, `view_photo`, the Escaping Things tools (`escape.mjs`) |
| `src/oauth/` | Authorization server: metadata, `/authorize`, `/token`, client registration and metadata documents |
| `src/signin.mjs`, `src/account.mjs` | Sign-in by emailed code, the account page |
| `src/records.mjs`, `src/store.mjs` | Everything kept, in one DynamoDB table |
| `src/librarian.mjs` | The `tools/v1` client (SigV4) |
| `src/pages/` | The public pages |
| `site/` | CSS, the shared type and the sites list (vendored, see below) |
| `infra/` | CloudFormation: the code bucket, then the app stack |
| `tools/` | Build, deploy, dev server, shared-file sync, the Escaping Things test pin |

## Protocol

- MCP 2026-07-28 (stateless, `server/discover`), and 2025-11-25, 2025-06-18
  and 2025-03-26 for clients that start with `initialize`. Streamable HTTP,
  JSON replies, no server-sent streams.
- OAuth 2.1 with PKCE (S256), Client ID Metadata Documents first and Dynamic
  Client Registration for clients without one. Public clients only. Tokens are
  bound to the resource `https://mcp.thingelstad.com/mcp` (RFC 8707).
- Discovery: `/.well-known/oauth-protected-resource/mcp`,
  `/.well-known/oauth-authorization-server`, and the server card at
  `/mcp/server-card`.

## Working on it

Node 24.

```sh
npm ci
npm run check      # sites:check, format, lint, tests, build
npm run dev        # http://127.0.0.1:4320 with a fake Librarian; codes print to the console
MCP_DEV_LIBRARIAN=live npm run dev   # the real Librarian (needs AWS credentials)
```

`npm run sites:sync` refreshes `site/sites.json`, `site/tokens.css` and the
fonts from the shared copy beside this repository
(`thingelstad.com/shared/`); `sites:check` fails when they drift.

## Deploying

`npm run deploy:plan` prints the change sets; `npm run deploy:apply` deploys
from a clean checkout of `main`. The deploy builds a deterministic zip,
uploads it by its SHA-256, deploys both stacks, writes CloudFront's grant on
the web function endpoint, and smoke-tests `/health?probe=librarian`.
`AGENTS.md` has the detail.

## Fonts

Inter and Inter Tight are under the SIL Open Font License
(`site/fonts/OFL-*.txt`).
