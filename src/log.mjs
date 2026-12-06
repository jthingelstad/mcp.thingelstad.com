// One JSON line per event. Never an email, a token or a code: accounts are
// named by their hash, and readers' words stay out of the log. MCP_LOG=silent
// (the tests) writes nothing.
export function log(level, message, fields = {}) {
  if (process.env.MCP_LOG === 'silent') return;
  const line = JSON.stringify({ level, message, build: process.env.MCP_BUILD?.slice(0, 12) || undefined, ...fields });
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.info(line);
}

export function errorName(error) {
  return error instanceof Error ? error.name || error.constructor.name : 'error';
}
