import { describe, it, expect, beforeEach, vi } from 'vitest';
import { installFakeChrome } from './helpers/fake-chrome.js';
import * as bm from '../src/lib/bookmarks.js';
import * as mirror from '../src/lib/mirror.js';
import * as client from '../src/lib/drive/client.js';
import { encode } from '../src/lib/codec.js';
import { _resetCache } from '../src/lib/note-key.js';
import {
  DRIVE_CLEANUP_PENDING_KEY,
  deleteUnreferencedFiles,
  driveFileIdsOf,
  retryPendingDriveCleanup,
} from '../src/lib/drive-gc.js';

vi.mock('../src/lib/drive/client.js', () => ({ deleteFile: vi.fn(async () => {}), getMedia: vi.fn() }));

beforeEach(() => { installFakeChrome(); client.deleteFile.mockClear(); client.getMedia.mockReset(); });

describe('drive-gc', () => {
  it('driveFileIdsOf collects the body file and attachment file ids', () => {
    expect(driveFileIdsOf({ _driveBody: 'B', attachments: [{ driveFileId: 'A1' }, { driveFileId: 'A2' }, {}] }))
      .toEqual(['B', 'A1', 'A2']);
    expect(driveFileIdsOf(null)).toEqual([]);
  });

  it('deleteUnreferencedFiles deletes only files no note references (bookmarks)', async () => {
    const root = await bm.ensureRoot();
    await bm.createNote(root, 'K', await encode({ id: 'k', attachments: [{ id: 'x', driveFileId: 'KEEP' }] }));
    await deleteUnreferencedFiles(['KEEP', 'ORPHAN']);
    expect(client.deleteFile).toHaveBeenCalledWith('ORPHAN');
    expect(client.deleteFile).not.toHaveBeenCalledWith('KEEP');
    expect(client.deleteFile).toHaveBeenCalledTimes(1);
  });

  // Regression: an undecryptable note hides its attachment ids, so treating it as
  // "malformed, skip" would leave its live files looking unreferenced and delete them.
  // On a device still waiting for its key that is the ENTIRE corpus, so the pass must
  // abort outright — leak, never lose.
  it('aborts the pass when a note cannot be decrypted, instead of deleting its files', async () => {
    const sealed = await encode({ id: 'k', attachments: [{ id: 'x', driveFileId: 'KEEP' }] }, { encrypt: true });
    installFakeChrome(); // another device: the bookmark synced, the key has not
    _resetCache();
    client.deleteFile.mockClear();
    const root = await bm.ensureRoot();
    await bm.createNote(root, 'K', sealed);

    const res = await deleteUnreferencedFiles(['KEEP', 'ORPHAN']);
    expect(client.deleteFile).not.toHaveBeenCalled(); // KEEP would have been lost
    expect(res.deleted).toBe(0);
    expect(res.pending).toBe(2); // both stay queued for a retry once the key lands
  });

  it('still skips a genuinely corrupt note rather than stalling cleanup forever', async () => {
    const root = await bm.ensureRoot();
    await bm.createNote(root, 'bad', 'not-a-decodable-payload');
    await deleteUnreferencedFiles(['ORPHAN']);
    expect(client.deleteFile).toHaveBeenCalledWith('ORPHAN');
  });

  it('deleteUnreferencedFiles also spares a file referenced only by a local-mirror note', async () => {
    await mirror.saveBackup({ id: 'm', attachments: [{ id: 'y', driveFileId: 'MKEEP' }] }, { localOnly: true });
    await deleteUnreferencedFiles(['MKEEP', 'GONE']);
    expect(client.deleteFile).toHaveBeenCalledWith('GONE');
    expect(client.deleteFile).not.toHaveBeenCalledWith('MKEEP');
  });

  it('spares a file held inside a surviving over-cap (stub) note\'s Drive body', async () => {
    const root = await bm.ensureRoot();
    // Stub bookmark carries only _driveBody (no attachments); its attachments live in the Drive body.
    await bm.createNote(root, 'B', await encode({ id: 'b', _driveBody: 'BODYB', preview: 'x' }));
    const body = await encode({ id: 'b', attachments: [{ id: 'h', driveFileId: 'SHARED' }] });
    client.getMedia.mockResolvedValue(new TextEncoder().encode(body)); // loadNoteBody(BODYB) -> B's payload
    await deleteUnreferencedFiles(['SHARED', 'ORPHAN']);
    expect(client.deleteFile).toHaveBeenCalledWith('ORPHAN');
    expect(client.deleteFile).not.toHaveBeenCalledWith('SHARED'); // referenced INSIDE the stub body
  });

  it('aborts (deletes nothing) when a stub body cannot be read', async () => {
    const root = await bm.ensureRoot();
    await bm.createNote(root, 'B', await encode({ id: 'b', _driveBody: 'BODYB' }));
    client.getMedia.mockRejectedValue(new Error('offline'));
    await deleteUnreferencedFiles(['ORPHAN']);
    expect(client.deleteFile).not.toHaveBeenCalled(); // couldn't verify the stub -> leak, never lose
  });

  it('persists a failed Drive deletion and clears it after a successful retry', async () => {
    client.deleteFile.mockRejectedValueOnce(new Error('offline'));
    await deleteUnreferencedFiles(['ORPHAN']);

    expect((await chrome.storage.local.get(DRIVE_CLEANUP_PENDING_KEY))[DRIVE_CLEANUP_PENDING_KEY])
      .toEqual({ files: ['ORPHAN'], stubBodies: [] });
    await retryPendingDriveCleanup();

    expect(client.deleteFile).toHaveBeenCalledTimes(2);
    expect((await chrome.storage.local.get(DRIVE_CLEANUP_PENDING_KEY))[DRIVE_CLEANUP_PENDING_KEY])
      .toBeUndefined();
  });

  it('deleteUnreferencedFiles does nothing for an empty candidate list', async () => {
    await deleteUnreferencedFiles([]);
    expect(client.deleteFile).not.toHaveBeenCalled();
  });

  it('drops 404/410 stubBodyFileIds from pending cleanup instead of retrying forever', async () => {
    client.getMedia.mockRejectedValueOnce(new Error('Drive API 404 for https://www.googleapis.com/drive/v3/files/GONE_BODY'));
    const res = await deleteUnreferencedFiles([], { stubBodyFileIds: ['GONE_BODY'] });
    expect(res).toEqual({ deleted: 0, pending: 0 });
    expect((await chrome.storage.local.get(DRIVE_CLEANUP_PENDING_KEY))[DRIVE_CLEANUP_PENDING_KEY]).toBeUndefined();
    expect(client.deleteFile).not.toHaveBeenCalled();
  });
});
