import { OAUTH_CHROME_CLIENT_ID, OAUTH_CLIENT_ID, DRIVE_SCOPE, DRIVE_SCOPES } from './config.js';
import { randomState, buildImplicitAuthUrl, parseTokenRedirect } from './oauth-url.js';

const TOKENS = 'drive:tokens';
const SKEW_MS = 60000; // refresh a minute early

function needsAuth(msg) { const e = new Error(msg || 'Drive not connected'); e.name = 'NeedsAuth'; return e; }

function assertConfigured() {
  if (!OAUTH_CHROME_CLIENT_ID && !OAUTH_CLIENT_ID) {
    throw needsAuth('Google Drive OAuth is not configured. Add .drive-credentials.json and rebuild.');
  }
}

// Chrome's native getAuthToken reads oauth2.client_id from manifest.json. Check the
// runtime manifest when present (so a web-only build skips getAuthToken cleanly), and
// fall back to the build-time constant in Node/unit tests where getManifest is absent.
function hasChromeAuth() {
  if (typeof chrome === 'undefined' || typeof chrome.identity?.getAuthToken !== 'function') return false;
  if (typeof chrome.runtime?.getManifest === 'function') {
    return !!(chrome.runtime.getManifest()?.oauth2?.client_id);
  }
  return !!OAUTH_CHROME_CLIENT_ID;
}

function isUserCancellation(err) {
  return /did not approve|access_denied|cancel|closed|user denied/i.test(String(err?.message || err || ''));
}

async function chromeGetAuthToken(interactive) {
  const res = await chrome.identity.getAuthToken({ interactive, scopes: DRIVE_SCOPES });
  const token = typeof res === 'string' ? res : res?.token;
  if (!token) throw needsAuth('No auth token returned');
  return token;
}

async function chromeRemoveCachedToken(token) {
  if (!token || typeof chrome === 'undefined' || typeof chrome.identity?.removeCachedAuthToken !== 'function') return;
  try { await chrome.identity.removeCachedAuthToken({ token }); } catch { /* best-effort */ }
}

async function readTokens() {
  return (await chrome.storage.local.get(TOKENS))[TOKENS] || null;
}
async function writeTokens(t) {
  await chrome.storage.local.set({ [TOKENS]: t });
}

let silentWebRefresh = null;
async function webAuthToken({ interactive, prompt }) {
  if (!interactive) {
    if (silentWebRefresh) return silentWebRefresh;
    silentWebRefresh = runWebAuthToken({ interactive, prompt });
    try { return await silentWebRefresh; } finally { silentWebRefresh = null; }
  }
  return runWebAuthToken({ interactive, prompt });
}

async function runWebAuthToken({ interactive, prompt }) {
  if (!OAUTH_CLIENT_ID) throw needsAuth('Google Drive OAuth is not configured.');
  if (typeof chrome === 'undefined' || typeof chrome.identity?.launchWebAuthFlow !== 'function') {
    throw needsAuth('Browser identity API is not available');
  }
  const redirectUri = chrome.identity.getRedirectURL();
  const state = randomState();
  const url = buildImplicitAuthUrl({
    clientId: OAUTH_CLIENT_ID,
    redirectUri,
    scope: DRIVE_SCOPE,
    prompt,
    state,
  });
  let redirectUrl;
  try {
    redirectUrl = await chrome.identity.launchWebAuthFlow({ url, interactive });
  } catch (err) {
    // Preserve cancellation errors from interactive prompts so the UI can recognize them.
    if (interactive) throw err;
    throw needsAuth(err?.message || 'Drive token refresh failed');
  }
  const { accessToken, expiresIn } = parseTokenRedirect(redirectUrl, state);
  const next = { mode: 'web', accessToken, expiresAt: Date.now() + expiresIn * 1000 };
  await writeTokens(next);
  return accessToken;
}

export async function isConnected() {
  const t = await readTokens();
  if (!t) return false;
  if (t.mode === 'chrome') return true;
  if (t.mode === 'web') return true;
  return !!t.refreshToken; // legacy pre-secret-removal record pending silent migration
}

export async function getAccessToken() {
  const t = await readTokens();
  if (!t) throw needsAuth();

  if (t.mode === 'chrome') {
    if (!hasChromeAuth()) throw needsAuth('Chrome identity auth is unavailable');
    try {
      return await chromeGetAuthToken(false);
    } catch (err) {
      throw needsAuth(err?.message || 'Drive token refresh failed');
    }
  }

  if (t.mode === 'web') {
    if (t.accessToken && t.expiresAt - SKEW_MS > Date.now()) return t.accessToken;
    assertConfigured();
    return webAuthToken({ interactive: false, prompt: 'none' });
  }

  // Legacy record from older builds ({ refreshToken, accessToken, expiresAt }):
  // the embedded Web client secret has been removed, so migrate silently on first expiry.
  if (!t.refreshToken) throw needsAuth();
  if (t.accessToken && t.expiresAt - SKEW_MS > Date.now()) return t.accessToken;
  if (hasChromeAuth()) {
    try {
      const token = await chromeGetAuthToken(false);
      await writeTokens({ mode: 'chrome' });
      return token;
    } catch { /* fall through to silent web migration */ }
  }
  if (OAUTH_CLIENT_ID) {
    try {
      return await webAuthToken({ interactive: false, prompt: 'none' });
    } catch { /* fall through to NeedsAuth */ }
  }
  throw needsAuth('Google Drive session expired — reconnect Google Drive');
}

export async function connect({ forceFresh = false } = {}) {
  assertConfigured();
  if (hasChromeAuth()) {
    try {
      if (forceFresh) {
        try {
          const old = await chromeGetAuthToken(false);
          await chromeRemoveCachedToken(old);
        } catch { /* no cached token to clear */ }
      }
      await chromeGetAuthToken(true);
      await writeTokens({ mode: 'chrome' });
      return;
    } catch (err) {
      // Never pop a second consent flow if the user explicitly declined Chrome's prompt,
      // or if no Web client fallback is configured.
      if (isUserCancellation(err) || !OAUTH_CLIENT_ID) throw err;
    }
  }
  await webAuthToken({ interactive: true, prompt: 'consent' });
}

// Clear a token that Google rejected (e.g. HTTP 401) so the next getAccessToken mints fresh.
export async function invalidateToken(token) {
  const t = await readTokens();
  if (!t) return;
  if (t.mode === 'chrome') {
    await chromeRemoveCachedToken(token);
  } else if (t.mode === 'web' && (!token || t.accessToken === token)) {
    await writeTokens({ ...t, accessToken: '', expiresAt: 0 });
  } else if (t.refreshToken && (!token || t.accessToken === token)) {
    await writeTokens({ ...t, accessToken: '', expiresAt: 0 });
  }
}

// Whether this build can connect to Drive at all (the credential-free build cannot).
export function isConfigured() {
  return !!(OAUTH_CHROME_CLIENT_ID || OAUTH_CLIENT_ID);
}

export async function disconnect() {
  const t = await readTokens();
  if (t?.mode === 'chrome' && hasChromeAuth()) {
    try {
      const token = await chromeGetAuthToken(false);
      await chromeRemoveCachedToken(token);
    } catch { /* best-effort cache clear */ }
  }
  await chrome.storage.local.remove(TOKENS);
}
