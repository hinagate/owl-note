import { describe, it, expect, beforeEach, vi } from 'vitest';
import { installFakeChrome } from './helpers/fake-chrome.js';
import * as auth from '../src/lib/drive/auth.js';
import { authedFetch, getMedia } from '../src/lib/drive/client.js';

vi.mock('../src/lib/drive/auth.js', () => ({
  getAccessToken: vi.fn(),
  invalidateToken: vi.fn(async () => {}),
}));

beforeEach(() => {
  installFakeChrome();
  auth.getAccessToken.mockReset();
  auth.invalidateToken.mockClear();
});

describe('drive/client 401 token recovery', () => {
  it('invalidates the rejected token and retries authedFetch once', async () => {
    auth.getAccessToken.mockResolvedValueOnce('STALE_AT').mockResolvedValueOnce('FRESH_AT');
    global.fetch = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 401, text: async () => 'Invalid Credentials' })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ ok: true }) });

    const res = await authedFetch('https://www.googleapis.com/drive/v3/files');
    expect(await res.json()).toEqual({ ok: true });
    expect(auth.invalidateToken).toHaveBeenCalledWith('STALE_AT');
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(global.fetch.mock.calls[1][1].headers.Authorization).toBe('Bearer FRESH_AT');
  });

  it('invalidates the rejected token and retries getMedia once', async () => {
    auth.getAccessToken.mockResolvedValueOnce('STALE_AT').mockResolvedValueOnce('FRESH_AT');
    global.fetch = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 401 })
      .mockResolvedValueOnce({ ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer });

    const bytes = await getMedia('FILE1');
    expect(Array.from(bytes)).toEqual([1, 2, 3]);
    expect(auth.invalidateToken).toHaveBeenCalledWith('STALE_AT');
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });
});
