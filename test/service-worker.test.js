import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { installFakeChrome } from './helpers/fake-chrome.js';
import * as sw from '../src/background/service-worker.js';
import * as bm from '../src/lib/bookmarks.js';
import { createNote } from '../src/lib/note.js';
import { encode, decode } from '../src/lib/codec.js';
import { getBackup } from '../src/lib/mirror.js';

beforeEach(() => installFakeChrome());

describe('service worker handlers', () => {
  it('the extension icon focuses an existing OWL-Note tab instead of opening a duplicate', async () => {
    const base = chrome.runtime.getURL('app.html');
    chrome.runtime.getContexts = async () => [{ contextType: 'TAB', tabId: 8, windowId: 2, documentUrl: `${base}#note` }];
    const updated = []; const created = [];
    chrome.tabs.update = async (id, opts) => { updated.push([id, opts]); };
    chrome.tabs.create = async (opts) => { created.push(opts); };
    await sw.handleActionClick();
    expect(updated).toEqual([[8, { active: true }]]);
    expect(created).toEqual([]);
  });

  it('a plain desktop-shortcut launch focuses the older app tab and closes only the duplicate', async () => {
    const base = chrome.runtime.getURL('app.html');
    chrome.runtime.getContexts = async () => [
      { contextType: 'TAB', tabId: 7, windowId: 2, documentUrl: `${base}#open-note` },
      { contextType: 'TAB', tabId: 99, windowId: 5, documentUrl: base },
    ];
    const updated = []; const removed = [];
    chrome.tabs.update = async (id, opts) => { updated.push([id, opts]); };
    chrome.tabs.remove = async (id) => { removed.push(id); };
    let response = null;
    expect(sw.handleRuntimeMessage({ type: 'owl-app-opened' }, { tab: { id: 99 } }, (value) => { response = value; })).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(response).toEqual({ reused: true });
    expect(updated).toEqual([[7, { active: true }]]);
    expect(removed).toEqual([99]);
  });

  it('reuses a registered app tab when runtime.getContexts is unavailable', async () => {
    chrome.runtime.getContexts = undefined; // Chrome < 116 / browser without the API
    const updated = []; const created = [];
    chrome.tabs.update = async (id, opts) => { updated.push([id, opts]); };
    chrome.tabs.create = async (opts) => { created.push(opts); };

    let registered = null;
    sw.handleRuntimeMessage(
      { type: 'owl-app-opened', dedupe: false, tabId: 41, windowId: 6 },
      {},
      (value) => { registered = value; },
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(registered).toEqual({ reused: false });

    await sw.handleActionClick();
    expect(updated).toEqual([[41, { active: true }]]);
    expect(created).toEqual([]);
  });

  it('handleInstalled creates the Notes root', async () => {
    const menus = [];
    chrome.contextMenus.create = (options) => menus.push(options);
    await sw.handleInstalled();
    const children = await chrome.bookmarks.getChildren('2');
    expect(children.some((c) => c.title === '📓 Notes')).toBe(true);
    expect(menus).toEqual([
      { id: 'owl-save-selection', title: 'Save selection to OWL-Note', contexts: ['selection'] },
      { id: 'owl-append-selection', title: 'Append selection to current note', visible: false, contexts: ['selection'] },
      { id: 'owl-page-menu', title: 'OWL-Note', contexts: ['page'] },
      { id: 'owl-capture-smart-page', parentId: 'owl-page-menu', title: 'Rebuild LLM chat to OWL-Note', contexts: ['page'] },
      { id: 'owl-append-smart-page', parentId: 'owl-page-menu', title: 'Append LLM chat to current note', visible: false, contexts: ['page'] },
      { id: 'owl-capture-full-page', parentId: 'owl-page-menu', title: 'Capture entire page to OWL-Note', contexts: ['page'] },
      { id: 'owl-append-full-page', parentId: 'owl-page-menu', title: 'Append entire page to current note', visible: false, contexts: ['page'] },
      { id: 'owl-transcribe-page', parentId: 'owl-page-menu', title: 'Live Transcription save to OWL-Note', contexts: ['page'] },
      { id: 'owl-transcribe-video', title: 'Live Transcription save to OWL-Note', contexts: ['video'] },
    ]);
  });

  it('updates dynamic append menu labels when a capture target is set', async () => {
    const updates = [];
    chrome.contextMenus.update = async (id, props) => { updates.push([id, props]); };
    await sw.syncCaptureTargetMenus({ id: 'n1', title: 'Project Research' });
    expect(updates).toEqual([
      ['owl-append-selection', { title: 'Append selection to “Project Research”', visible: true }],
      ['owl-append-smart-page', { title: 'Append LLM chat to “Project Research”', visible: true }],
      ['owl-append-full-page', { title: 'Append entire page to “Project Research”', visible: true }],
    ]);
  });

  it('appends multiple full-page and selection captures into one note without creating new notes or stealing focus', async () => {
    const root = await bm.ensureRoot();
    const first = createNote({ title: 'Multi-Page Research', body: 'Start here.' });
    const bookmarkId = await bm.createNote(root, first.title, await encode(first));
    const { writeCaptureTarget } = await import('../src/lib/capture-target.js');
    await writeCaptureTarget({ id: first.id, title: first.title, bookmarkId, localOnly: false, folderId: root });

    const createdTabs = [];
    chrome.tabs.create = async (opts) => { createdTabs.push(opts); };
    const capturePageOne = async () => ({
      dataUri: 'data:image/jpeg;base64,AQID', mime: 'image/jpeg', width: 1000, height: 2000, tiles: 2,
    });
    await sw.handleAppendFullPage(
      { menuItemId: 'owl-append-full-page', pageUrl: 'https://example.com/page-1' },
      { id: 10, windowId: 1, title: 'Page One', url: 'https://example.com/page-1' },
      capturePageOne,
    );
    await sw.handleAppendSelection(
      { menuItemId: 'owl-append-selection', selectionText: 'Key quote from page two', pageUrl: 'https://example.com/page-2' },
      { id: 11, windowId: 1, title: 'Page Two', url: 'https://example.com/page-2' },
    );

    const notes = await bm.allNotes(root);
    expect(notes).toHaveLength(1);
    const updated = await decode(notes[0].payload);
    expect(updated.id).toBe(first.id);
    expect(updated.title).toBe('Multi-Page Research');
    expect(updated.body).toContain('Start here.');
    expect(updated.body).toContain('### Page One');
    expect(updated.body).toContain('Source: <https://example.com/page-1>');
    expect(updated.body).toContain('### Page Two');
    expect(updated.body).toContain('> Key quote from page two');
    expect(updated.attachments).toHaveLength(1);
    expect(createdTabs).toEqual([]);
    const sig = (await chrome.storage.local.get('owl:quickCapture'))['owl:quickCapture'];
    expect(sig).toMatchObject({ id: first.id, openNote: false, appended: true });
    expect(sig.editImage).toBeUndefined();
  });

  it('appends a smart page capture to a device-local note and clears stale targets when deleted', async () => {
    const root = await bm.ensureRoot();
    const { saveBackup } = await import('../src/lib/mirror.js');
    const { readCaptureTarget, writeCaptureTarget } = await import('../src/lib/capture-target.js');
    let seed = 1;
    let filler = '';
    for (let i = 0; i < 12000; i += 1) { seed = (seed * 1664525 + 1013904223) >>> 0; filler += String.fromCharCode(33 + (seed % 90)); }
    const localNote = createNote({ title: 'Local Collector', body: `Initial.\n\n${filler}` });
    await saveBackup(localNote, { folderId: root, localOnly: true });
    await writeCaptureTarget({ id: localNote.id, title: localNote.title, bookmarkId: null, localOnly: true, folderId: root });

    await sw.handleAppendSmartPage(
      { menuItemId: 'owl-append-smart-page', pageUrl: 'https://chat.example/c/99' },
      { id: 12, windowId: 1, title: 'Chat 99', url: 'https://chat.example/c/99' },
      async () => ({ title: 'Chat 99', markdown: 'User: hi\n\nAssistant: hello', attachments: [] }),
    );
    const updated = (await getBackup(localNote.id)).current;
    expect(updated.title).toBe('Local Collector');
    expect(updated.body).toContain('Initial.');
    expect(updated.body).toContain('### Chat 99');
    expect(updated.body).toContain('User: hi');
    expect((await bm.allNotes(root))).toHaveLength(0);

    // A deleted target clears owl:captureTarget cleanly.
    const { removeBackup } = await import('../src/lib/mirror.js');
    await removeBackup(localNote.id);
    const res = await sw.handleAppendSelection(
      { menuItemId: 'owl-append-selection', selectionText: 'orphan quote', pageUrl: 'https://example.com/' },
      { id: 13, windowId: 1, title: 'Orphan', url: 'https://example.com/' },
    );
    expect(res).toBeNull();
    expect(await readCaptureTarget()).toBeNull();
  });

  it('serializes overlapping appends so neither capture overwrites the other', async () => {
    const root = await bm.ensureRoot();
    const base = createNote({ title: 'Batch', body: 'Header.' });
    const bookmarkId = await bm.createNote(root, base.title, await encode(base));
    const { writeCaptureTarget } = await import('../src/lib/capture-target.js');
    await writeCaptureTarget({ id: base.id, title: base.title, bookmarkId, localOnly: false, folderId: root });

    await Promise.all([
      sw.handleAppendSelection(
        { menuItemId: 'owl-append-selection', selectionText: 'Alpha', pageUrl: 'https://example.com/a' },
        { id: 21, windowId: 1, title: 'Tab A', url: 'https://example.com/a' },
      ),
      sw.handleAppendSelection(
        { menuItemId: 'owl-append-selection', selectionText: 'Beta', pageUrl: 'https://example.com/b' },
        { id: 22, windowId: 1, title: 'Tab B', url: 'https://example.com/b' },
      ),
    ]);

    const notes = await bm.allNotes(root);
    expect(notes).toHaveLength(1);
    const updated = await decode(notes[0].payload);
    expect(updated.body).toContain('Header.');
    expect(updated.body).toContain('### Tab A');
    expect(updated.body).toContain('> Alpha');
    expect(updated.body).toContain('### Tab B');
    expect(updated.body).toContain('> Beta');
  });

  it('refuses appending to a target note in Trash and clears owl:captureTarget', async () => {
    const { ensureTrash } = await import('../src/lib/trash.js');
    const { readCaptureTarget, writeCaptureTarget } = await import('../src/lib/capture-target.js');
    const root = await bm.ensureRoot();
    const trashId = await ensureTrash(root);
    const trashed = createNote({ title: 'Deleted Target', body: 'old' });
    const bookmarkId = await bm.createNote(trashId, trashed.title, await encode(trashed));
    await writeCaptureTarget({ id: trashed.id, title: trashed.title, bookmarkId, localOnly: false, folderId: trashId });

    const res = await sw.handleAppendSelection(
      { menuItemId: 'owl-append-selection', selectionText: 'should not append', pageUrl: 'https://example.com/' },
      { id: 30, windowId: 1, title: 'Nope', url: 'https://example.com/' },
    );
    expect(res).toBeNull();
    expect(await readCaptureTarget()).toBeNull();
    const [still] = await bm.allNotes(trashId);
    expect((await decode(still.payload)).body).toBe('old');
  });

  it('ignores a stale owl:appTab when runtime.getContexts reports no app tabs open', async () => {
    await chrome.storage.local.set({ 'owl:appTab': { tabId: 777, windowId: 1 } });
    chrome.runtime.getContexts = async () => [];
    const updated = [];
    const created = [];
    chrome.tabs.update = async (id, opts) => { updated.push([id, opts]); };
    chrome.tabs.create = async (opts) => { created.push(opts); };

    await sw.handleActionClick();
    expect(updated).toEqual([]);
    expect(created).toHaveLength(1);
    expect((await chrome.storage.local.get('owl:appTab'))['owl:appTab']).toBeUndefined();
  });

  it('mirrors a note when its bookmark changes', async () => {
    const root = await bm.ensureRoot();
    const note = createNote({ body: 'hello' });
    const payload = await encode(note);
    const id = await bm.createNote(root, note.title, payload);
    await sw.handleBookmarkChanged(id, { url: bm.buildNoteUrl(payload) });
    const backup = await getBackup(note.id);
    expect(backup.current.body).toBe('hello');
  });

  it('ignores an event the bookmark has already moved past', async () => {
    // A waking worker can handle a write after the next one has landed, or after the note
    // left its bookmark for this device. Mirroring that old text would roll the note back.
    const { saveBackup } = await import('../src/lib/mirror.js');
    const root = await bm.ensureRoot();
    const note = createNote({ body: 'first' });
    const first = await encode(note);
    const id = await bm.createNote(root, note.title, first);
    const newer = { ...note, body: 'second', version: note.version + 1 };
    await bm.updateNote(id, note.title, await encode(newer));
    await saveBackup(newer, { localOnly: false });
    await sw.handleBookmarkChanged(id, { url: bm.buildNoteUrl(first) }); // the stale event
    expect((await getBackup(note.id)).current.body).toBe('second');
    await bm.deleteNote(id); // now device-local, with no bookmark
    await saveBackup(newer, { folderId: root, localOnly: true });
    await sw.handleBookmarkChanged(id, { url: bm.buildNoteUrl(first) });
    expect((await getBackup(note.id)).localOnly).toBe(true);
  });

  it('keeps the full local copy of a Drive-backed note when its bookmark holds only the stub', async () => {
    const { saveBackup } = await import('../src/lib/mirror.js');
    const root = await bm.ensureRoot();
    const note = createNote({ body: 'the whole long body' });
    await saveBackup(note, { localOnly: false });
    const stub = { id: note.id, title: note.title, version: note.version, hash: note.hash, _driveBody: 'FID', preview: 'the whole' };
    const payload = await encode(stub);
    const id = await bm.createNote(root, note.title, payload);
    await sw.handleBookmarkChanged(id, { url: bm.buildNoteUrl(payload) });
    expect((await getBackup(note.id)).current.body).toBe('the whole long body');
  });

  it('records a note given a bookmark elsewhere as no longer device-local', async () => {
    // Another device shrank the note back under the cap and synced its bookmark here.
    const { saveBackup, isLocalOnly } = await import('../src/lib/mirror.js');
    const root = await bm.ensureRoot();
    const note = createNote({ body: 'too big once' });
    await saveBackup(note, { folderId: root, localOnly: true });
    const newer = { ...note, body: 'small again', version: note.version + 1 };
    const payload = await encode(newer);
    const id = await bm.createNote(root, note.title, payload);
    await sw.handleBookmarkChanged(id, { url: bm.buildNoteUrl(payload) });
    expect(await isLocalOnly(note.id)).toBe(false);
    expect((await getBackup(note.id)).current.body).toBe('small again');
  });

  it('leaves a note alone while the app, mid-save, has it marked device-local', async () => {
    // The app may be taking the note out of this very bookmark: its own last write says
    // where the note lives. Writing this copy over it could leave the note in no list.
    const { saveBackup, isLocalOnly } = await import('../src/lib/mirror.js');
    const root = await bm.ensureRoot();
    const note = createNote({ body: 'growing past the cap' });
    const payload = await encode(note);
    const id = await bm.createNote(root, note.title, payload);
    await saveBackup(note, { folderId: root, localOnly: true });
    await sw.handleBookmarkChanged(id, { url: bm.buildNoteUrl(payload) });
    expect(await isLocalOnly(note.id)).toBe(true);
  });

  it('handleSaveSelection saves a quoted-text fallback + source URL in root', async () => {
    const root = await bm.ensureRoot();
    await sw.handleSaveSelection(
      { menuItemId: 'owl-save-selection', selectionText: 'LLM output here', pageUrl: 'https://chat.example/c/1' },
      { title: 'A Chat', url: 'https://chat.example/c/1' },
    );
    const notes = await bm.allNotes(root);
    expect(notes.length).toBe(1);
    const note = await decode(notes[0].payload);
    expect(note.body).toBe('> LLM output here\n\nSource: <https://chat.example/c/1>');
  });

  it('captures rich selection Markdown in the clicked frame and uses the page H1 as title', async () => {
    const calls = [];
    chrome.scripting = { executeScript: async (options) => {
      calls.push(options);
      return [{ result: {
        title: 'Lessons From the Leaderboard: What 5,000+ Kagglers Taught Us About Improving AI Reasoning',
        markdown: '## Lesson 1\n\nUse **verifiable** reasoning.\n\n1. Check the answer\n2. Check the trace',
      } }];
    } };
    const root = await bm.ensureRoot();
    await sw.handleSaveSelection(
      { menuItemId: 'owl-save-selection', selectionText: 'plain fallback', pageUrl: 'https://developer.nvidia.com/blog/reasoning/', frameId: 4 },
      { id: 19, title: 'Long browser title | NVIDIA Technical Blog', url: 'https://developer.nvidia.com/blog/reasoning/' },
    );

    expect(calls).toHaveLength(1);
    expect(calls[0].target).toEqual({ tabId: 19, frameIds: [4] });
    expect(calls[0].args).toEqual(['smart-selection']);
    expect(typeof calls[0].func).toBe('function');
    const note = await decode((await bm.allNotes(root))[0].payload);
    expect(note.title).toBe('Lessons From the Leaderboard: What 5,000+ Kagglers Taught Us About Improving AI Reasoning');
    expect(note.body).toBe(
      '## Lesson 1\n\nUse **verifiable** reasoning.\n\n1. Check the answer\n2. Check the trace'
      + '\n\nSource: <https://developer.nvidia.com/blog/reasoning/>',
    );
  });

  it('saves selected objects as local attachments even when the selection has no plain text', async () => {
    const attachment = {
      id: 'selected-image', name: 'Diagram.jpg', mime: 'image/jpeg',
      dataUri: 'data:image/jpeg;base64,AQID', width: 600, height: 400,
    };
    const capture = async () => ({
      title: 'Selected architecture',
      markdown: '![Architecture diagram](owl-img:selected-image)',
      attachments: [attachment],
    });
    const root = await bm.ensureRoot();

    await sw.handleSaveSelection(
      { menuItemId: 'owl-save-selection', selectionText: '', pageUrl: 'https://chat.example/design' },
      { id: 29, title: 'Chat', url: 'https://chat.example/design' },
      capture,
    );

    const note = await decode((await bm.allNotes(root))[0].payload);
    expect(note.title).toBe('Selected architecture');
    expect(note.body).toContain('![Architecture diagram](owl-img:selected-image)');
    expect(note.body).toContain('Source: <https://chat.example/design>');
    expect(note.attachments).toEqual([attachment]);
  });

  it('ignores other menu items and empty selections', async () => {
    const root = await bm.ensureRoot();
    await sw.handleSaveSelection({ menuItemId: 'something-else', selectionText: 'x', pageUrl: 'https://e/' }, {});
    await sw.handleSaveSelection({ menuItemId: 'owl-save-selection', selectionText: '   ', pageUrl: 'https://e/' }, {});
    expect((await bm.allNotes(root)).length).toBe(0);
  });

  it('writes a quick-capture signal carrying the saved note id so an open app tab can reveal it', async () => {
    const root = await bm.ensureRoot();
    await sw.handleSaveSelection(
      { menuItemId: 'owl-save-selection', selectionText: 'capture me', pageUrl: 'https://e/' },
      { title: 'E', url: 'https://e/' },
    );
    const saved = await decode((await bm.allNotes(root))[0].payload);
    const sig = (await chrome.storage.local.get('owl:quickCapture'))['owl:quickCapture'];
    expect(sig).toBeTruthy();
    expect(sig.id).toBe(saved.id);       // the exact note just created
    expect(typeof sig.at).toBe('number'); // timestamp so repeated captures always change the value
    expect(sig.openNote).toBe(true);      // open and focus the exact selection note
  });

  it('saves a full-page JPEG as an image attachment with its source URL', async () => {
    const root = await bm.ensureRoot();
    const capture = async () => ({
      dataUri: 'data:image/jpeg;base64,AQID',
      mime: 'image/jpeg',
      width: 1200,
      height: 4200,
      tiles: 5,
    });
    const result = await sw.handleCaptureFullPage(
      { menuItemId: 'owl-capture-full-page', pageUrl: 'https://example.com/article' },
      { id: 17, windowId: 2, title: 'An [Excellent] Article', url: 'https://example.com/article' },
      capture,
    );

    expect(result).toBeTruthy();
    const notes = await bm.allNotes(root);
    expect(notes).toHaveLength(1);
    const note = await decode(notes[0].payload);
    expect(note.title).toBe('An [Excellent] Article');
    expect(note.body).toContain('![An \\[Excellent\\] Article](owl-img:');
    expect(note.body).toContain('Source: <https://example.com/article>');
    expect(note.attachments).toHaveLength(1);
    expect(note.attachments[0]).toMatchObject({
      name: 'An [Excellent] Article.jpg',
      mime: 'image/jpeg',
      dataUri: 'data:image/jpeg;base64,AQID',
      width: 1200,
      height: 4200,
    });
    const sig = (await chrome.storage.local.get('owl:quickCapture'))['owl:quickCapture'];
    expect(sig.id).toBe(note.id);
    expect(sig.openNote).toBe(true); // full-page captures focus this exact note in OWL-Note
    expect(sig.editImage).toBe(note.attachments[0].id); // ...and land in the photo editor
  });

  it('saves a smart full-page conversion with structured Markdown and copied images', async () => {
    const root = await bm.ensureRoot();
    const attachment = {
      id: 'photo1', name: 'Chart.jpg', mime: 'image/jpeg',
      dataUri: 'data:image/jpeg;base64,AQID', width: 800, height: 500,
    };
    const capture = async () => ({
      title: 'LLM debugging session',
      markdown: '## You\n\nExplain this chart.\n\n## ChatGPT\n\n```js\nconsole.log("fixed")\n```\n\n![Chart](owl-img:photo1)',
      attachments: [attachment],
      totalImages: 1,
      copiedImages: 1,
    });

    const result = await sw.handleCaptureSmartPage(
      { menuItemId: 'owl-capture-smart-page', pageUrl: 'https://chat.example/share/1' },
      { id: 27, windowId: 3, title: 'Chat page', url: 'https://chat.example/share/1' },
      capture,
    );

    expect(result).toBeTruthy();
    const note = await decode((await bm.allNotes(root))[0].payload);
    expect(note.title).toBe('LLM debugging session');
    expect(note.body).toContain('## You');
    expect(note.body).toContain('```js');
    expect(note.body).toContain('![Chart](owl-img:photo1)');
    expect(note.body).toContain('Source: <https://chat.example/share/1>');
    expect(note.attachments).toEqual([attachment]);
    const signal = (await chrome.storage.local.get('owl:quickCapture'))['owl:quickCapture'];
    expect(signal).toMatchObject({ id: note.id, openNote: true });
    expect(signal).not.toHaveProperty('editImage'); // a converted page is text to read, not a photo
  });

  // Mock getContexts the way REAL chrome behaves: when a documentUrls filter is passed it
  // exact-matches the full document URL (fragment included). So if the SW ever regressed to
  // documentUrls:[app.html], a note-showing tab (app.html#hash) would be filtered out here —
  // failing the #fragment test below. This locks in BOTH halves of the fix (drop the filter
  // AND prefix-match), not just the match logic.
  const fakeContexts = (list) => async (filter) => (filter && filter.documentUrls)
    ? list.filter((c) => filter.documentUrls.includes(c.documentUrl))
    : list;

  it('focuses an already-open OWL-Note tab (permission-free) instead of opening a new one', async () => {
    await bm.ensureRoot();
    let seenFilter = null;
    const base = chrome.runtime.getURL('app.html');
    chrome.runtime.getContexts = async (filter) => {
      seenFilter = filter;
      return fakeContexts([{ contextType: 'TAB', tabId: 7, windowId: 3, documentUrl: base }])(filter);
    };
    const updated = []; const focused = []; const created = [];
    chrome.tabs.update = async (id, o) => { updated.push([id, o]); };
    chrome.tabs.create = async (o) => { created.push(o); return {}; };
    chrome.windows.update = async (id, o) => { focused.push([id, o]); };

    await sw.handleSaveSelection({ menuItemId: 'owl-save-selection', selectionText: 'hi', pageUrl: 'https://e/' }, {});

    expect(seenFilter.contextTypes).toEqual(['TAB']);
    expect(seenFilter.documentUrls).toBeUndefined();    // must NOT exact-filter (fragments would be missed)
    expect(updated).toEqual([[7, { active: true }]]);   // activate the existing tab
    expect(focused).toEqual([[3, { focused: true }]]);  // and bring its window forward
    expect(created).toEqual([]);                         // did NOT spawn a duplicate tab
  });

  it('focuses a tab that is showing a note (app.html#<hash>), not a duplicate', async () => {
    // The common case: the open app tab deep-links a note, so its URL carries a #fragment.
    // With the realistic getContexts mock, an exact documentUrls:[app.html] filter would
    // exclude this tab -> a new tab would be created -> this test fails. So it guards both
    // the "no exact filter" and the "prefix-match" halves of the fix.
    await bm.ensureRoot();
    chrome.runtime.getContexts = fakeContexts([
      { contextType: 'TAB', tabId: 12, windowId: 4, documentUrl: `${chrome.runtime.getURL('app.html')}#eyJpZCI6ImFiYyJ9` },
    ]);
    const updated = []; const created = [];
    chrome.tabs.update = async (id, o) => { updated.push([id, o]); };
    chrome.tabs.create = async (o) => { created.push(o); return {}; };

    await sw.handleSaveSelection({ menuItemId: 'owl-save-selection', selectionText: 'hi', pageUrl: 'https://e/' }, {});

    expect(updated).toEqual([[12, { active: true }]]); // focused the note-showing tab
    expect(created).toEqual([]);                        // and did NOT open a duplicate
  });

  it('opens a new app tab when none is open', async () => {
    await bm.ensureRoot();
    chrome.runtime.getContexts = async () => [];
    const updated = []; const created = [];
    chrome.tabs.update = async (id, o) => { updated.push([id, o]); };
    chrome.tabs.create = async (o) => { created.push(o); return {}; };

    await sw.handleSaveSelection({ menuItemId: 'owl-save-selection', selectionText: 'hi', pageUrl: 'https://e/' }, {});

    expect(created).toEqual([{ url: 'app.html' }]);
    expect(updated).toEqual([]);
  });

  it('falls back to opening a tab if getContexts is unavailable/throws', async () => {
    await bm.ensureRoot();
    chrome.runtime.getContexts = async () => { throw new Error('unsupported'); };
    const created = [];
    chrome.tabs.create = async (o) => { created.push(o); return {}; };

    await sw.handleSaveSelection({ menuItemId: 'owl-save-selection', selectionText: 'hi', pageUrl: 'https://e/' }, {});

    expect(created).toEqual([{ url: 'app.html' }]);
  });
});

// A capture's badge is browser state that outlives the worker. When Chrome stopped the
// worker during a slow Drive upload, nothing ever replaced "99%" — it stayed for good.
describe('service worker — interrupted captures', () => {
  const captured = { dataUri: 'data:image/jpeg;base64,AQID', mime: 'image/jpeg', width: 1, height: 1 };
  const fullPage = { menuItemId: 'owl-capture-full-page', pageUrl: 'https://example.com/' };
  const tab = { id: 17, windowId: 2, title: 'Page', url: 'https://example.com/' };

  function recordBadges(chrome) {
    const badges = [];
    chrome.action.setBadgeText = async ({ text }) => { badges.push(text); };
    return badges;
  }

  it('shows the capture is saving once every tile is in, then the checkmark', async () => {
    const chrome = installFakeChrome({ session: true });
    const badges = recordBadges(chrome);
    await sw.handleCaptureFullPage(fullPage, tab, async (_tab, { onProgress }) => {
      await onProgress({ completed: 16, total: 16 });
      return captured;
    });
    expect(badges.slice(-3)).toEqual(['99%', '…', '✓']);
  });

  it('marks a capture as under way, and clears the mark when it ends', async () => {
    const chrome = installFakeChrome({ session: true });
    let release;
    const running = sw.handleCaptureFullPage(fullPage, tab, () => new Promise((resolve) => { release = resolve; }));
    await new Promise((r) => setTimeout(r, 0));
    expect(Object.keys(await chrome.storage.session.get(null))).toHaveLength(1);
    // The worker running this capture must not mistake its own mark for an abandoned one.
    expect(await sw.clearInterruptedCaptures()).toBe(false);

    release(captured);
    await running;
    expect(await chrome.storage.session.get(null)).toEqual({});
  });

  it('clears the mark when the capture fails, too', async () => {
    const chrome = installFakeChrome({ session: true });
    await sw.handleCaptureFullPage(fullPage, tab, async () => { throw new Error('tab closed'); });
    expect(await chrome.storage.session.get(null)).toEqual({});
  });

  it('replaces a stale badge left by a worker stopped mid-capture', async () => {
    const chrome = installFakeChrome({ session: true });
    const badges = recordBadges(chrome);
    await chrome.storage.session.set({ 'owl:captureInflight:gone:1': { instance: 'gone', at: 1 } });

    expect(await sw.clearInterruptedCaptures()).toBe(true);
    expect(badges).toEqual(['!']);
    expect(await chrome.storage.session.get(null)).toEqual({});
    expect(await sw.clearInterruptedCaptures()).toBe(false); // handled once
  });
});

describe('service worker — every capture is kept awake, tracked and never left at 99%', () => {
  const captured = { dataUri: 'data:image/jpeg;base64,AQID', mime: 'image/jpeg', width: 1, height: 1 };
  const fullPage = { menuItemId: 'owl-capture-full-page', pageUrl: 'https://example.com/' };
  const smartPage = { menuItemId: 'owl-capture-smart-page', pageUrl: 'https://example.com/' };
  const selection = { menuItemId: 'owl-save-selection', selectionText: 'quoted', pageUrl: 'https://example.com/' };
  const tab = { id: 17, windowId: 2, title: 'Page', url: 'https://example.com/' };

  afterEach(() => { vi.useRealTimers(); });

  function recordBadges(chrome) {
    const badges = [];
    chrome.action.setBadgeText = async ({ text }) => { badges.push(text); };
    return badges;
  }

  // Chrome stops a worker 30 s after its last extension call; a pending upload does not
  // count. Each handler must ping while its work is outstanding.
  for (const [name, info, finish] of [
    ['full-page capture', fullPage, captured],
    ['smart page capture', smartPage, { markdown: 'text', attachments: [] }],
    ['selection save', selection, { markdown: 'text', attachments: [] }],
  ]) {
    it(`keeps the worker awake during a ${name}`, async () => {
      const chrome = installFakeChrome({ session: true });
      chrome.runtime.getPlatformInfo = vi.fn(async () => ({}));
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      let release;
      const handler = info === fullPage ? sw.handleCaptureFullPage : info === smartPage ? sw.handleCaptureSmartPage : sw.handleSaveSelection;
      const running = handler(info, tab, () => new Promise((resolve) => { release = resolve; }));
      await vi.advanceTimersByTimeAsync(45_000);
      expect(chrome.runtime.getPlatformInfo.mock.calls.length).toBeGreaterThanOrEqual(2);
      release(finish);
      await running;
      const after = chrome.runtime.getPlatformInfo.mock.calls.length;
      await vi.advanceTimersByTimeAsync(45_000);
      expect(chrome.runtime.getPlatformInfo.mock.calls.length).toBe(after); // stops once saved
    });
  }

  it('records the capture\'s note id in its marker, for a worker that finds it orphaned', async () => {
    const chrome = installFakeChrome({ session: true });
    const marks = [];
    const set = chrome.storage.session.set.bind(chrome.storage.session);
    chrome.storage.session.set = async (obj) => { marks.push(...Object.values(obj)); return set(obj); };
    const { note } = await sw.handleCaptureFullPage(fullPage, tab, async () => captured);
    expect(marks.map((m) => m.noteId)).toContain(note.id);
  });

  it('tracks a selection save like a page capture, and flashes "!" when it fails', async () => {
    const chrome = installFakeChrome({ session: true });
    const badges = recordBadges(chrome);
    let release;
    const running = sw.handleSaveSelection(selection, tab, () => new Promise((resolve) => { release = resolve; }));
    await new Promise((r) => setTimeout(r, 0));
    expect(Object.keys(await chrome.storage.session.get(null))).toHaveLength(1);
    release({ markdown: 'text', attachments: [] });
    await running;
    expect(badges.slice(-2)).toEqual(['…', '✓']);
    expect(await chrome.storage.session.get(null)).toEqual({});

    await sw.handleSaveSelection(selection, tab, async () => { throw new Error('page went away'); });
    expect(badges.at(-1)).toBe('!');
    expect(await chrome.storage.session.get(null)).toEqual({});
  });

  it('never lets an old "!" clear blank a newer capture\'s progress', async () => {
    const chrome = installFakeChrome({ session: true });
    const badges = recordBadges(chrome);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await sw.handleCaptureFullPage(fullPage, tab, async () => { throw new Error('tab closed'); });
    expect(badges.at(-1)).toBe('!');
    let release;
    const running = sw.handleCaptureFullPage(fullPage, tab, async (_tab, { onProgress }) => {
      await onProgress({ completed: 3, total: 16 });
      return new Promise((resolve) => { release = resolve; });
    });
    await vi.advanceTimersByTimeAsync(9000); // past the failed capture's 8 s clear
    expect(badges.at(-1)).toBe('19%');
    release(captured);
    await running;
  });

  it('does not paint "!" over a capture this worker is running', async () => {
    const chrome = installFakeChrome({ session: true });
    let release;
    const running = sw.handleCaptureFullPage(fullPage, tab, () => new Promise((resolve) => { release = resolve; }));
    await new Promise((r) => setTimeout(r, 0));
    await chrome.storage.session.set({ 'owl:captureInflight:gone:1': { instance: 'gone', at: 1 } });
    const badges = recordBadges(chrome);
    expect(await sw.clearInterruptedCaptures()).toBe(true);
    expect(badges).toEqual([]);
    release(captured);
    await running;
  });

  it('files the interrupted capture\'s note at once, instead of leaving it hidden', async () => {
    const chrome = installFakeChrome({ session: true });
    const root = await bm.ensureRoot();
    await chrome.storage.local.set({
      'note:N1': { current: { id: 'N1', title: 'Page', body: 'x', attachments: [] }, previous: null, localOnly: false, pending: { folderId: root, at: Date.now() } },
    });
    await chrome.storage.session.set({ 'owl:captureInflight:gone:1': { instance: 'gone', at: 1, noteId: 'N1' } });
    const titles = [];
    chrome.action.setTitle = async ({ title }) => { titles.push(title); };

    expect(await sw.clearInterruptedCaptures()).toBe(true);
    expect(await getBackup('N1')).toMatchObject({ localOnly: true, folderId: root });
    expect(titles.at(-1)).toMatch(/saved on this device only/);
  });
});
