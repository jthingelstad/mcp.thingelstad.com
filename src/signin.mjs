// Signing in by emailed code, shared by /authorize (connecting a client) and
// /account/ (managing connections). A flow is one sign-in under way: a
// pending record named by a random id the form carries, bound to the browser
// that started it by the __Host-mcp_flow cookie, so a flow id copied
// elsewhere is worthless.
//
// Only a Weekly Thing subscriber (active or premium in Buttondown) is sent a
// code; the owner is exempt. The page never says whether an address
// subscribes: a code arrives or it does not. Neither does the time it takes
// to answer (a floor, below), nor what a wrong code is told later (every
// address gets the same ten minutes).
import crypto from 'node:crypto';
import {
  PENDING_SECONDS,
  SIGNIN_CODE_ATTEMPTS,
  SIGNIN_CODE_SECONDS,
  SIGNIN_CODES_PER_ADDRESS,
  SIGNIN_CODES_PER_IP,
  SIGNIN_CODES_PER_PLACE,
  SIGNIN_FLOOR_MS
} from './config.mjs';
import { admits, MembershipUnavailable } from './buttondown.mjs';
import { log, errorName } from './log.mjs';
import {
  entitlementsFor,
  isOwner,
  normalizeEmail,
  nowSeconds,
  randomToken,
  saveAccount,
  sha256,
  underLimit,
  validEmail
} from './records.mjs';
import { viewerAddress } from './http.mjs';

export const FLOW_COOKIE = '__Host-mcp_flow';

function flowKey(id) {
  return `pending#${sha256(id)}`;
}

/**
 * Starts a flow; returns its id and the cookie that binds it. The cookie is
 * set again every time, with the same value and a fresh Max-Age, so it lives
 * as long as the newest flow and the browser's other flows stay bound to it.
 */
export async function startFlow(store, request, data) {
  let browser = request.cookies[FLOW_COOKIE];
  if (!browser || !/^[A-Za-z0-9_-]{20,64}$/.test(browser)) browser = randomToken(24);
  const cookies = [`${FLOW_COOKIE}=${browser}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${PENDING_SECONDS}`];
  const id = randomToken(18);
  await store.put({
    pk: flowKey(id),
    sk: 'meta',
    ...data,
    browser: sha256(browser),
    ttl: nowSeconds() + PENDING_SECONDS
  });
  return { id, cookies };
}

/** The flow a form names, if this browser started it. */
export async function loadFlow(store, request, id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{20,40}$/.test(id)) return null;
  const browser = request.cookies[FLOW_COOKIE];
  if (!browser) return null;
  const flow = await store.get(flowKey(id), 'meta');
  if (!flow || flow.browser !== sha256(browser)) return null;
  return { ...flow, id };
}

export async function updateFlow(store, flow, fields) {
  await store.update(flowKey(flow.id), 'meta', fields);
  return { ...flow, ...fields };
}

export async function endFlow(store, flow) {
  await store.delete(flowKey(flow.id), 'meta');
}

const codeHash = (flow, code) => sha256(`${flow.id}:${code}`);

// Waits out what is left of floorMs since started (performance.now()).
async function settle(started, floorMs) {
  const left = floorMs - (performance.now() - started);
  if (left > 0) await new Promise((resolve) => setTimeout(resolve, left));
}
const attemptsKey = (flow) => `count#code#${sha256(flow.id)}`;

/**
 * Sends a code when the address may sign in. Resolves { ok: true, flow } (the
 * same answer whether or not the address subscribes) or { ok: false, message }.
 */
export async function requestCode(deps, request, flow, { email: rawEmail, turnstileToken, action }) {
  const email = normalizeEmail(rawEmail);
  if (!validEmail(email)) return { ok: false, message: 'That does not look like an email address.' };
  const secrets = await deps.secrets();
  const remoteip = viewerAddress(request);
  const human = await deps.turnstile({ token: turnstileToken, action, remoteip, secret: secrets.turnstile_secret_key });
  if (!human.ok) {
    log('warn', 'signin_turnstile_refused', { reason: human.reason });
    return { ok: false, message: 'The check that you are a person did not pass. Try again.' };
  }
  if (remoteip && !(await underLimit(deps.store, `signin#ip#${sha256(remoteip)}`, SIGNIN_CODES_PER_IP, 3600))) {
    return { ok: false, message: 'Too many sign-ins from here this hour. Try again later.' };
  }
  // An address's codes are counted for each place that asks, so a stranger
  // who asks for a reader's address spends only their own five, and under a
  // ceiling for the address from everywhere, so the reader's inbox is not
  // filled from many places. A request with no viewer address counts as one
  // place. The place is counted first: a request refused there takes nothing
  // from the ceiling.
  const place = remoteip ? `signin#place#${sha256(`${email}\n${remoteip}`)}` : `signin#email#${sha256(email)}`;
  if (
    !(await underLimit(deps.store, place, SIGNIN_CODES_PER_PLACE, 3600)) ||
    !(await underLimit(deps.store, `signin#address#${sha256(email)}`, SIGNIN_CODES_PER_ADDRESS, 3600))
  ) {
    return { ok: false, message: 'Too many codes for that address this hour. Try again later.' };
  }

  // From here on the work depends on the address: a subscriber's request
  // sends a mail, anyone else's does not. Both answer at the floor.
  const started = performance.now();
  const floorMs = deps.signinFloorMs ?? SIGNIN_FLOOR_MS;

  let status = 'owner';
  if (!isOwner(email)) {
    try {
      status = await deps.membership(email, secrets.buttondown_api_key);
    } catch (error) {
      log('error', 'signin_membership_unavailable', { error_type: errorName(error), reason: error?.message });
      if (error instanceof MembershipUnavailable) {
        return {
          ok: false,
          message: 'The Weekly Thing subscriber list cannot be checked right now. Try again shortly.'
        };
      }
      throw error;
    }
  }

  // Every address gets the ten minutes, code or no code, so a wrong try is
  // told the same thing at the same time either way.
  const sent = { email, code_hash: null, code_expires: nowSeconds() + SIGNIN_CODE_SECONDS, status };
  if (status === 'owner' || admits(status)) {
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    sent.code_hash = codeHash(flow, code);
    // The wrong tries are counted for each code, not for the whole flow: a
    // reader who asks for another code (Change address) starts at none. Codes
    // themselves are limited above, for an address and the place asking.
    await deps.store.delete(attemptsKey(flow), 'attempts');
    try {
      await deps.sendCode({ to: email, code, clientName: flow.client_name || '' });
    } catch (error) {
      log('error', 'signin_code_unsent', { error_type: errorName(error) });
      await settle(started, floorMs);
      return { ok: false, message: 'The code could not be sent. Try again in a minute.' };
    }
    log('info', 'signin_code_sent', { kind: flow.kind });
  } else {
    log('info', 'signin_not_admitted', { kind: flow.kind, status });
  }
  const updated = await updateFlow(deps.store, flow, sent);
  await settle(started, floorMs);
  return { ok: true, flow: updated };
}

/** Checks a typed code. Resolves { ok: true, account } or { ok: false, message, spent }. */
export async function verifyCode(deps, flow, rawCode) {
  const code = String(rawCode || '').replace(/\D/g, '');
  const attempts = await deps.store.increment(attemptsKey(flow), 'attempts', {
    max: SIGNIN_CODE_ATTEMPTS,
    ttl: nowSeconds() + SIGNIN_CODE_SECONDS
  });
  if (attempts === null) {
    await endFlow(deps.store, flow);
    return { ok: false, spent: true, message: 'Too many wrong codes. Start again for a new one.' };
  }
  const good =
    code.length === 6 &&
    flow.code_hash &&
    flow.code_expires > nowSeconds() &&
    crypto.timingSafeEqual(Buffer.from(codeHash(flow, code)), Buffer.from(flow.code_hash));
  if (!good) {
    const expired = flow.code_expires > 0 && flow.code_expires <= nowSeconds();
    return {
      ok: false,
      message: expired
        ? 'That code has expired. Start again for a new one.'
        : 'That code is not right. Check the email and try again.'
    };
  }
  await updateFlow(deps.store, flow, { code_hash: null, code_expires: 0 });
  const status = flow.status === 'owner' ? 'active' : flow.status;
  const account = await saveAccount(deps.store, {
    email: flow.email,
    status,
    entitlements: entitlementsFor(flow.email, status)
  });
  log('info', 'signin_verified', { kind: flow.kind });
  return { ok: true, account };
}
