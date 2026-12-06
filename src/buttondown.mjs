// The gate: a Weekly Thing subscriber (active or premium) may sign in. This
// reads Buttondown; it never writes to it.
export class MembershipUnavailable extends Error {}

/** Buttondown's subscriber type, as the gate reads it. */
export function membershipStatus(subscriber) {
  if (!subscriber) return 'not_found';
  const type = String(subscriber.type || '').toLowerCase();
  if (type === 'unactivated') return 'unconfirmed';
  // A paying member first, whatever dates the history carries. A gift is a
  // membership someone else paid for (Jamie, 2026-11-04).
  if (type === 'premium' || type === 'gifted') return 'premium';
  // Churned is a lapsed paid membership: still a subscriber, still a reader.
  if (type === 'churned') return 'active';
  // Blocked (held by Buttondown's firewall), unsubscribed and disabled
  // addresses receive nothing, so they are not readers.
  if (['blocked', 'unsubscribed', 'disabled', 'removed'].includes(type) || subscriber.unsubscription_date) {
    return 'inactive';
  }
  return 'active';
}

export function admits(status) {
  return status === 'active' || status === 'premium';
}

/** Looks the address up; throws MembershipUnavailable when Buttondown cannot answer. */
export async function lookupMembership(email, apiKey, { fetchImpl = fetch, timeoutMs = 8000 } = {}) {
  if (!apiKey) throw new MembershipUnavailable('not_configured');
  let response;
  try {
    response = await fetchImpl(`https://api.buttondown.com/v1/subscribers/${encodeURIComponent(email)}`, {
      headers: { authorization: `Token ${apiKey}`, accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch {
    throw new MembershipUnavailable('unreachable');
  }
  if (response.status === 404) return 'not_found';
  if (!response.ok) throw new MembershipUnavailable(`status_${response.status}`);
  let subscriber;
  try {
    subscriber = await response.json();
  } catch {
    throw new MembershipUnavailable('unreadable');
  }
  return membershipStatus(subscriber);
}
