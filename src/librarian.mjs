// The Librarian's tools/v1 contract, called with SigV4 straight to its live
// Web Function endpoint (librarian-thing apps/librarian/AGENTS.md, "tools/v1").
// The Librarian owns the tools and renders their results under the budget
// named here; this server serves what comes back.
import { SignatureV4 } from '@smithy/signature-v4';
import { HttpRequest } from '@smithy/protocol-http';
import { Sha256 } from '@aws-crypto/sha256-js';
import { defaultProvider } from '@aws-sdk/credential-provider-node';

export class LibrarianUnavailable extends Error {}

// A 400: tools/v1 refused what this server sent. A bug here, never an outage.
export class LibrarianRejected extends Error {}

// The time left before deadline (an epoch ms), capped at capMs; throws when
// too little is left to be worth asking.
function timeLeft(deadline, capMs) {
  const left = Math.min(capMs, (deadline ?? Infinity) - Date.now());
  if (left < 1000) throw new LibrarianUnavailable('out_of_time');
  return left;
}

export function makeLibrarian({
  endpoint = process.env.MCP_LIBRARIAN_ENDPOINT,
  region = process.env.AWS_REGION || 'us-east-1',
  credentials = defaultProvider(),
  fetchImpl = fetch,
  listTtlMs = 300_000
} = {}) {
  const signer = new SignatureV4({ service: 'lambda', region, credentials, sha256: Sha256 });
  let listed = null;
  let listedAt = 0;

  async function post(payload, timeoutMs) {
    if (!endpoint) throw new LibrarianUnavailable('not_configured');
    const url = new URL('/tools/v1', endpoint);
    const body = JSON.stringify(payload);
    const signed = await signer.sign(
      new HttpRequest({
        method: 'POST',
        protocol: 'https:',
        hostname: url.hostname,
        path: url.pathname,
        headers: { host: url.hostname, 'content-type': 'application/json' },
        body
      })
    );
    let response;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: signed.headers,
        body,
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (error) {
      throw new LibrarianUnavailable(error?.name === 'TimeoutError' ? 'timeout' : 'unreachable');
    }
    let reply;
    try {
      reply = await response.json();
    } catch {
      throw new LibrarianUnavailable(`status_${response.status}`);
    }
    return { status: response.status, reply };
  }

  return {
    /**
     * The declared tools, kept five minutes; a stale copy beats none, and is
     * then kept half a minute more, so an outage does not slow every call.
     * maxAgeMs asks for a newer copy than that.
     */
    async list({ deadline, maxAgeMs = listTtlMs } = {}) {
      if (listed && Date.now() - listedAt < maxAgeMs) return listed;
      try {
        const { status, reply } = await post({ action: 'list' }, timeLeft(deadline, 10_000));
        if (status !== 200 || !Array.isArray(reply.tools)) throw new LibrarianUnavailable(`status_${status}`);
        listed = reply;
        listedAt = Date.now();
      } catch (error) {
        if (!listed) throw error;
        listedAt = Math.max(listedAt, Date.now() - listTtlMs + 30_000);
      }
      return listed;
    },
    /**
     * One tool call. Resolves { outcome, is_error, truncated, text, structured }
     * or { unknown: message } for a name the Librarian does not serve.
     */
    async call(name, args, { caller, maxChars, serverVersion, deadline }) {
      const { status, reply } = await post(
        {
          action: 'call',
          name,
          arguments: args,
          caller,
          render: { max_chars: maxChars, server_version: serverVersion }
        },
        timeLeft(deadline, 55_000)
      );
      if (status === 404 && reply?.error?.code === 'unknown_tool') return { unknown: reply.error.message };
      // Name the Librarian's code so the log says which.
      const code = typeof reply?.error?.code === 'string' ? `_${reply.error.code.slice(0, 40)}` : '';
      if (status === 400) throw new LibrarianRejected(`status_400${code}`);
      if (status !== 200 || typeof reply?.text !== 'string') throw new LibrarianUnavailable(`status_${status}${code}`);
      return reply;
    }
  };
}
