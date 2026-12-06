// The public pages: what the MCP is, how to connect, and what it offers.
// None of them knows who is reading, so the edge caches them.
import { DAILY_QUOTA, HOURLY_LIMIT, ISSUER, PACKAGE_VERSION, RESOURCE, SERVER_NAME, SERVER_TITLE } from '../config.mjs';
import { html, json } from '../http.mjs';
import { LEGACY_VERSIONS, MODERN_VERSION, SUPPORTED_VERSIONS } from '../mcp/server.mjs';
import { VIEW_PHOTO_DECLARATION } from '../mcp/photos.mjs';
import { ESCAPE_DECLARATIONS, ESCAPE_ROOMS_URL } from '../mcp/escape.mjs';
import { listPrompts } from '../mcp/prompts.mjs';
import { RESOURCE_TEMPLATES } from '../mcp/resources.mjs';
import { escapeHtml, page } from './layout.mjs';

const PUBLIC = { 'cache-control': 'public, max-age=300' };
const DESCRIPTION =
  "Jamie Thingelstad's archive for your AI: The Weekly Thing, the blog, the Another Thing podcast, Things I've built and Linking Things, with the Escaping Things escape room log, through the Model Context Protocol.";

function endpoint() {
  return `<p class="endpoint">${escapeHtml(RESOURCE)}</p>`;
}

export function homePage() {
  return html(
    200,
    page({
      title: SERVER_TITLE,
      current: '/',
      analytics: true,
      description: DESCRIPTION,
      body: `<h1>${SERVER_TITLE}</h1>
<p class="lede">Jamie Thingelstad's archive, for your AI. More than twenty years of <a href="https://weekly.thingelstad.com/?ref=mcp-about">The Weekly Thing</a>, <a href="https://www.thingelstad.com/?ref=mcp-about">the blog</a>, the <a href="https://another.thingelstad.com/?ref=mcp-about">Another Thing</a> podcast, <a href="https://thingelstad.xyz/?ref=mcp-about">Things I've built</a> and <a href="https://links.thingelstad.xyz/?ref=mcp-about">Linking Things</a>, with <a href="https://escape.thingelstad.com/?ref=mcp-about">Escaping Things</a>, the log of every escape room the family team has played, through the Model Context Protocol.</p>
<p>Add this address to Claude, ChatGPT, Claude Code, Codex or any MCP client:</p>
${endpoint()}
<p>Your AI can then search, read, count and trace across the archive, look at its photos, and link you to every source it uses. It reads; it never writes.</p>
<h2>Who can use it</h2>
<p>Subscribers to The Weekly Thing, free or paid. You sign in with the address you subscribe with and a six-digit code emailed from mcp@thingelstad.com; there is no password. Not a subscriber? <a href="https://weekly.thingelstad.com/?ref=mcp-about">Subscribe</a>, confirm, and come back.</p>
<h2>Things to ask</h2>
<ul>
  <li>What did Jamie publish on this day in past years?</li>
  <li>How has Jamie's thinking about RSS changed since 2017?</li>
  <li>Has Jamie ever linked to this site, and what did Jamie say about it?</li>
  <li>Show me photos of bike rides along Minnehaha Creek.</li>
  <li>What books was Jamie reading in 2024?</li>
  <li>Which escape rooms did the Escaping Things team rate highest, and what is their win rate?</li>
</ul>
<h2>Fair use</h2>
<p>Each reader has ${DAILY_QUOTA} calls a day (${DAILY_QUOTA * 2} for Weekly Thing supporting members) and at most ${HOURLY_LIMIT} in any hour. A busy research session uses a few dozen. <a href="/account/">Your account</a> shows today's count, your connected apps and your recent calls.</p>
<h2>What is kept</h2>
<p>For each call: when, which tool, the names of its arguments (never their values), the outcome and the app that made it. That record is yours to see on your account page, and it is deleted after 45 days. Your AI's conversation never reaches this server, only the calls it makes.</p>
<p><a href="/connect/">Connect your AI</a> · <a href="/tools/">See every tool</a></p>`
    }),
    PUBLIC
  );
}

export function connectPage() {
  const steps = (items) => `<ol class="steps">${items.map((item) => `<li>${item}</li>`).join('')}</ol>`;
  return html(
    200,
    page({
      title: `Connect · ${SERVER_TITLE}`,
      current: '/connect/',
      analytics: true,
      description: `How to connect Claude, ChatGPT, Claude Code, Codex or any MCP client to the ${SERVER_TITLE}.`,
      body: `<h1>Connect your AI</h1>
<p>Every client needs only the address. It finds the sign-in on its own: you enter your Weekly Thing address, then the six-digit code from the email.</p>
${endpoint()}
<h2>Claude (claude.ai and the apps)</h2>
${steps([
  '<strong>Settings → Connectors → Add custom connector</strong>, and paste the address.',
  'Claude walks you through sign-in: your Weekly Thing email, then the code (your Mac or iPhone offers it from the email).'
])}
<h2>ChatGPT</h2>
${steps([
  'Custom connectors need Developer mode, on the web: <strong>Settings → Apps → Advanced settings → Developer mode</strong>.',
  'Add a connector with the address, and sign in the same way.'
])}
<h2>Claude Code</h2>
<pre><code>claude mcp add --transport http ${SERVER_NAME} ${RESOURCE}</code></pre>
<p>Then run <code>/mcp</code> in Claude Code to sign in.</p>
<h2>Codex</h2>
<pre><code>codex mcp add ${SERVER_NAME} --url ${RESOURCE}
codex mcp login ${SERVER_NAME}</code></pre>
<h2>Any other MCP client</h2>
<p>The server speaks Streamable HTTP (protocol ${MODERN_VERSION}, and ${LEGACY_VERSIONS.join(', ')} for clients that start with <code>initialize</code>) with OAuth 2.1 discovery: point the client at the address. Clients identify themselves with a Client ID Metadata Document or register dynamically.</p>
<h2>Apps that ask for a client ID</h2>
<p>A few apps (AWS DevOps Agent, for one) do not sign up on their own: they show a callback URL and ask for a client ID and a set of addresses. Sign in to <a href="/account/">your account</a> and set the app up there; it gives you every value to copy back. Leave the client secret empty and turn PKCE on.</p>
<h2>Already connected to librarian.thingelstad.com?</h2>
<p>That was this server's old address. Add this one, sign in once, and remove the old connector.</p>`
    }),
    PUBLIC
  );
}

function toolItem(tool) {
  return `<li><h3>${escapeHtml(tool.title || tool.name)}</h3>
<p><code>${escapeHtml(tool.name)}</code></p>
<p>${escapeHtml(tool.description)}</p></li>`;
}

export async function toolsPage(deps) {
  let listed = null;
  try {
    listed = await deps.librarian.list();
  } catch {
    listed = null;
  }
  const tools = listed ? [...listed.tools, VIEW_PHOTO_DECLARATION] : [];
  const roomsUrl = new URL(ESCAPE_ROOMS_URL);
  const version = listed ? `${PACKAGE_VERSION}+tools.${String(listed.fingerprint).slice(0, 8)}` : PACKAGE_VERSION;
  return html(
    200,
    page({
      title: `Tools · ${SERVER_TITLE}`,
      current: '/tools/',
      analytics: true,
      description: `Every tool, resource and prompt the ${SERVER_TITLE} offers.`,
      body: `<h1>Tools</h1>
<p>What your AI can do with the archive: the same list it reads from the server (version ${escapeHtml(version)}).</p>
${
  tools.length
    ? `<ul class="tools">${tools.map(toolItem).join('\n')}</ul>`
    : '<p class="notice">The archive tool list cannot be read right now. Try again in a minute.</p>'
}
<h2>Escaping Things</h2>
<p><a href="https://escape.thingelstad.com/?ref=mcp-tools">Escaping Things</a> is the log of every escape room Jamie's family team has played: the results, the players, the places and every player's review. These tools read its open data file, <a href="${escapeHtml(roomsUrl.href)}">${escapeHtml(roomsUrl.host + roomsUrl.pathname)}</a>, and read it again every 15 minutes, so a room on the site is here soon after.</p>
<ul class="tools">${ESCAPE_DECLARATIONS.map(toolItem).join('\n')}</ul>
<h2>Resources</h2>
<p>Things a client can attach as context without a tool call.</p>
<ul class="tools">${RESOURCE_TEMPLATES.map(
        (template) =>
          `<li><h3>${escapeHtml(template.title)}</h3><p><code>${escapeHtml(template.uriTemplate)}</code></p><p>${escapeHtml(template.description)}</p></li>`
      ).join('\n')}</ul>
<h2>Prompts</h2>
<p>Ready-made asks; a client that offers prompts lists them by title.</p>
<ul class="tools">${listPrompts()
        .map(
          (prompt) =>
            `<li><h3>${escapeHtml(prompt.title)}</h3><p><code>${escapeHtml(prompt.name)}</code></p><p>${escapeHtml(prompt.description)}</p></li>`
        )
        .join('\n')}</ul>`
    }),
    listed ? PUBLIC : {}
  );
}

/** /mcp/server-card: who this server is, for discovery. It never lists tools. */
export function serverCard() {
  return json(
    200,
    {
      name: SERVER_NAME,
      title: SERVER_TITLE,
      description: DESCRIPTION,
      version: PACKAGE_VERSION,
      websiteUrl: `${ISSUER}/`,
      icons: [{ src: `${ISSUER}/assets/icon.svg`, mimeType: 'image/svg+xml', sizes: ['any'] }],
      repository: { url: 'https://github.com/jthingelstad/mcp.thingelstad.com', source: 'github' },
      remotes: [{ type: 'streamable-http', url: RESOURCE, supportedProtocolVersions: SUPPORTED_VERSIONS }],
      authentication: {
        required: true,
        schemes: ['oauth2'],
        protectedResourceMetadata: `${ISSUER}/.well-known/oauth-protected-resource/mcp`
      }
    },
    { ...PUBLIC, 'access-control-allow-origin': '*' }
  );
}

export function notFoundPage() {
  return html(
    404,
    page({
      title: `Not found · ${SERVER_TITLE}`,
      body: '<h1>Not found</h1><p>There is nothing at this address. <a href="/">Start at the beginning</a>.</p>'
    }),
    { 'cache-control': 'public, max-age=60' }
  );
}

export function robots() {
  return {
    status: 200,
    headers: { 'content-type': 'text/plain; charset=utf-8', ...PUBLIC },
    body: `User-agent: *\nDisallow: /authorize\nDisallow: /account/\nAllow: /\nSitemap: ${ISSUER}/sitemap.xml\n`
  };
}

// The three public pages. No lastmod: the pages are rendered by the server, so the
// only honest date would be the deploy's, and a sitemap that says every page
// changed on every deploy is worse than one that says nothing.
export const SITEMAP_PATHS = ['/', '/connect/', '/tools/'];

export function sitemap() {
  const urls = SITEMAP_PATHS.map((p) => `  <url><loc>${ISSUER}${p}</loc></url>`).join('\n');
  return {
    status: 200,
    headers: { 'content-type': 'application/xml; charset=utf-8', ...PUBLIC },
    body: `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`
  };
}

export function llmsTxt() {
  return {
    status: 200,
    headers: { 'content-type': 'text/plain; charset=utf-8', ...PUBLIC },
    body: `# ${SERVER_TITLE}

> ${DESCRIPTION}

The MCP endpoint is ${RESOURCE} (Streamable HTTP, OAuth 2.1). Weekly Thing subscribers sign in with an emailed code.

Three of its tools, escape_rooms, escape_room and escape_stats, read Escaping Things, the log of every escape room Jamie's family team has played, from its open data file ${ESCAPE_ROOMS_URL}.

- [Connect](${ISSUER}/connect/): steps for Claude, ChatGPT, Claude Code, Codex and other clients
- [Tools](${ISSUER}/tools/): every tool, resource and prompt
- [Server card](${ISSUER}/mcp/server-card)
- [Escaping Things](https://escape.thingelstad.com/): the escape room log the escape_rooms, escape_room and escape_stats tools read
- [Source](https://github.com/jthingelstad/mcp.thingelstad.com)
`
  };
}
