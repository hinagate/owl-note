import { describe, it, expect, beforeEach, vi } from 'vitest';
import { installFakeChrome } from './helpers/fake-chrome.js';
import { connect, disconnect, isConnected, isConfigured } from '../src/lib/drive/auth.js';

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

function echoStateRedirect(token = 'WEB_AT', expiresIn = 3600) {
  return vi.fn(async ({ url }) => {
    const state = new URL(url).searchParams.get('state');
    return `https://ext-id.chromiumapp.org/#state=${state}&access_token=${token}&expires_in=${expiresIn}`;
  });
}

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

describe('drive/auth connect (zero-secret hybrid)', () => {
  it('reports configured when public client IDs are present', () => {
    expect(isConfigured()).toBe(true);
  });

  it('uses native chrome.identity.getAuthToken on Chrome and stores chrome mode', async () => {
    await connect();
    expect(chrome.identity.getAuthToken).toHaveBeenCalledWith({
      interactive: true,
      scopes: [
        'https://www.googleapis.com/auth/drive.file',
        'https://www.googleapis.com/auth/drive.appdata',
      ],
    });
    expect(chrome.identity.launchWebAuthFlow).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled();
    expect(await isConnected()).toBe(true);
    expect((await chrome.storage.local.get('drive:tokens'))['drive:tokens']).toEqual({ mode: 'chrome' });
  });

  it('clears a stale cached Chrome token before prompting when forceFresh is set', async () => {
    chrome.identity.getAuthToken = vi.fn(async ({ interactive }) => ({ token: interactive ? 'FRESH_AT' : 'OLD_AT' }));
    await connect({ forceFresh: true });
    expect(chrome.identity.removeCachedAuthToken).toHaveBeenCalledWith({ token: 'OLD_AT' });
    expect(chrome.identity.getAuthToken).toHaveBeenCalledWith(expect.objectContaining({ interactive: true }));
  });

  it('does NOT fall back to launchWebAuthFlow when the user cancels Chrome consent', async () => {
    chrome.identity.getAuthToken = vi.fn(async () => { throw new Error('The user did not approve access.'); });
    await expect(connect()).rejects.toThrow(/did not approve/i);
    expect(chrome.identity.launchWebAuthFlow).not.toHaveBeenCalled();
    expect(await isConnected()).toBe(false);
  });

  it('falls back to secret-free launchWebAuthFlow on Edge / Brave when getAuthToken is unsupported', async () => {
    chrome.identity.getAuthToken = vi.fn(async () => { throw new Error('The user turned off browser signin.'); });
    await connect();
    expect(chrome.identity.launchWebAuthFlow).toHaveBeenCalledWith(expect.objectContaining({ interactive: true }));
    const authUrl = chrome.identity.launchWebAuthFlow.mock.calls[0][0].url;
    expect(authUrl).toContain('response_type=token');
    expect(authUrl).toContain('prompt=consent');
    expect(authUrl).not.toContain('client_secret');
    expect(global.fetch).not.toHaveBeenCalled();
    expect(await isConnected()).toBe(true);
    const saved = (await chrome.storage.local.get('drive:tokens'))['drive:tokens'];
    expect(saved.mode).toBe('web');
    expect(saved.accessToken).toBe('WEB_AT');
  });

  it('uses launchWebAuthFlow directly when getAuthToken is absent (Edge without stub)', async () => {
    delete chrome.identity.getAuthToken;
    await connect();
    expect(chrome.identity.launchWebAuthFlow).toHaveBeenCalledTimes(1);
    expect((await chrome.storage.local.get('drive:tokens'))['drive:tokens'].mode).toBe('web');
  });

  it('throws when the user cancels the fallback consent window', async () => {
    delete chrome.identity.getAuthToken;
    chrome.identity.launchWebAuthFlow = vi.fn(async () => { throw new Error('The user did not approve access.'); });
    await expect(connect()).rejects.toThrow(/did not approve/i);
    expect(await isConnected()).toBe(false);
  });

  it('disconnect clears Chrome cached token and stored state', async () => {
    await chrome.storage.local.set({ 'drive:tokens': { mode: 'chrome' } });
    await disconnect();
    expect(chrome.identity.removeCachedAuthToken).toHaveBeenCalledWith({ token: 'CHROME_AT' });
    expect(await isConnected()).toBe(false);
  });

  it('disconnect clears web tokens without calling getAuthToken', async () => {
    await chrome.storage.local.set({ 'drive:tokens': { mode: 'web', accessToken: 'WEB_AT', expiresAt: Date.now() + 1000 } });
    await disconnect();
    expect(chrome.identity.getAuthToken).not.toHaveBeenCalled();
    expect(await isConnected()).toBe(false);
  });
});
