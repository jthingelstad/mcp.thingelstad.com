// RFC 8414 (the authorization server) and RFC 9728 (the protected resource).
import { ISSUER, RESOURCE, SCOPE, SERVER_TITLE } from '../config.mjs';

export function authorizationServerMetadata() {
  return {
    issuer: ISSUER,
    authorization_endpoint: `${ISSUER}/authorize`,
    token_endpoint: `${ISSUER}/token`,
    registration_endpoint: `${ISSUER}/register`,
    scopes_supported: [SCOPE],
    response_types_supported: ['code'],
    response_modes_supported: ['query'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
    service_documentation: `${ISSUER}/connect/`
  };
}

export function protectedResourceMetadata() {
  return {
    resource: RESOURCE,
    authorization_servers: [ISSUER],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ['header'],
    resource_name: SERVER_TITLE,
    resource_documentation: `${ISSUER}/`
  };
}

export const RESOURCE_METADATA_URL = `${ISSUER}/.well-known/oauth-protected-resource/mcp`;

export function challenge(error = '') {
  return `Bearer resource_metadata="${RESOURCE_METADATA_URL}", scope="${SCOPE}"${error ? `, error="${error}"` : ''}`;
}

/** RFC 8707: the resource a client names must be this server's. */
export function acceptableResource(value) {
  if (value === undefined || value === null || value === '') return true;
  const candidates = Array.isArray(value) ? value : [value];
  return candidates.every((entry) => {
    if (typeof entry !== 'string') return false;
    const trimmed = entry.replace(/\/+$/, '');
    return trimmed === RESOURCE || trimmed === ISSUER;
  });
}
