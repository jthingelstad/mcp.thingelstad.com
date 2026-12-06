// The runtime secret: Jamie places buttondown_api_key and turnstile_secret_key
// in it by hand (the stack creates it empty). The server reads it at run time,
// so a new value needs no deploy. Read at most every five minutes.
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { log, errorName } from './log.mjs';

let cached = null;
let loadedAt = 0;
let client = null;

export async function runtimeSecret() {
  const id = process.env.MCP_RUNTIME_SECRET_ID;
  if (!id) return {};
  if (cached && Date.now() - loadedAt < 300_000) return cached;
  try {
    client ||= new SecretsManagerClient({ maxAttempts: 3 });
    const out = await client.send(new GetSecretValueCommand({ SecretId: id }));
    cached = JSON.parse(out.SecretString || '{}');
    loadedAt = Date.now();
  } catch (error) {
    log('error', 'runtime_secret_unavailable', { error_type: errorName(error) });
    if (!cached) cached = {};
  }
  return cached;
}
