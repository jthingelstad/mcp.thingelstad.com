// POST /mcp: the Streamable HTTP transport, stateless, JSON replies only.
//
// Two eras are spoken. 2026-07-28 carries the protocol version and the
// client's capabilities on every request (_meta, with Mcp-Method and
// Mcp-Name headers that must match the body) and starts with
// server/discover. 2025-11-25, 2025-06-18 and 2025-03-26 start with
// initialize and send MCP-Protocol-Version after it.
//
// Every request needs a bearer token this server issued for this resource.
// tools/call and resources/read spend the reader's quota; a call that never
// ran (refused arguments, the Librarian unreachable) is given back.
import {
  ISSUER,
  PACKAGE_VERSION,
  RESOURCE,
  RESULT_MAX_CHARS,
  SERVER_NAME,
  SERVER_TITLE,
  UPSTREAM_BUDGET_MS
} from '../config.mjs';
import { json, jsonBody } from '../http.mjs';
import { log, errorName } from '../log.mjs';
import { LibrarianRejected, LibrarianUnavailable } from '../librarian.mjs';
import { challenge } from '../oauth/metadata.mjs';
import { authenticate, getAccount, recordCall, refundCall, spendCall, touchConnection, utcDay } from '../records.mjs';
import { INSTRUCTIONS } from './instructions.mjs';
import { getPrompt, listPrompts, PromptArgumentError } from './prompts.mjs';
import { fetchPhotos, VIEW_PHOTO_DECLARATION } from './photos.mjs';
import { ESCAPE_DECLARATIONS, isEscapeTool, runEscapeTool } from './escape.mjs';
import { listResources, parseResourceUri, readResource, RESOURCE_TEMPLATES, ResourceNotFound } from './resources.mjs';

export const MODERN_VERSION = '2026-07-28';
export const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
export const SUPPORTED_VERSIONS = [MODERN_VERSION, ...LEGACY_VERSIONS];
const META = 'io.modelcontextprotocol/';
export const QUOTA_ERROR = -32029;

const CACHEABLE = new Set([
  'server/discover',
  'tools/list',
  'resources/list',
  'resources/templates/list',
  'resources/read',
  'prompts/list'
]);

const rpcResult = (id, result) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id, code, message, data) => ({
  jsonrpc: '2.0',
  id: id ?? null,
  error: { code, message, ...(data === undefined ? {} : { data }) }
});

// ── The 2026-07-28 layer ─────────────────────────────────────────────────

export function isModern(message, versionHeader) {
  return (
    versionHeader === MODERN_VERSION ||
    message?.params?._meta?.[`${META}protocolVersion`] !== undefined ||
    message?.method === 'server/discover'
  );
}

function nameOf(message) {
  if (message.method === 'resources/read') return message.params?.uri;
  if (message.method === 'tools/call' || message.method === 'prompts/get') return message.params?.name;
  return null;
}

/** The transport refusal for a malformed 2026-07-28 request, or null. */
export function modernRefusal(message, headers) {
  const meta = message?.params?._meta;
  const version = meta?.[`${META}protocolVersion`];
  const capabilities = meta?.[`${META}clientCapabilities`];
  const refuse = (code, text, data) => ({ status: 400, payload: rpcError(message?.id, code, text, data) });
  if (typeof version !== 'string' || !capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) {
    return refuse(
      -32602,
      'Each request carries _meta protocolVersion and clientCapabilities on this protocol revision.'
    );
  }
  const name = nameOf(message);
  const nameHeader = headers['mcp-name'];
  const encoded = /^=\?base64\?(.*)\?=$/.exec(nameHeader || '');
  const nameMatches =
    name === null ||
    (typeof name === 'string' &&
      (encoded ? Buffer.from(encoded[1], 'base64').toString('utf8') === name : nameHeader === name));
  if (headers['mcp-protocol-version'] !== version || headers['mcp-method'] !== message.method || !nameMatches) {
    return refuse(-32020, 'The MCP-Protocol-Version, Mcp-Method and Mcp-Name headers must match the request body.');
  }
  if (version !== MODERN_VERSION) {
    return refuse(-32022, 'Unsupported protocol version.', { supported: SUPPORTED_VERSIONS, requested: version });
  }
  return null;
}

function modernReply(reply, method) {
  const result = reply.payload?.result;
  if (result) {
    result.resultType = 'complete';
    // The archive reads the same for every reader.
    if (CACHEABLE.has(method)) Object.assign(result, { ttlMs: 60_000, cacheScope: 'public' });
  } else if (reply.payload?.error?.code === -32601 && method !== 'tools/call') {
    reply.status = 404;
  }
  return reply;
}

// ── One reader's request ─────────────────────────────────────────────────

function serverInfo(version) {
  return {
    name: SERVER_NAME,
    title: SERVER_TITLE,
    version,
    description:
      "Jamie Thingelstad's archive: The Weekly Thing, the blog, the Another Thing podcast, Things I've built and Linking Things, with Escaping Things, the family escape room team's log.",
    websiteUrl: `${ISSUER}/`,
    icons: [{ src: `${ISSUER}/assets/icon.svg`, mimeType: 'image/svg+xml', sizes: ['any'] }]
  };
}

const CAPABILITIES = {
  tools: { listChanged: false },
  resources: { subscribe: false, listChanged: false },
  prompts: { listChanged: false }
};

let latestResources = null;
let latestResourcesAt = 0;

function makeSession(deps, request, token, account, protocol) {
  const caller = {
    account: account.account,
    client: String(token.connectionRecord.client_name || token.client_id || '').slice(0, 120),
    entitlements: account.entitlements || []
  };
  // One budget for every upstream wait in this request: a resource read's
  // continuations and view_photo's fetches share it.
  const deadline = Date.now() + UPSTREAM_BUDGET_MS;
  let listing = null;
  const tools = async () => (listing ||= await deps.librarian.list({ deadline }));
  const version = async () => `${PACKAGE_VERSION}+tools.${String((await tools()).fingerprint || '').slice(0, 8)}`;
  const runTool = async (name, args) => {
    const reply = await deps.librarian.call(name, args, {
      caller,
      maxChars: RESULT_MAX_CHARS,
      serverVersion: await version(),
      deadline
    });
    if (reply.unknown) throw new ResourceNotFound(reply.unknown);
    return reply;
  };

  // Spends one call, runs work, audits it, and refunds what never ran.
  async function metered(id, kind, name, args, work) {
    const spent = await spendCall(deps.store, account.account, account.entitlements);
    if (!spent.ok) {
      const resets =
        spent.window === 'day' ? `${utcDay(new Date(Date.now() + 86_400_000))}T00:00:00Z` : 'the top of the hour';
      return {
        status: 200,
        payload: rpcError(
          id,
          QUOTA_ERROR,
          spent.window === 'day'
            ? `Today's ${spent.limit} calls are used; the allowance resets at midnight UTC.`
            : `${spent.limit} calls in one hour is the limit; try again after the top of the hour.`,
          { limit: spent.limit, window: spent.window, resets_at: resets, account: `${ISSUER}/account/` }
        )
      };
    }
    const started = Date.now();
    let outcome = 'failed';
    let refund = false;
    let resultChars = 0;
    let truncated = false;
    try {
      const done = await work();
      ({ outcome } = done);
      refund = Boolean(done.refund);
      resultChars = done.resultChars || 0;
      truncated = Boolean(done.truncated);
      return done.reply;
    } catch (error) {
      refund = true;
      outcome = error instanceof LibrarianUnavailable ? 'unavailable' : 'failed';
      throw error;
    } finally {
      if (refund) await refundCall(deps.store, spent).catch(() => {});
      await recordCall(deps.store, {
        account: account.account,
        requestId: request.requestId,
        kind,
        name,
        arguments: args,
        outcome,
        durationMs: Date.now() - started,
        resultChars,
        truncated,
        clientId: token.client_id,
        connection: token.connection,
        protocol,
        serverVersion: listing
          ? `${PACKAGE_VERSION}+tools.${String(listing.fingerprint || '').slice(0, 8)}`
          : PACKAGE_VERSION
      }).catch((error) => log('error', 'audit_failed', { error_type: errorName(error) }));
      log('info', 'mcp_call', { kind, name: String(name).slice(0, 80), outcome, ms: Date.now() - started, refund });
    }
  }

  async function callTool(id, params) {
    const name = params?.name;
    const args = params?.arguments ?? {};
    if (typeof name !== 'string' || !name) return { status: 200, payload: rpcError(id, -32602, 'name is required.') };
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      return { status: 200, payload: rpcError(id, -32602, 'arguments must be an object.') };
    }
    // Escaping Things is this server's own, read from escape.thingelstad.com,
    // so it answers even when the Librarian cannot.
    if (isEscapeTool(name)) {
      return metered(id, 'tool', name, args, async () => {
        const result = await runEscapeTool(name, args, {
          fetchImpl: deps.fetchImpl,
          deadline,
          serverVersion: await version().catch(() => PACKAGE_VERSION)
        });
        return {
          outcome: result.outcome,
          // As with view_photo: refused arguments and escape out of reach are not charged.
          refund: result.outcome === 'invalid_arguments' || result.outcome === 'unavailable',
          resultChars: result.text.length,
          truncated: result.truncated,
          reply: {
            status: 200,
            payload: rpcResult(id, {
              content: [{ type: 'text', text: result.text }],
              ...(result.structured && !result.isError ? { structuredContent: result.structured } : {}),
              isError: result.isError
            })
          }
        };
      });
    }
    // Photos come from Jamie's image hosts, so this too answers without the Librarian.
    if (name === VIEW_PHOTO_DECLARATION.name) {
      return metered(id, 'tool', name, args, async () => {
        const { photos, refused, failure } = await fetchPhotos(args.image_urls, {
          fetchImpl: deps.fetchImpl,
          deadline
        });
        const summary = {
          shown: photos.map(({ url, bytes, mimeType }) => ({ url, bytes, mime_type: mimeType })),
          refused,
          server_version: await version().catch(() => PACKAGE_VERSION)
        };
        return {
          outcome: failure || 'ok',
          // A call with unusable arguments, or one the photo hosts could not
          // answer, is not charged, as with the Librarian's tools.
          refund: failure === 'invalid_arguments' || failure === 'unavailable',
          resultChars: JSON.stringify(summary).length,
          reply: {
            status: 200,
            payload: rpcResult(id, {
              content: [
                ...photos.map((photo) => ({ type: 'image', data: photo.data, mimeType: photo.mimeType })),
                { type: 'text', text: JSON.stringify(summary) }
              ],
              ...(photos.length ? { structuredContent: summary } : {}),
              isError: photos.length === 0
            })
          }
        };
      });
    }
    const isRetired = async (message) => {
      const text = JSON.stringify({
        error: message,
        code: 'not_found',
        next: 'Fetch tools/list again and call the tool it names.',
        server_version: await version()
      });
      return { status: 200, payload: rpcResult(id, { content: [{ type: 'text', text }], isError: true }) };
    };
    const declared = (list) => list.tools.some((tool) => tool.name === name);
    let listed = await tools();
    if (!declared(listed)) {
      // Another instance may already list a tool this one's copy predates.
      listing = await deps.librarian.list({ deadline, maxAgeMs: 15_000 });
      listed = listing;
    }
    if (!declared(listed)) {
      const retired = listed.retired_tools?.[name];
      if (!retired) return { status: 200, payload: rpcError(id, -32602, `Unknown tool: ${name}`) };
      return isRetired(retired);
    }
    return metered(id, 'tool', name, args, async () => {
      let reply;
      try {
        reply = await runTool(name, args);
      } catch (error) {
        if (error instanceof LibrarianRejected) {
          log('error', 'librarian_rejected', { name: String(name).slice(0, 80), reason: error.message?.slice(0, 80) });
          const text = JSON.stringify({
            error:
              'This server sent the archive a request it refused. That is a bug in this server, not an outage, and it is logged. Nothing was counted against your allowance.',
            code: 'server_error',
            server_version: await version()
          });
          return {
            outcome: 'failed',
            refund: true,
            reply: { status: 200, payload: rpcResult(id, { content: [{ type: 'text', text }], isError: true }) }
          };
        }
        // Retired since this instance read the list: the Librarian says what replaced it.
        if (error instanceof ResourceNotFound) {
          return { outcome: 'tool_error', refund: true, reply: await isRetired(error.message) };
        }
        if (!(error instanceof LibrarianUnavailable)) throw error;
        log('error', 'librarian_unavailable', { reason: error.message?.slice(0, 80) });
        const text = JSON.stringify({
          error: 'The archive could not be reached. Nothing was counted against your allowance; try again shortly.',
          code: 'upstream_error',
          server_version: await version()
        });
        return {
          outcome: 'unavailable',
          refund: true,
          reply: { status: 200, payload: rpcResult(id, { content: [{ type: 'text', text }], isError: true }) }
        };
      }
      return {
        outcome: reply.outcome,
        refund: reply.outcome === 'invalid_arguments',
        resultChars: reply.text.length,
        truncated: reply.truncated,
        reply: {
          status: 200,
          payload: rpcResult(id, {
            content: [{ type: 'text', text: reply.text }],
            ...(reply.structured && !reply.is_error ? { structuredContent: reply.structured } : {}),
            isError: Boolean(reply.is_error)
          })
        }
      };
    });
  }

  async function readOne(id, params) {
    const uri = params?.uri;
    const resource = parseResourceUri(uri);
    if (!resource) {
      return {
        status: 200,
        payload: rpcError(id, -32602, `Resource not found: ${String(uri).slice(0, 200)}`, { uri })
      };
    }
    return metered(id, 'resource', `resource:${resource.kind}`, { uri }, async () => {
      try {
        const contents = await readResource(resource, runTool);
        return {
          outcome: 'ok',
          resultChars: contents.text.length,
          reply: { status: 200, payload: rpcResult(id, { contents: [contents] }) }
        };
      } catch (error) {
        if (!(error instanceof ResourceNotFound)) throw error;
        // As for tools/call: the Librarian ran, so only refused arguments are refunded.
        return {
          outcome: error.outcome || 'not_found',
          refund: error.outcome === 'invalid_arguments',
          reply: { status: 200, payload: rpcError(id, -32602, error.message, { uri }) }
        };
      }
    });
  }

  return {
    async dispatch(message, modern) {
      const { id, method } = message;
      const params = message.params || {};
      switch (method) {
        case 'initialize': {
          if (modern) {
            return {
              status: 200,
              payload: rpcError(id, -32601, 'This protocol revision starts with server/discover.')
            };
          }
          const asked = String(params.protocolVersion || '');
          return {
            status: 200,
            payload: rpcResult(id, {
              protocolVersion: LEGACY_VERSIONS.includes(asked) ? asked : LEGACY_VERSIONS[0],
              capabilities: CAPABILITIES,
              serverInfo: serverInfo(await version().catch(() => PACKAGE_VERSION)),
              instructions: INSTRUCTIONS
            })
          };
        }
        case 'server/discover':
          return {
            status: 200,
            payload: rpcResult(id, {
              supportedVersions: SUPPORTED_VERSIONS,
              capabilities: CAPABILITIES,
              instructions: INSTRUCTIONS,
              _meta: { [`${META}serverInfo`]: serverInfo(await version().catch(() => PACKAGE_VERSION)) }
            })
          };
        case 'ping':
          return { status: 200, payload: rpcResult(id, {}) };
        case 'tools/list': {
          let listed;
          try {
            listed = await tools();
          } catch (error) {
            if (!(error instanceof LibrarianUnavailable)) throw error;
            // The Escaping Things tools do not need the Librarian, so a client
            // connecting in an outage still finds them. serverInfo.version is
            // the bare package version until the Librarian answers, then gains
            // its +tools fingerprint, and that change tells a client to list again.
            log('error', 'librarian_unavailable', { reason: error.message?.slice(0, 80) });
            return { status: 200, payload: rpcResult(id, { tools: ESCAPE_DECLARATIONS }) };
          }
          // Every tool reads a closed archive: the same call reads the same.
          const declared = listed.tools.map((tool) => ({
            ...tool,
            annotations: { ...tool.annotations, readOnlyHint: true, idempotentHint: true }
          }));
          return {
            status: 200,
            payload: rpcResult(id, { tools: [...declared, VIEW_PHOTO_DECLARATION, ...ESCAPE_DECLARATIONS] })
          };
        }
        case 'tools/call':
          return callTool(id, params);
        case 'resources/list': {
          if (!latestResources || Date.now() - latestResourcesAt > 300_000) {
            // A failed read is not kept: the last good list stands, and the
            // next request asks again.
            const fresh = await listResources(runTool);
            if (fresh) {
              latestResources = fresh;
              latestResourcesAt = Date.now();
            }
          }
          return { status: 200, payload: rpcResult(id, { resources: latestResources || [] }) };
        }
        case 'resources/templates/list':
          return { status: 200, payload: rpcResult(id, { resourceTemplates: RESOURCE_TEMPLATES }) };
        case 'resources/read':
          return readOne(id, params);
        case 'prompts/list':
          return { status: 200, payload: rpcResult(id, { prompts: listPrompts() }) };
        case 'prompts/get': {
          try {
            const prompt = getPrompt(params.name, params.arguments);
            if (!prompt)
              return { status: 200, payload: rpcError(id, -32602, `Unknown prompt: ${String(params.name)}`) };
            return { status: 200, payload: rpcResult(id, prompt) };
          } catch (error) {
            if (error instanceof PromptArgumentError)
              return { status: 200, payload: rpcError(id, -32602, error.message) };
            throw error;
          }
        }
        default:
          return { status: 200, payload: rpcError(id, -32601, `Method not found: ${String(method).slice(0, 80)}`) };
      }
    }
  };
}

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-expose-headers': 'www-authenticate, mcp-protocol-version'
};

function reply(status, payload, headers = {}) {
  if (payload === null) return { status, headers: { ...CORS, ...headers }, body: '' };
  return json(status, payload, { ...CORS, ...headers });
}

/** The /mcp route. */
export async function handleMcp(deps, request) {
  if (request.method !== 'POST') {
    return reply(405, rpcError(null, -32000, 'This server answers POST only; it opens no event stream.'), {
      allow: 'POST, OPTIONS'
    });
  }
  // DNS rebinding: a browser page may call only over https (or from a
  // local development page); no Origin at all is a native client.
  const origin = request.headers.origin;
  if (origin && !/^(https:\/\/[^/]+|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?)$/.test(origin)) {
    return reply(403, rpcError(null, -32000, 'This Origin may not call the server.'));
  }
  const header = String(request.headers.authorization || '');
  const bearer = /^Bearer\s+(\S+)$/i.exec(header)?.[1] || '';
  const token = bearer ? await authenticate(deps.store, bearer) : null;
  if (!token || token.resource !== RESOURCE) {
    return reply(401, rpcError(null, -32001, 'Sign in: this server needs an OAuth access token.'), {
      'www-authenticate': challenge(bearer ? 'invalid_token' : '')
    });
  }
  const account = await getAccount(deps.store, token.account);
  if (!account) {
    return reply(401, rpcError(null, -32001, 'The account is gone; connect again.'), {
      'www-authenticate': challenge('invalid_token')
    });
  }

  const message = jsonBody(request);
  if (message === undefined) return reply(400, rpcError(null, -32700, 'The body is not JSON.'));
  if (Array.isArray(message)) return reply(400, rpcError(null, -32600, 'Batched requests are not supported.'));
  if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0') {
    return reply(400, rpcError(null, -32600, 'Expected a JSON-RPC 2.0 message.'));
  }
  // A notification or a response: accepted, nothing to say.
  if (typeof message.method !== 'string' || message.id === undefined || message.id === null) {
    return reply(202, null);
  }

  const versionHeader = request.headers['mcp-protocol-version'];
  const modern = isModern(message, versionHeader);
  if (modern) {
    const refused = modernRefusal(message, request.headers);
    if (refused) return reply(refused.status, refused.payload);
  } else if (message.method !== 'initialize' && versionHeader && !LEGACY_VERSIONS.includes(versionHeader)) {
    return reply(
      400,
      rpcError(message.id, -32600, `Unsupported MCP-Protocol-Version: ${String(versionHeader).slice(0, 40)}`, {
        supported: SUPPORTED_VERSIONS
      })
    );
  }

  const protocol = modern
    ? MODERN_VERSION
    : message.method === 'initialize'
      ? String(message.params?.protocolVersion || '').slice(0, 20)
      : String(versionHeader || LEGACY_VERSIONS.at(-1));
  const session = makeSession(deps, request, token, account, protocol);
  let answer;
  try {
    answer = await session.dispatch(message, modern);
  } catch (error) {
    if (error instanceof LibrarianRejected) {
      log('error', 'librarian_rejected', {
        method: String(message.method).slice(0, 40),
        reason: error.message?.slice(0, 80)
      });
      answer = {
        status: 200,
        payload: rpcError(message.id, -32603, 'This server sent the archive a request it refused: a bug here, logged.')
      };
    } else {
      if (!(error instanceof LibrarianUnavailable)) throw error;
      log('error', 'librarian_unavailable', { reason: error.message?.slice(0, 80) });
      answer = {
        status: 200,
        payload: rpcError(message.id, -32603, 'The archive is unavailable right now; try again shortly.')
      };
    }
  }
  if (modern) answer = modernReply(answer, message.method);
  await touchConnection(deps.store, token.connectionRecord).catch(() => {});
  return reply(answer.status, answer.payload);
}
