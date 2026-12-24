# AGENTS.md: mcp.thingelstad.com

`CLAUDE.md` is a symlink to this file. The rules for the whole
`thingelstad.com/` tree are one level up in `../AGENTS.md`, and the AWS and
secret rules two levels up in `../../AGENTS.md`. The plan this server was
built from is `../librarian-thing/docs/PLAN-2026-12-06-mcp-thingelstad-com.md`.

## What it is

The thingelstad.com MCP: the public MCP server for Jamie's archive at
`https://mcp.thingelstad.com/mcp`, with its own OAuth server, accounts, sign-in
mail, quotas, call record and pages. It moved out of the Librarian on
2026-12-06 (Jamie: "it makes the MCP endpoint independent of ANY project I
have, it's own project… and that means I can enhance and improve it easier").
This repository is public.

**The boundary.** The Librarian owns its tools: what each does, its schema, its
limits, its errors. This server owns how they are served: the protocol, who may
call, how often, and what is kept. A Librarian tool change is a `librarian-thing`
change and appears here with no deploy (the tools list is read live and cached
five minutes). Never re-describe or re-validate a Librarian tool here.

This server has tools of its own too, listed after the Librarian's and spending
the same quota: `view_photo`, and since 2026-12-06 the Escaping Things tools
(`escape_rooms`, `escape_room`, `escape_stats`), which front a second backend
through its own contract (below). Those are this repository's to describe and
validate, and a change to one is a deploy here with a minor `version` bump.

## The tools/v1 contract

`src/librarian.mjs` posts JSON to the Librarian's web function endpoint
(`weekly-thing-librarian-web-archive`, endpoint `live`), signed with SigV4 for
the `lambda` service. The endpoint is IamAuth: the web role's identity policy
grants `lambda:InvokeWebFunctionEndpoint` on it. The contract is
`librarian-thing/apps/librarian/lambda/shared/tools-v1.mts`:

- `{action: 'list'}` gives `{contract, tools, retired_tools, fingerprint, librarian_version}`.
- `{action: 'call', name, arguments, caller: {account, client, entitlements}, render: {max_chars, server_version}}`
  gives `{outcome, is_error, truncated, text, structured?}`. `max_chars` must be
  4000 to the Librarian's maximum (this server sends 48000). A 400 means this
  server sent something the contract refuses; the error names its code
  (`status_400_bad_request`). It is a bug here, never an outage.
- `outcome` `invalid_arguments` and outages are refunded from the quota;
  `tool_error` is not. `view_photo` and the Escaping Things tools, this
  server's own, follow the same rule (Escaping Things below). For
  `view_photo`: no usable addresses is `invalid_arguments`, photo hosts that
  cannot answer is `unavailable`, and a photo that could not be shown is
  `tool_error`.

`test/support/fake-librarian.mjs` mirrors the live shapes (probed 2026-12-06).
When the contract changes, re-probe read-only and update the fake with it.

## The second backend: Escaping Things

`src/mcp/escape.mjs` reads `https://escape.thingelstad.com/rooms.json`, the open
data file `../escape.thingelstad.com` builds (`lib/open-data.js`): every played
room, newest first, with its players, place, result, awards, ratings and every
player's review. Public, CC BY-SA 4.0, no sign-in on escape's side; here the
tools sit behind the same Weekly Thing sign-in and quota as every other tool
(Jamie, 2026-12-06). The plan and Jamie's decisions are
`docs/PLAN-2026-12-06-escaping-things.md`.

- **The contract.** The file carries `version`; this server reads version 1
  (`ESCAPE_VERSIONS`) and refuses any other, saying so in the result
  (`unavailable`, refunded), never guessing. escape's `tests/open-data.test.cjs`
  pins every field read here and its `AGENTS.md` says the rule: adding a field
  is free, a rename, removal, retype or reorder is a new version. A new version
  is made in step: teach this server first, deploy, then move escape.
- **Fetching.** Kept in memory 15 minutes (one cache per warm function), so a
  room reaches the tools up to 15 minutes after escape deploys. Escape out of
  reach, a non-JSON body or an unknown version is `unavailable`; refused
  arguments are `invalid_arguments`; both are refunded, as for `view_photo`. A
  room that is not there is `tool_error` (`not_found`), charged. The escape
  tools do not need the Librarian, and answer while it is down; `tools/list`
  then lists them alone, and the full list returns with the Librarian.
- **Stray spaces.** Airtable keeps what was typed, so the file once carried
  the theme "Middle East " beside "Middle East". escape trims the file since
  2026-12-06, and `tidyRoom` trims again here (names, places, links; free text
  loses its trailing whitespace only), as do string arguments, so a value never
  splits in two.
- **Ids.** A room is `escape-<date>/<slug>`, from its page address
  (`/room/2026-08-18/zone-51/`). The public room number is shown but never an
  id: it is chronological order, so an earlier room added renumbers the rest.
- **escape_stats is the stats page.** It ports escape's `src/_data/stats.js`
  (and the player and room pages' win rates and average time left) to the
  file's shape. `tools/pin-escape-rooms.mjs`, run with the escape checkout
  beside this one, writes `test/support/escape-rooms.json` from escape's own
  code and `test/support/escape-stats-expected.json` from escape's own stats
  code over the same catalog, and refuses when the file alone cannot reproduce
  the stats page. `test/escape.test.mjs` holds the tool to those numbers. When
  escape changes how it counts, re-pin, and change `computeStats` to match.
- **Conventions.** Argument names and errors follow the Librarian's tools
  (`year`, `year_range`, `limit`, `offset`, `sort`; `{error, code, next}` with
  `bad_request`, `not_found`, `upstream_error`), so an agent reads one set. A
  `blog_url` on www.thingelstad.com is a post the Librarian holds, and
  `get_source` takes it as `id`: the server instructions say so.

## What is kept

One DynamoDB table, `mcp-thingelstad-com` (pk, sk, ttl). The key map is at the
top of `src/records.mjs`. Tokens, codes and sessions are stored only as their
SHA-256. A call's record keeps the tool, the **names** of its arguments (never
their values), the outcome and the app, for 45 days. The reader sees it on
`/account/`. Deleting an account removes its apps, connections, sessions and
profile first, so it stops working at once, then its call record for as long
as the request allows (15 seconds). A very long record (up to 22,500 rows in
one partition, about 1,000 deletes a second) can be left part done: those rows
are never shown, because the dashboard reads only calls after its profile was
created, and each expires on its own 45-day ttl.

A used authorization code is not deleted: its row is marked `spent_at`, kept a
day and given the connection it made. The code presented again is refused as
before, and that connection is closed, so its access and refresh tokens stop
working (RFC 6749 4.1.2), logged as `code_reuse_revoked`. Two exchanges of one
code that overlap end the same way: the second marks the row `replayed_at`,
and the first reads that in the write that names its connection. A sign-in
under way expires after 30 minutes and an unused authorization code after 5
(the table's `ttl`).

## Sign-in and membership

- A Weekly Thing subscriber (Buttondown `active` or `premium`) is sent a code;
  anyone else gets the same page and no code. `jamie@thingelstad.com` is the
  owner and exempt from the gate and the daily quota.
- Nothing else may say who subscribes either. Asking for a code answers no
  sooner than `SIGNIN_FLOOR_MS` (one second) for every address, because only a
  subscriber's request waits on SES; the tests turn the floor off
  (`signinFloorMs: 0` in the harness). Every address gets the code's fifteen
  minutes, so a wrong try reads "not right" and later "expired" at the same
  moments, code or no code. `test/signin-uniform.test.mjs` holds both.
- The limits are the one sign-in standard (Jamie, 2026-12-24: "I dont' want
  unique signin limit enforcement per"), the same in Elixir, Thingy, Release
  Notes and Road Sign Math. Never change one here alone. Codes in an hour
  (`requestCode`): 5 for one address from one network (an IPv4 address or an
  IPv6 /64), 20 for one address from everywhere, 20 from one network for any
  address, and 200 to addresses with no account yet (past that no code goes
  and the page does not say so, since only a subscriber gets that far; the log
  says `signin_new_address_ceiling`). A +tag, and dots at Gmail, count as the
  same address there, since they fill one inbox. Wrong codes in a day: 20 for
  one address from one network, 100 from everywhere (`verifyCode`), then no
  code is looked at; that counts the address as signed in with, since each
  spelling is its own account. A stranger who asks for a reader's address spends only
  their own five, so the reader can still sign in from elsewhere; the 20 keeps
  an inbox from being filled from many places. A request with no viewer
  address counts as one place. Either address limit reads "Too many codes for
  that address this hour." `test/signin-limits.test.mjs` holds the three.
  `test/turnstile-enforce.test.mjs` holds the Turnstile refusals when the mode
  is enforce (no token, a rejected one, another hostname, another action,
  siteverify out of reach: no code, no mail).
- Codes come from `mcp@thingelstad.com` through SES. The SES identity, DKIM and
  `bounce.thingelstad.com` MAIL FROM are in projects-sysadmin's
  `dns-thingelstad-com` stack, not here. The role may send only as that address.
- Membership is checked again at the nine-day refresh; a lapsed reader's
  connection ends there.
- Turnstile (`mcp-signin`, `mcp-account`) is the stack parameter
  `TurnstileMode`, enforced since 2026-12-06 (the shared widget "thingelstad.com
  sign-in and subscribe" lists mcp.thingelstad.com). Deploys keep the last value;
  `TURNSTILE_MODE=off` on a deploy turns it off.
- Quotas: 500 calls a day (twice that for supporting members) and 300 an hour.
- `/authorize` never redirects on its own. Anyone can register a client, so a
  redirect_uri that matches its client is still an address a stranger chose.
  A request refused before the reader has seen a page (a wrong response_type,
  no PKCE challenge, another resource) gets this server's error page, logged
  as `authorize_request_refused`. Only what the reader decides (the code after
  sign-in or consent, or Cancel) goes back to the client. Keep it that way:
  an automatic error redirect makes a link on this hostname an open redirector
  (RFC 9700 4.11.2).

## Secrets

`mcp-thingelstad-com-runtime` holds `buttondown_api_key` and
`turnstile_secret_key`. The stack creates it as `{}` and never writes it again;
Jamie places the values in the console. Never read it: the function reads it at
run time. Follow the Secret Safety rules in `../../AGENTS.md`.

## Registered clients

A registered client (`dcr_`) expires 30 days after it was registered if no
reader ever connected with it (`UNUSED_CLIENT_SECONDS`, the table's `ttl`).
Sending a reader to `/authorize` gives an unused client its 30 days again; the
first code exchanged with it clears the `ttl` for good and sets `used_at`
(`keepClient`; a renewal never writes to a row that has `used_at`), and a
refresh clears any `ttl` it finds. An app set up by hand on the account page
never has one. Rows registered before this rule have no `ttl` and stay.
`/register` takes 20 an hour from one address.

## Infrastructure

- `infra/code.yaml` (stack `mcp-thingelstad-com-code`): the code bucket.
  Lambda may read `native/*` only for this server's web function.
- `infra/mcp.yaml` (stack `mcp-thingelstad-com`): the table, the runtime
  secret, the web function (revision, `live` endpoint), the certificate
  (validated in the Route 53 zone from `dns-thingelstad-com`), CloudFront with
  the shared edge WAF (`edge-waf-WebAclArn`), and the access log
  (`/mcp-thingelstad-com/web-access`, kept 24 months like every site's, no IP,
  no query).
- CloudFront signs requests to the origin with OAC `always-amz-auth`. The
  reader's bearer token travels in `Authorization`, which reaches the origin
  only because it is in the dynamic cache policy's key (TTL 1 second, so it is
  never shared). A CloudFront Function rewrites `+` to `%20` in the query
  before signing. One response headers policy, on `/mcp`, `/token` and
  `/register`, puts the `WWW-Authenticate` challenge back when the origin's
  is lost, without overriding it. The account was at CloudFront's limit of 20
  response headers policies when this was built (2026-12-06; the quota is 30
  since 2026-12-07), so every security header (CSP, no framing, HSTS, nosniff,
  referrer) is the server's own, set on every response (`SECURITY_HEADERS` in
  `src/http.mjs`, at the HTTP boundary, errors and 413s included), where a test
  pins it. Keep it there rather than moving it into a CloudFront policy.
- Time: one request may wait 50 seconds upstream (`UPSTREAM_BUDGET_MS`), the
  web function stops at 58 and CloudFront waits 60, the most it allows without
  a quota increase. `test/deadline.test.mjs` holds the three in that order. The
  budget was 22 seconds until 1.2.0, and a Librarian instance still loading its
  corpora from S3 answered one `find_evidence` in 22.7 (2026-12-06). A timed-out
  call is refunded and never retried here: the Librarian may have done the
  work.
- Logs: a web function writes to `/aws/lambda-web/mcp-thingelstad-com-web.local`
  in the Region, and Lambda copies that into `/aws/lambda-web/mcp-thingelstad-com-web`.
  Both groups are in the stack and the role may write to both; without the
  `.local` one (until 1.2.0) nothing was logged.
- The `mcp` CNAME lives in projects-sysadmin's
  `config/dns-thingelstad-com-stack.yaml`, never in the console.
- No CloudWatch alarms (`../../AGENTS.md`). `/health?probe=librarian` is the
  check a Dagu job can call.

## Deploying

From Otto, as the `cloud-engineer` identity, on a clean `main`:

```sh
npm run deploy:plan    # change sets, printed and deleted
npm run deploy:apply   # both stacks, the CloudFront grant, the smoke test
```

If a first create fails, the stack sits in `ROLLBACK_COMPLETE` and the deploy
refuses it. The table and the runtime secret are `Retain`, so a failed create
can leave them behind under their fixed names: check that each is empty (the
secret's only version is the stack's `{}`), delete them (the secret with
`ForceDeleteWithoutRecovery`, so its name is free), delete the stack, and
deploy again.

The BuildId is the commit; the code object is `native/app/<sha256>.zip` and
the zip is deterministic, so the same tree uploads nothing new. After the
stack, the deploy writes the web function's resource policy (CloudFront may
invoke `live` from this distribution only) and refuses to replace a policy it
did not write.

## Checks

`npm run check` runs sites:check, Prettier, oxlint, the tests and the build.
CI also runs `npm audit` and cfn-lint. The tests drive the router as a client
does (`test/support/harness.mjs`): OAuth end to end, both protocol eras,
quotas, the account page and the pages, all in memory.

Verify a deploy with reads only: the pages, the metadata documents, the 401
challenge, `/health?probe=librarian`. Never sign in, send a code or create an
account as production QA (`../../AGENTS.md`); the real-client connects are
Jamie's.

## Conventions

- The pages follow the shared type (`site/tokens.css` from `../shared/`) and
  carry Jamie's h-card. They are out of the sites strip, like every site not
  listed in it.
- Tinylytics site 3910 ("thingelstad.com MCP", created 2026-12-06) counts the
  public pages only: home, connect and tools pass `analytics: true` to
  `page()`, which loads `site/analytics.js`, and that loads Tinylytics' shared
  script on the `mcp.thingelstad.com` hostname only. Never on sign-in,
  consent or the account page. The CSP allows `https://tinylytics.app` for
  scripts and connections.
- No italics on sans type. No em dashes in AWS names or descriptions.
- Write the account id as `<account>` in this repository's Markdown.
- Redirect URIs (`acceptableRedirectUri` in `src/oauth/clients.mjs`): https
  anywhere, http to the loopback only, or an app's own scheme (`cursor://`,
  `com.example.app:/`). An app's scheme cannot be known ahead of time (RFC 8252
  7.1), so the rule is a refusal list: schemes the browser or the system
  answers itself (`javascript:`, `data:`, `file:`, `mailto:`, `tel:`,
  `intent:`, `ms-settings:` and the rest of `BLOCKED_SCHEMES`). Never turn it
  into an allow list of https and dotted schemes: Cursor's has no dot.
  `test/redirect-uris.test.mjs` pins both sides.
