import { describe, it, expect, beforeEach, vi } from 'vitest';
import { installFakeChrome } from './helpers/fake-chrome.js';
import { getAccessToken, isConnected, invalidateToken } from '../src/lib/drive/auth.js';

vi.mock('../src/lib/drive/config.js', () => ({
  OAUTH_CHROME_CLIENT_ID: 'chrome-cid.apps.googleusercontent.com',
  OAUTH_CLIENT_ID: 'web-cid.apps.googleusercontent.com',
  DRIVE_SCOPES: [
    'https://www.googleapis.com/auth/drive.file',
    'https://www.googleapis.com/auth/drive.appdata',
  ],
  DRIVE_SCOPE: 'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/drive.appdata',
  AUTH_ENDPOINT: 'https://accounts.google.com/o/oauth2/v2/auth',
}));

function echoStateRedirect(token = 'NEW_WEB_AT', expiresIn = 3600) {
  return vi.fn(async ({ url }) => {
    const state = new URL(url).searchParams.get('state');
    return `https://ext-id.chromiumapp.org/#state=${state}&access_token=${token}&expires_in=${expiresIn}`;
  });
}

const TOKENS = 'drive:tokens';

beforeEach(() => {
  installFakeChrome();
  chrome.identity = {
    getRedirectURL: () => 'https://ext-id.chromiumapp.org/',
    getAuthToken: vi.fn(async () => ({ token: 'CHROME_AT' })),
    removeCachedAuthToken: vi.fn(async () => {}),
    launchWebAuthFlow: echoStateRedirect(),
  };
  global.fetch = vi.fn();
});

describe('drive/auth token lifecycle', () => {
  it('isConnected reflects chrome, web, and legacy records', async () => {
    expect(await isConnected()).toBe(false);
    await chrome.storage.local.set({ [TOKENS]: { mode: 'chrome' } });
    expect(await isConnected()).toBe(true);
    await chrome.storage.local.set({ [TOKENS]: { mode: 'web', accessToken: 'AT', expiresAt: 0 } });
    expect(await isConnected()).toBe(true);
    await chrome.storage.local.set({ [TOKENS]: { refreshToken: 'legacy-rt', accessToken: '', expiresAt: 0 } });
    expect(await isConnected()).toBe(true);
  });

  it('fetches non-interactive tokens via Chrome identity in chrome mode', async () => {
    await chrome.storage.local.set({ [TOKENS]: { mode: 'chrome' } });
    expect(await getAccessToken()).toBe('CHROME_AT');
    expect(chrome.identity.getAuthToken).toHaveBeenCalledWith(expect.objectContaining({ interactive: false }));
    expect(chrome.identity.launchWebAuthFlow).not.toHaveBeenCalled();
  });

  it('throws NeedsAuth when Chrome silent getAuthToken fails', async () => {
    await chrome.storage.local.set({ [TOKENS]: { mode: 'chrome' } });
    chrome.identity.getAuthToken = vi.fn(async () => { throw new Error('OAuth2 not granted or revoked.'); });
    await expect(getAccessToken()).rejects.toMatchObject({ name: 'NeedsAuth' });
  });

  it('returns the cached access token in web mode when still valid', async () => {
    await chrome.storage.local.set({ [TOKENS]: { mode: 'web', accessToken: 'AT', expiresAt: Date.now() + 600000 } });
    expect(await getAccessToken()).toBe('AT');
    expect(chrome.identity.launchWebAuthFlow).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('silently refreshes via launchWebAuthFlow(prompt=none) in web mode when expired', async () => {
    await chrome.storage.local.set({ [TOKENS]: { mode: 'web', accessToken: 'OLD', expiresAt: Date.now() - 1000 } });
    expect(await getAccessToken()).toBe('NEW_WEB_AT');
    expect(chrome.identity.launchWebAuthFlow).toHaveBeenCalledWith(expect.objectContaining({ interactive: false }));
    const authUrl = chrome.identity.launchWebAuthFlow.mock.calls[0][0].url;
    expect(authUrl).toContain('prompt=none');
    expect(authUrl).toContain('response_type=token');
    const saved = (await chrome.storage.local.get(TOKENS))[TOKENS];
    expect(saved.mode).toBe('web');
    expect(saved.accessToken).toBe('NEW_WEB_AT');
    expect(saved.expiresAt).toBeGreaterThan(Date.now());
  });

  it('throws NeedsAuth when silent web refresh requires interaction', async () => {
    await chrome.storage.local.set({ [TOKENS]: { mode: 'web', accessToken: 'OLD', expiresAt: 0 } });
    chrome.identity.launchWebAuthFlow = vi.fn(async () => 'https://ext-id.chromiumapp.org/#error=interaction_required');
    await expect(getAccessToken()).rejects.toMatchObject({ name: 'NeedsAuth' });
  });

  it('throws NeedsAuth when not connected', async () => {
    await expect(getAccessToken()).rejects.toMatchObject({ name: 'NeedsAuth' });
  });

  it('silently migrates an expired legacy v2.3.56 record to chrome mode on Chrome', async () => {
    await chrome.storage.local.set({ [TOKENS]: { refreshToken: 'old-rt', accessToken: 'OLD', expiresAt: 0 } });
    expect(await getAccessToken()).toBe('CHROME_AT');
    expect((await chrome.storage.local.get(TOKENS))[TOKENS]).toEqual({ mode: 'chrome' });
  });

  it('silently migrates an expired legacy record to web mode when Chrome getAuthToken is unavailable', async () => {
    delete chrome.identity.getAuthToken;
    await chrome.storage.local.set({ [TOKENS]: { refreshToken: 'old-rt', accessToken: 'OLD', expiresAt: 0 } });
    expect(await getAccessToken()).toBe('NEW_WEB_AT');
    const saved = (await chrome.storage.local.get(TOKENS))[TOKENS];
    expect(saved.mode).toBe('web');
    expect(saved.accessToken).toBe('NEW_WEB_AT');
  });

  it('throws NeedsAuth when legacy migration fails on both silent paths', async () => {
    chrome.identity.getAuthToken = vi.fn(async () => { throw new Error('not granted'); });
    chrome.identity.launchWebAuthFlow = vi.fn(async () => { throw new Error('interaction required'); });
    await chrome.storage.local.set({ [TOKENS]: { refreshToken: 'old-rt', accessToken: 'OLD', expiresAt: 0 } });
    await expect(getAccessToken()).rejects.toMatchObject({ name: 'NeedsAuth' });
  });

  it('invalidateToken removes Chrome cached token or expires cached web token', async () => {
    await chrome.storage.local.set({ [TOKENS]: { mode: 'chrome' } });
    await invalidateToken('BAD_AT');
    expect(chrome.identity.removeCachedAuthToken).toHaveBeenCalledWith({ token: 'BAD_AT' });

    await chrome.storage.local.set({ [TOKENS]: { mode: 'web', accessToken: 'BAD_WEB', expiresAt: Date.now() + 600000 } });
    await invalidateToken('BAD_WEB');
    const saved = (await chrome.storage.local.get(TOKENS))[TOKENS];
    expect(saved.accessToken).toBe('');
    expect(saved.expiresAt).toBe(0);
  });
});
