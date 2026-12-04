globalThis.__OWL_DRIVE_CHROME_CLIENT_ID__ = '';
globalThis.__OWL_DRIVE_CLIENT_ID__ = '';

import { describe, it, expect } from 'vitest';
import * as cfg from '../src/lib/drive/config.js';

describe('drive/config', () => {
  it('asks for drive.file and, for the key backup, drive.appdata — nothing broader', () => {
    expect(cfg.DRIVE_SCOPES).toEqual([
      'https://www.googleapis.com/auth/drive.file',
      'https://www.googleapis.com/auth/drive.appdata',
    ]);
    expect(cfg.DRIVE_SCOPE.split(' ')).toEqual(cfg.DRIVE_SCOPES);
  });
  it('exposes the endpoints and never ships a client secret', () => {
    expect(cfg.AUTH_ENDPOINT).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(cfg.DRIVE_UPLOAD_URL).toContain('/upload/drive/v3/files');
    expect('OAUTH_CLIENT_SECRET' in cfg).toBe(false);
    expect('TOKEN_ENDPOINT' in cfg).toBe(false);
  });
  it('caps attachments at 25 MB', () => { expect(cfg.MAX_ATTACH_BYTES).toBe(25 * 1024 * 1024); });
  it('does not throw when build-time client IDs are undefined (test env)', () => {
    expect(typeof cfg.OAUTH_CHROME_CLIENT_ID).toBe('string');
    expect(typeof cfg.OAUTH_CLIENT_ID).toBe('string');
  });
});
