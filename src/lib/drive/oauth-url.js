import { bytesToBase64url } from '../base64url.js';
import { AUTH_ENDPOINT } from './config.js';

export function randomState() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return bytesToBase64url(bytes);
}

// Implicit grant (response_type=token) for launchWebAuthFlow on browsers without
// chrome.identity.getAuthToken (e.g. Edge, Brave). Needs no OAuth client secret and no server.
export function buildImplicitAuthUrl({ clientId, redirectUri, scope, prompt, state }) {
  const q = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'token',
    scope,
  });
  if (prompt) q.set('prompt', prompt);
  if (state) q.set('state', state);
  return `${AUTH_ENDPOINT}?${q.toString()}`;
}

export function parseTokenRedirect(redirectUrl, expectedState) {
  let u;
  try {
    u = new URL(String(redirectUrl || ''));
  } catch {
    const e = new Error('Invalid OAuth redirect URL');
    e.name = 'NeedsAuth';
    throw e;
  }
  const hash = new URLSearchParams(u.hash.replace(/^#/, ''));
  const error = hash.get('error') || u.searchParams.get('error');
  if (error) {
    const desc = hash.get('error_description') || u.searchParams.get('error_description');
    const e = new Error(desc ? `OAuth error (${error}): ${desc}` : `OAuth error: ${error}`);
    e.name = 'NeedsAuth';
    throw e;
  }
  if (expectedState && hash.get('state') !== expectedState) {
    const e = new Error('OAuth state mismatch');
    e.name = 'NeedsAuth';
    throw e;
  }
  const accessToken = hash.get('access_token');
  if (!accessToken) {
    const e = new Error('No access token returned');
    e.name = 'NeedsAuth';
    throw e;
  }
  const rawExp = Number(hash.get('expires_in'));
  const expiresIn = rawExp > 0 ? rawExp : 3600;
  return { accessToken, expiresIn };
}
