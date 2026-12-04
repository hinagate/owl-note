import { describe, it, expect } from 'vitest';
import { randomState, buildImplicitAuthUrl, parseTokenRedirect } from '../src/lib/drive/oauth-url.js';

describe('drive/oauth-url', () => {
  it('generates a base64url state token with no padding', () => {
    const state = randomState();
    expect(state).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    expect(state).not.toContain('=');
  });

  it('builds a secret-free implicit auth URL for launchWebAuthFlow', () => {
    const url = buildImplicitAuthUrl({
      clientId: 'web-cid',
      redirectUri: 'https://x.chromiumapp.org/',
      scope: 'scope-a scope-b',
      prompt: 'consent',
      state: 'st123',
    });
    expect(url).toContain('response_type=token');
    expect(url).toContain('client_id=web-cid');
    expect(url).toContain('redirect_uri=https%3A%2F%2Fx.chromiumapp.org%2F');
    expect(url).toContain('scope=scope-a+scope-b');
    expect(url).toContain('prompt=consent');
    expect(url).toContain('state=st123');
    expect(url).not.toContain('client_secret');
    expect(url).not.toContain('access_type=offline');
  });

  it('parses access_token and expires_in from the redirect fragment', () => {
    const parsed = parseTokenRedirect(
      'https://x.chromiumapp.org/#state=st123&access_token=AT&token_type=Bearer&expires_in=1800',
      'st123',
    );
    expect(parsed).toEqual({ accessToken: 'AT', expiresIn: 1800 });
  });

  it('defaults expiresIn to 3600 when omitted', () => {
    const parsed = parseTokenRedirect('https://x.chromiumapp.org/#state=st123&access_token=AT', 'st123');
    expect(parsed).toEqual({ accessToken: 'AT', expiresIn: 3600 });
  });

  it('rejects on state mismatch', () => {
    expect(() => parseTokenRedirect('https://x.chromiumapp.org/#state=wrong&access_token=AT', 'st123'))
      .toThrow(/state mismatch/i);
  });

  it('surfaces OAuth errors from either hash or query parameters as NeedsAuth', () => {
    try {
      parseTokenRedirect('https://x.chromiumapp.org/#error=access_denied&state=st123', 'st123');
      expect.unreachable();
    } catch (err) {
      expect(err.name).toBe('NeedsAuth');
      expect(err.message).toContain('access_denied');
    }
    try {
      parseTokenRedirect('https://x.chromiumapp.org/?error=interaction_required', 'st123');
      expect.unreachable();
    } catch (err) {
      expect(err.name).toBe('NeedsAuth');
      expect(err.message).toContain('interaction_required');
    }
  });

  it('rejects when access_token is missing', () => {
    expect(() => parseTokenRedirect('https://x.chromiumapp.org/#state=st123', 'st123'))
      .toThrow(/no access token/i);
  });
});
