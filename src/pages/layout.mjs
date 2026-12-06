// Every page this server draws: the same frame, the owner's h-card and
// rel=me links from sites.json, and no sites strip (the MCP is listed in
// sites.json, not in the strip). Pages read without JavaScript; the scripts
// are the Turnstile widget on the sign-in forms and Tinylytics on the public pages.
import sites from '../../site/sites.json' with { type: 'json' };
import { TURNSTILE_MODE, TURNSTILE_SITE_KEY } from '../config.mjs';

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const NAV = [
  ['/', 'Home'],
  ['/connect/', 'Connect'],
  ['/tools/', 'Tools'],
  ['/account/', 'Account']
];

export function turnstileScript() {
  return TURNSTILE_MODE === 'enforce'
    ? '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>'
    : '';
}

export function turnstileWidget(action) {
  return TURNSTILE_MODE === 'enforce'
    ? `<div class="cf-turnstile" data-sitekey="${escapeHtml(TURNSTILE_SITE_KEY)}" data-action="${escapeHtml(action)}"></div>`
    : '';
}

// analytics: the public pages only (home, connect, tools), never sign-in,
// consent or the account page. site/analytics.js loads Tinylytics.
export function page({ title, current = '', body, head = '', description = '', analytics = false }) {
  const owner = sites.owner;
  const relMe = owner.rel_me.map((url) => `<link rel="me" href="${escapeHtml(url)}">`).join('\n    ');
  const nav = NAV.map(
    ([href, label]) => `<a href="${href}"${href === current ? ' aria-current="page"' : ''}>${label}</a>`
  ).join('');
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${escapeHtml(title)}</title>
    ${description ? `<meta name="description" content="${escapeHtml(description)}">` : ''}
    <link rel="stylesheet" href="/assets/tokens.css">
    <link rel="stylesheet" href="/assets/site.css">
    <link rel="icon" href="/assets/icon.svg" type="image/svg+xml">
    ${relMe}
    ${analytics ? '<script src="/assets/analytics.js" defer></script>' : ''}
    ${head}
  </head>
  <body>
    <header class="site">
      <div class="frame">
        <a class="wordmark" href="/">thingelstad.com MCP</a>
        <nav class="site" aria-label="This site">${nav}</nav>
      </div>
    </header>
    <main class="frame">
${body}
    </main>
    <footer class="site">
      <div class="frame">
        <p>A project of
          <a class="h-card" href="${escapeHtml(owner.url)}" rel="me author">
            <img class="u-photo" src="${escapeHtml(owner.avatar)}" alt="" width="28" height="28">
            <span class="p-name">${escapeHtml(owner.name)}</span>
            <data class="u-url" value="${escapeHtml(owner.url)}"></data>
            <data class="p-note" value="${escapeHtml(owner.note)}"></data>
          </a>.
          It reads <a href="https://weekly.thingelstad.com/?ref=mcp-footer">The Weekly Thing</a>,
          <a href="https://www.thingelstad.com/?ref=mcp-footer">the blog</a> and the rest of Jamie's archive.
          <a href="https://github.com/jthingelstad/mcp.thingelstad.com">Source</a>.
        </p>
      </div>
    </footer>
  </body>
</html>
`;
}
