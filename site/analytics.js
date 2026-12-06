// Tinylytics (site 3910, "thingelstad.com MCP"): Tinylytics' shared script,
// keyed by data-site. Loaded only by the public pages (home, connect, tools),
// never the sign-in, consent or account pages, and only on the production
// hostname, so a local run or a CloudFront preview address sends nothing.
if (location.hostname === 'mcp.thingelstad.com') {
  const script = document.createElement('script');
  script.defer = true;
  script.src = 'https://tinylytics.app/js/script.js';
  script.dataset.site = '7g7P4d2_RWysPdnmvt_v';
  document.documentElement.dataset.tinylytics = 'on';
  document.head.append(script);
}
