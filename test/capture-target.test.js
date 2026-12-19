import { describe, it, expect, beforeEach } from 'vitest';
import { installFakeChrome } from './helpers/fake-chrome.js';
import {
  CAPTURE_TARGET_KEY,
  appendSectionToNote,
  buildAppendedSection,
  mergeAttachments,
  readCaptureTarget,
  shortTargetTitle,
  writeCaptureTarget,
} from '../src/lib/capture-target.js';
import { createNote } from '../src/lib/note.js';

beforeEach(() => installFakeChrome());

describe('capture-target', () => {
  it('truncates long titles cleanly for context menus', () => {
    expect(shortTargetTitle('  Research   notes  ')).toBe('Research notes');
    expect(shortTargetTitle('')).toBe('Untitled');
    const long = shortTargetTitle('A very long research notebook title that exceeds thirty six chars');
    expect(long.endsWith('…')).toBe(true);
    expect(long.length).toBeLessThanOrEqual(36);
  });

  it('persists and clears the active capture target', async () => {
    expect(await readCaptureTarget()).toBeNull();
    const saved = await writeCaptureTarget({
      id: 'note-1',
      title: 'Research',
      bookmarkId: 'bm-1',
      localOnly: false,
      folderId: 'f-1',
    });
    expect(saved.id).toBe('note-1');
    expect((await readCaptureTarget())).toMatchObject({
      id: 'note-1',
      title: 'Research',
      bookmarkId: 'bm-1',
      localOnly: false,
      folderId: 'f-1',
    });
    await writeCaptureTarget(null);
    expect((await chrome.storage.local.get(CAPTURE_TARGET_KEY))[CAPTURE_TARGET_KEY]).toBeUndefined();
  });

  it('builds a headed Markdown section with source URL', () => {
    expect(buildAppendedSection({
      title: 'Page One',
      url: 'https://example.com/1',
      selectionMarkdown: 'First captured **paragraph**.',
    })).toBe('### Page One\n\nFirst captured **paragraph**.\n\nSource: <https://example.com/1>');
  });

  it('appends a section with a divider, keeps the original title, and dedupes attachments', () => {
    const driveAtt = { id: 'a1', name: 'one.jpg', mime: 'image/jpeg', driveFileId: 'drive-1', dataUri: 'data:image/jpeg;base64,AAA' };
    const localCopy = { id: 'a1', name: 'one.jpg', mime: 'image/jpeg', dataUri: 'data:image/jpeg;base64,AAA' };
    const secondAtt = { id: 'a2', name: 'two.jpg', mime: 'image/jpeg', dataUri: 'data:image/jpeg;base64,BBB' };
    const note = { ...createNote({ title: 'Master Research', body: 'Intro paragraph.', attachments: [driveAtt] }), _driveBody: 'body-1' };

    const updated = appendSectionToNote(note, '### Page Two\n\nMore details.', [localCopy, secondAtt]);
    expect(updated.title).toBe('Master Research');
    expect(updated.body).toBe('Intro paragraph.\n\n---\n\n### Page Two\n\nMore details.');
    expect(updated.attachments).toEqual([driveAtt, secondAtt]);
    expect(updated._driveBody).toBe('body-1');
    expect(updated.version).toBe(note.version + 1);
  });

  it('mergeAttachments skips entries without an id', () => {
    expect(mergeAttachments([{ id: 'x' }, null, {}], [{ id: 'x' }, { id: 'y' }])).toEqual([{ id: 'x' }, { id: 'y' }]);
  });
});
