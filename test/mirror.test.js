import { describe, it, expect, beforeEach } from 'vitest';
import { installFakeChrome } from './helpers/fake-chrome.js';
import * as mirror from '../src/lib/mirror.js';
import { createNote, withUpdatedBody } from '../src/lib/note.js';

beforeEach(() => installFakeChrome());

describe('mirror', () => {
  it('saves and retrieves a backup, retaining the previous version', async () => {
    const n = createNote({ body: 'v1' });
    await mirror.saveBackup(n);
    const u = withUpdatedBody(n, 'v2', []);
    await mirror.saveBackup(u);
    const b = await mirror.getBackup(n.id);
    expect(b.current.body).toBe('v2');
    expect(b.previous.body).toBe('v1');
  });

  it('healMissing returns only notes absent from the live set', async () => {
    const a = createNote({ body: 'a' });
    const b = createNote({ body: 'b' });
    await mirror.saveBackup(a);
    await mirror.saveBackup(b);
    const missing = await mirror.healMissing(new Set([a.id]));
    expect(missing).toHaveLength(1);
    expect(missing[0].id).toBe(b.id);
  });


  it('saveBackup records folderId and localOnly; localOnlyBackups filters by folder', async () => {
    const a = createNote({ body: 'a' });
    const b = createNote({ body: 'b' });
    await mirror.saveBackup(a, { folderId: 'F1', localOnly: true });
    await mirror.saveBackup(b, { folderId: 'F2', localOnly: true });
    const inF1 = await mirror.localOnlyBackups('F1');
    expect(inF1).toHaveLength(1);
    expect(inF1[0].id).toBe(a.id);
    expect(inF1[0].localOnly).toBe(true);
    expect(inF1[0].bookmarkId).toBe(null);
    expect(inF1[0].folderId).toBe('F1');
  });

  it('localOnlyBackups excludes synced (non-local) backups', async () => {
    const synced = createNote({ body: 's' });
    await mirror.saveBackup(synced); // no opts -> not local-only
    expect(await mirror.localOnlyBackups('F1')).toHaveLength(0);
    expect(await mirror.isLocalOnly(synced.id)).toBe(false);
  });

  it('setFolder moves a local-only note and keeps it local-only', async () => {
    const a = createNote({ body: 'a' });
    await mirror.saveBackup(a, { folderId: 'F1', localOnly: true });
    await mirror.setFolder(a.id, 'F2');
    expect(await mirror.localOnlyBackups('F1')).toHaveLength(0);
    expect((await mirror.localOnlyBackups('F2'))[0].id).toBe(a.id);
  });

  it('caches note metadata without attachment data URIs across repeated listings', async () => {
    const big = createNote({
      body: '![page](owl-img:h1)',
      attachments: [{ id: 'h1', name: 'page.png', mime: 'image/png', dataUri: 'data:image/png;base64,AAAA' }],
    });
    await mirror.saveBackup(big, { folderId: 'F1', localOnly: true });
    const origGet = chrome.storage.local.get.bind(chrome.storage.local);
    let fullReads = 0;
    chrome.storage.local.get = async (keys) => {
      if (keys == null) fullReads += 1;
      return origGet(keys);
    };

    const [first, second] = await Promise.all([
      mirror.localOnlyBackups('F1'),
      mirror.localOnlyBackups('F1'),
    ]);
    expect(fullReads).toBe(1); // concurrent initial reads coalesce
    expect(first[0].attachments).toEqual([{ id: 'h1', name: 'page.png', mime: 'image/png' }]);
    expect(second[0].attachments[0].dataUri).toBeUndefined();

    // Repeated calls and getBackupMeta hit the in-memory metadata cache.
    expect((await mirror.localOnlyBackups('F1'))[0].id).toBe(big.id);
    expect((await mirror.getBackupMeta(big.id)).current.attachments[0].dataUri).toBeUndefined();
    expect(fullReads).toBe(1);

    // Full bytes remain intact in storage for getBackup.
    expect((await mirror.getBackup(big.id)).current.attachments[0].dataUri).toBe('data:image/png;base64,AAAA');

    // External writes via storage.local.set update the cache via onChanged.
    const updated = withUpdatedBody(big, 'edited', big.attachments);
    await chrome.storage.local.set({ [`note:${big.id}`]: { current: updated, previous: big, folderId: 'F2', localOnly: true } });
    expect(await mirror.localOnlyBackups('F1')).toHaveLength(0);
    expect((await mirror.localOnlyBackups('F2'))[0].body).toBe('edited');
    expect((await mirror.getBackupMeta(big.id)).current.body).toBe('edited');

    // Removing the note drops it from the cache.
    await mirror.removeBackup(big.id);
    expect(await mirror.localOnlyBackups('F2')).toHaveLength(0);
    expect(await mirror.getBackupMeta(big.id)).toBeNull();
  });

  it('returns cloned metadata so caller mutations do not poison subsequent reads', async () => {
    const n = createNote({
      body: 'hello',
      attachments: [{ id: 'a1', name: 'pic.png', mime: 'image/png', dataUri: 'data:image/png;base64,BBBB' }],
    });
    await mirror.saveBackup(n, { folderId: 'F1', localOnly: true });

    const meta = await mirror.getBackupMeta(n.id);
    meta.current.body = 'MUTATED';
    meta.current.attachments[0].name = 'MUTATED.png';
    const list = await mirror.localOnlyBackups('F1');
    list[0].body = 'LIST_MUTATED';
    list[0].attachments[0].name = 'LIST_MUTATED.png';

    const fresh = await mirror.getBackupMeta(n.id);
    expect(fresh.current.body).toBe('hello');
    expect(fresh.current.attachments[0].name).toBe('pic.png');
  });

  it('setFolder ignores entries that are not localOnly', async () => {
    const synced = createNote({ body: 'synced note' });
    await mirror.saveBackup(synced, { folderId: 'F1', localOnly: false });
    await mirror.setFolder(synced.id, 'F2');
    const entry = await mirror.getBackup(synced.id);
    expect(entry.folderId).toBe('F1');
    expect(entry.localOnly).toBe(false);
  });
});
