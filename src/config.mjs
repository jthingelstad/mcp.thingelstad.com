// What the server is and where it lives. Everything a deploy can change comes
// from the environment the stack sets (infra/mcp.yaml); the defaults are
// production's, so a test or a local run needs no setup.
import pkg from '../package.json' with { type: 'json' };

export const ISSUER = process.env.MCP_ISSUER || 'https://mcp.thingelstad.com';
// RFC 8707: every token is bound to this one resource.
export const RESOURCE = `${ISSUER}/mcp`;
export const SCOPE = 'archive:read';
export const PACKAGE_VERSION = pkg.version;

export const SERVER_NAME = 'thingelstad';
export const SERVER_TITLE = 'thingelstad.com MCP';
export const URI_SCHEME = 'thingelstad';

export const ACCESS_TOKEN_SECONDS = 3600;
// A connection lives while it is used: each refresh pushes this out again.
export const CONNECTION_IDLE_SECONDS = 30 * 86400;
export const SESSION_SECONDS = 30 * 86400;
// A member's subscription is looked up again at a refresh once this old.
export const MEMBERSHIP_RECHECK_SECONDS = 9 * 86400;
// The one sign-in standard (Jamie, 2026-12-24), the same numbers in every
// product that mails a code. Change them everywhere or nowhere.
export const SIGNIN_CODE_SECONDS = 900;
export const SIGNIN_CODE_ATTEMPTS = 5;
// Codes asked for in an hour: from one network for one address, for one
// address from everywhere, from one network for any address, and all together
// for addresses with no account here yet. A network is an IPv4 address or an
// IPv6 /64.
export const SIGNIN_CODES_PER_PLACE = 5;
export const SIGNIN_CODES_PER_ADDRESS = 20;
export const SIGNIN_CODES_PER_NETWORK = 20;
export const SIGNIN_CODES_NEW_ADDRESSES = 200;
// Wrong codes in a day for one address: from one network, and from everywhere.
export const WRONG_CODES_PER_PLACE = 20;
export const WRONG_CODES_PER_ADDRESS = 100;
// A registered client nobody has connected with is forgotten after this long.
export const UNUSED_CLIENT_SECONDS = 30 * 86400;
export const PENDING_SECONDS = 1800;
export const AUTH_CODE_SECONDS = 300;
// How long a used code is remembered, so that a second use can end the
// connection the first one made (RFC 6749 4.1.2).
export const SPENT_CODE_SECONDS = 86400;

export const DAILY_QUOTA = Number(process.env.MCP_DAILY_QUOTA || 500);
export const HOURLY_LIMIT = Number(process.env.MCP_HOURLY_LIMIT || 300);
export const RESULT_MAX_CHARS = 48000;
// Everything one MCP request waits on upstream (the Librarian, photo hosts)
// shares this budget, so the request can still answer, record the call and
// refund it before the web function's 58 seconds (infra/mcp.yaml) run out.
// 22 seconds was too short: on 2026-12-06 a find_evidence call reached a
// Librarian instance still loading its corpora from S3, which answered in 22.7
// seconds, after this server had given up and refunded.
export const UPSTREAM_BUDGET_MS = 50_000;
export const AUDIT_DAYS = 45;
// Asking for a sign-in code answers no sooner than this, whether or not the
// address subscribes: only a subscriber's request waits on a mail being sent,
// and without a floor the time to answer would say which it was.
export const SIGNIN_FLOOR_MS = 1000;

export const OWNER_EMAILS = (process.env.MCP_OWNER_EMAILS || 'jamie@thingelstad.com')
  .split(',')
  .map((email) => email.trim().toLowerCase())
  .filter(Boolean);

export const SIGNIN_FROM = process.env.MCP_SIGNIN_FROM || 'thingelstad.com MCP <mcp@thingelstad.com>';
// The stack parameter TurnstileMode, enforce in production since 2026-12-06;
// anything else, a local run included, is off.
export const TURNSTILE_MODE = process.env.MCP_TURNSTILE_MODE === 'enforce' ? 'enforce' : 'off';
export const TURNSTILE_SITE_KEY = process.env.MCP_TURNSTILE_SITE_KEY || '';

export const WEEKLY_URL = 'https://weekly.thingelstad.com/';
