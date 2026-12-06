// Cloudflare Turnstile on the two sign-in forms. Each form names its action
// (mcp-signin on /authorize, mcp-account on /account/), and the answer must
// carry the same action and this hostname.
import { ISSUER, TURNSTILE_MODE } from './config.mjs';

const HOSTNAME = new URL(ISSUER).hostname;

export async function verifyTurnstile({ token, action, remoteip, secret, fetchImpl = fetch }) {
  if (TURNSTILE_MODE !== 'enforce') return { ok: true, skipped: true };
  if (!secret) return { ok: false, reason: 'not_configured' };
  if (!token || typeof token !== 'string' || token.length > 4096) return { ok: false, reason: 'missing' };
  const form = new URLSearchParams({ secret, response: token });
  if (remoteip) form.set('remoteip', remoteip);
  let outcome;
  try {
    const response = await fetchImpl('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(8000)
    });
    outcome = await response.json();
  } catch {
    return { ok: false, reason: 'unreachable' };
  }
  if (!outcome?.success) return { ok: false, reason: 'rejected' };
  if (outcome.hostname !== HOSTNAME) return { ok: false, reason: 'hostname' };
  if (outcome.action !== action) return { ok: false, reason: 'action' };
  return { ok: true };
}
