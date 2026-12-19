// src/background/service-worker.js
import { allNotes, ensureRoot, isNoteUrl, payloadAt, payloadFromUrl, listNotebooks, createNotebook } from '../lib/bookmarks.js';
import {
  startSession, appendCues, getSession, getSessionMeta, getSessionTail, patchSession,
  stopSession, clearSession, isSilent,
} from '../lib/capture-session.js';
import {
  ON_DEVICE_LANGUAGES, pickSpeechLanguage, SPEECH_LANG_KEY, speechLanguageName,
} from '../lib/native-speech.js';
import { buildTranscriptNote, cuesToMarkdown } from '../lib/transcript.js';
import {
  fetchPageText, isYouTubeWatchUrl, pickSubtitleTrack, subtitleCues, subtitleFetchUrl, youtubeSubtitleInfo,
} from '../lib/youtube-subtitles.js';
import { decode, noteIdOf } from '../lib/codec.js';
import { captureFullPage } from '../lib/full-page-capture.js';
import { captureSmartPage } from '../lib/smart-page-capture.js';
import { captureSmartSelection } from '../lib/smart-selection-capture.js';
import { saveBackup, getBackup, fileAbandonedSave } from '../lib/mirror.js';
import { bookmarkedNoteIds, liveFolderOr } from '../lib/stranded.js';
import { contentHash, createNote } from '../lib/note.js';
import { saveNote } from '../lib/save-note.js';
import { TRASH_ID_KEY, TRASH_TITLE } from '../lib/trash.js';
import { buildQuickNote } from '../lib/quick-note.js';
import { withKeepAlive } from '../lib/keepalive.js';
import * as noteDrive from '../lib/note-drive.js';
import {
  CAPTURE_TARGET_KEY, FLUSH_OPEN_NOTE_MESSAGE, appendSectionToNote, buildAppendedSection,
  normalizeCaptureTarget, readCaptureTarget, shortTargetTitle, writeCaptureTarget,
} from '../lib/capture-target.js';

const SAVE_SELECTION_ID = 'owl-save-selection';
const APPEND_SELECTION_ID = 'owl-append-selection';
const CAPTURE_FULL_PAGE_ID = 'owl-capture-full-page';
const APPEND_FULL_PAGE_ID = 'owl-append-full-page';
const CAPTURE_SMART_PAGE_ID = 'owl-capture-smart-page';
const APPEND_SMART_PAGE_ID = 'owl-append-smart-page';
const TRANSCRIBE_ID = 'owl-transcribe-video';
const TRANSCRIBE_PAGE_ID = 'owl-transcribe-page';
const PAGE_MENU_ID = 'owl-page-menu';
const TRANSCRIPTS_NOTEBOOK = 'Transcripts';
const TRANSCRIBE_ARM_KEY = 'owl:transcribeArm';
const TRANSCRIBE_ARM_TTL_MS = 30 * 60 * 1000;
const TRANSCRIBE_SETUP_TEXT = 'One-time language download: click “Enable and continue” in the OWL-Note window.';
// Only reachable when the page navigated out from under a starting session, which
// revokes activeTab. A plain repeat of the gesture re-grants it.
const TRANSCRIBE_REINVOKE_TEXT = 'This page changed while transcription was starting. Right-click “Live Transcription save to OWL-Note” again.';
const APP_OPENED_MESSAGE = 'owl-app-opened';
const APP_TAB_KEY = 'owl:appTab';

// A capture's progress badge is browser state and outlives the worker that set it. Each
// running capture leaves a marker naming this worker; a marker from any other worker
// found at startup means that worker was stopped mid-capture, and nothing else would
// ever replace its "99%".
const WORKER_INSTANCE = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random()}`;
const CAPTURE_INFLIGHT_PREFIX = 'owl:captureInflight:';
let captureSeq = 0;
let activeCaptures = 0;

// Every badge write takes a turn. The delayed clear after "!" or "✓" only runs if nothing
// has written the badge since; otherwise it would blank a newer capture's progress.
let badgeTurn = 0;
// A one-shot signal the app tab watches (chrome.storage.onChanged): after a capture it
// jumps to All notes (root) so the new note shows on top. Carries {id, at} — a fresh
// timestamp each time so back-to-back captures always register as a change.
const QUICK_CAPTURE_KEY = 'owl:quickCapture';
let appendQueue = Promise.resolve();

function captureTargetMenuSpecs(target) {
  if (target) {
    const label = shortTargetTitle(target.title);
    return {
      [APPEND_SELECTION_ID]: { title: `Append selection to “${label}”`, visible: true },
      [APPEND_SMART_PAGE_ID]: { title: `Append LLM chat to “${label}”`, visible: true },
      [APPEND_FULL_PAGE_ID]: { title: `Append entire page to “${label}”`, visible: true },
    };
  }
  return {
    [APPEND_SELECTION_ID]: { title: 'Append selection to current note', visible: false },
    [APPEND_SMART_PAGE_ID]: { title: 'Append LLM chat to current note', visible: false },
    [APPEND_FULL_PAGE_ID]: { title: 'Append entire page to current note', visible: false },
  };
}

let menuQueue = Promise.resolve();
const enqueueMenu = (work) => {
  const task = menuQueue.catch(() => {}).then(work);
  menuQueue = task.catch(() => {});
  return task;
};

export function syncCaptureTargetMenus(targetArg) {
  return enqueueMenu(async () => {
    if (!chrome.contextMenus?.update) return;
    const target = targetArg !== undefined ? normalizeCaptureTarget(targetArg) : await readCaptureTarget();
    const specs = captureTargetMenuSpecs(target);
    for (const [id, props] of Object.entries(specs)) {
      try { await chrome.contextMenus.update(id, props); } catch { /* menu not registered yet */ }
    }
  });
}

export function handleInstalled() {
  return enqueueMenu(async () => {
    await ensureRoot();
    // create() refuses an id that already exists, which could leave an update with the
    // previous version's menu.
    await chrome.contextMenus?.removeAll?.();
    const target = await readCaptureTarget();
    const appendSpecs = captureTargetMenuSpecs(target);
    // These commands are explicit gestures and therefore grant temporary activeTab.
    chrome.contextMenus?.create({ id: SAVE_SELECTION_ID, title: 'Save selection to OWL-Note', contexts: ['selection'] });
    chrome.contextMenus?.create({ id: APPEND_SELECTION_ID, ...appendSpecs[APPEND_SELECTION_ID], contexts: ['selection'] });
    // When several of an extension's items apply, Chrome files them under a submenu titled
    // with the full store name, which is too long for a right-click menu. Our own single
    // parent keeps that label short. Transcribe is the only item that applies on a video,
    // so it stays one click away there.
    chrome.contextMenus?.create({ id: PAGE_MENU_ID, title: 'OWL-Note', contexts: ['page'] });
    chrome.contextMenus?.create({ id: CAPTURE_SMART_PAGE_ID, parentId: PAGE_MENU_ID, title: 'Rebuild LLM chat to OWL-Note', contexts: ['page'] });
    chrome.contextMenus?.create({ id: APPEND_SMART_PAGE_ID, parentId: PAGE_MENU_ID, ...appendSpecs[APPEND_SMART_PAGE_ID], contexts: ['page'] });
    chrome.contextMenus?.create({ id: CAPTURE_FULL_PAGE_ID, parentId: PAGE_MENU_ID, title: 'Capture entire page to OWL-Note', contexts: ['page'] });
    chrome.contextMenus?.create({ id: APPEND_FULL_PAGE_ID, parentId: PAGE_MENU_ID, ...appendSpecs[APPEND_FULL_PAGE_ID], contexts: ['page'] });
    chrome.contextMenus?.create({ id: TRANSCRIBE_PAGE_ID, parentId: PAGE_MENU_ID, title: 'Live Transcription save to OWL-Note', contexts: ['page'] });
    chrome.contextMenus?.create({ id: TRANSCRIBE_ID, title: 'Live Transcription save to OWL-Note', contexts: ['video'] });
  });
}

export async function handleActionClick(tab) {
  await focusOrOpenApp();
}

// Capture the selected DOM while the context-menu click grants activeTab access.
// Restricted pages and browser-internal URLs reject injection; callers then use
// contextMenus.selectionText as a quoted plain-text fallback.
export async function captureRichSelection(info, tab, capture = captureSmartSelection) {
  if (!Number.isInteger(tab?.id) || !chrome.scripting?.executeScript) return null;
  try {
    return await capture(info, tab, { onProgress: showCaptureProgress });
  } catch {
    return null;
  }
}

// Save the right-clicked selection as a formatted note with a source URL, then
// bring OWL-Note to the front so the capture is immediately visible on top of All notes.
export async function handleSaveSelection(info, tab, capture = captureRichSelection) {
  if (info.menuItemId !== SAVE_SELECTION_ID) return;
  // A selection with images shows the same progress badge as a page capture and uploads
  // them to Drive, so it gets the same tracking: kept awake, marked as under way, a
  // "saving" badge, and a failure badge instead of a "99%" that never changes.
  await trackCapture((noteCreated) => saveSelection(info, tab, capture, noteCreated));
}

async function saveSelection(info, tab, capture, noteCreated) {
  try {
    const selection = (info.selectionText || '').trim();
    const url = info.pageUrl || (tab && tab.url) || '';
    const title = (tab && tab.title) || ''; // best-effort; no `tabs` permission required
    const rich = await capture(info, tab);
    if (!selection && !rich?.markdown?.trim()) {
      await clearCaptureBadge(); // the rich capture may have shown progress
      return;
    }
    await showCaptureSaving();
    const { title: noteTitle, body } = buildQuickNote({
      title: rich?.title || title,
      url,
      selection,
      selectionMarkdown: rich?.markdown || '',
    });
    const note = createNote({ title: noteTitle, body, attachments: rich?.attachments || [] });
    await noteCreated(note.id);
    const root = await ensureRoot();
    await saveNote(note, root, undefined);
    // Signal the (possibly already-open) app tab to reveal it, THEN focus/open the tab.
    // Written first so an open tab reacts as it comes forward; best-effort, never fatal.
    await signalQuickCapture(note, { openNote: true });
    await focusOrOpenApp();
    await flashSaved();
  } catch (error) {
    console.warn('[owl-note] Saving the selection failed:', error);
    await flashCaptureError(error);
  }
}

function cleanCaptureTitle(value) {
  return String(value || '').replace(/\s+/g, ' ').trim() || 'Full-page capture';
}

function captureFilename(title) {
  const stem = cleanCaptureTitle(title)
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-')
    .replace(/[. ]+$/g, '')
    .slice(0, 80) || 'full-page';
  return `${stem}.jpg`;
}

function markdownAlt(value) {
  return cleanCaptureTitle(value).replace(/[\\\[\]]/g, '\\$&');
}

async function signalQuickCapture(note, { openNote = false, editImage = null, appended = false } = {}) {
  try {
    await chrome.storage?.local?.set?.({
      [QUICK_CAPTURE_KEY]: {
        id: note.id,
        at: Date.now(),
        openNote,
        ...(editImage ? { editImage } : {}),
        ...(appended ? { appended: true, title: note.title || '' } : {}),
      },
    });
  } catch { /* best-effort */ }
}

async function requestFlushOpenNote(noteId) {
  if (!chrome.runtime?.sendMessage || !noteId) return;
  let timer = null;
  try {
    const send = Promise.resolve(chrome.runtime.sendMessage({ type: FLUSH_OPEN_NOTE_MESSAGE, noteId }));
    const timeout = new Promise((resolve) => { timer = setTimeout(resolve, 1000); });
    await Promise.race([send.catch(() => {}), timeout]);
  } catch {
    /* no app tab listening */
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function isTrashFolder(folderId, root) {
  if (!folderId || folderId === root) return false;
  try {
    const stored = (await chrome.storage.local.get(TRASH_ID_KEY))[TRASH_ID_KEY];
    if (stored === folderId) {
      const [node] = await chrome.bookmarks.get(stored).catch(() => []);
      if (node && !node.url && node.parentId === root) return true;
    }
    const [node] = await chrome.bookmarks.get(folderId).catch(() => []);
    return !!(node && !node.url && node.parentId === root && node.title === TRASH_TITLE);
  } catch {
    return false;
  }
}

async function resolveBookmarkTarget(bookmarkId, targetId, fallbackFolderId, root) {
  const payload = await payloadAt(bookmarkId);
  if (!payload) return null;
  const decoded = await decode(payload);
  if (decoded?.id !== targetId) return null;
  let note = decoded;
  if (decoded._driveBody && decoded.body === undefined) {
    const backup = await getBackup(decoded.id);
    if (backup?.current?.body !== undefined && backup.current.hash === decoded.hash) {
      note = { ...backup.current, _driveBody: decoded._driveBody };
    } else {
      const full = await decode(await noteDrive.loadNoteBody(decoded._driveBody));
      note = { ...full, _driveBody: decoded._driveBody };
    }
  }
  const [node] = await chrome.bookmarks.get(bookmarkId).catch(() => []);
  const folderId = node?.parentId || fallbackFolderId || root;
  if (await isTrashFolder(folderId, root)) {
    await writeCaptureTarget(null);
    throw new Error('The target note is in Trash — restore it or open another note in OWL-Note');
  }
  return { note, bookmarkId, folderId };
}

async function loadTargetNote(target, root) {
  if (target.bookmarkId) {
    const found = await resolveBookmarkTarget(target.bookmarkId, target.id, target.folderId, root);
    if (found) return found;
  }
  const backup = await getBackup(target.id);
  if (backup?.localOnly && backup.current) {
    const folderId = backup.folderId || target.folderId || root;
    if (await isTrashFolder(folderId, root)) {
      await writeCaptureTarget(null);
      throw new Error('The target note is in Trash — restore it or open another note in OWL-Note');
    }
    return { note: backup.current, bookmarkId: null, folderId };
  }
  // Handle notes promoted from localOnly -> bookmark before owl:captureTarget updated.
  const entries = await allNotes(root).catch(() => []);
  for (const entry of entries) {
    let id = null;
    try { id = await noteIdOf(entry.payload); } catch { continue; }
    if (id !== target.id) continue;
    const found = await resolveBookmarkTarget(entry.bookmarkId, target.id, entry.folderId, root);
    if (found) return found;
  }
  await writeCaptureTarget(null);
  throw new Error('The target note was deleted — open another note in OWL-Note');
}

function appendToTargetNote(payload, noteCreated) {
  const run = appendQueue.catch(() => {}).then(async () => {
    const target = await readCaptureTarget();
    if (!target) throw new Error('Open a note in OWL-Note first to append captures');
    await requestFlushOpenNote(target.id);
    const refreshed = await readCaptureTarget();
    const activeTarget = refreshed && refreshed.id === target.id ? refreshed : target;
    const root = await ensureRoot();
    const { note: existing, bookmarkId, folderId } = await loadTargetNote(activeTarget, root);
    if (existing.locked) throw new Error('Cannot append to a locked note');
    const updated = appendSectionToNote(existing, payload.section, payload.attachments);
    await noteCreated(updated.id);
    const saved = await saveNote(updated, folderId, bookmarkId || undefined);
    await writeCaptureTarget({
      id: saved.note.id,
      title: saved.note.title,
      bookmarkId: saved.bookmarkId || null,
      localOnly: !saved.bookmarkId,
      folderId,
    });
    // Keep the user on the browser tab so multiple pages can be appended in a row.
    await signalQuickCapture(saved.note, { openNote: false, appended: true });
    await flashSaved(`OWL-Note — appended to “${shortTargetTitle(saved.note.title)}”`);
    return { note: saved.note, saved };
  });
  appendQueue = run.catch(() => {});
  return run;
}

async function showCaptureProgress({ completed = 0, total = 1 } = {}) {
  badgeTurn += 1;
  try {
    const percent = Math.min(99, Math.round((completed / Math.max(1, total)) * 100));
    await chrome.action?.setBadgeText?.({ text: `${percent}%` });
    await chrome.action?.setBadgeBackgroundColor?.({ color: '#3567c8' });
    await chrome.action?.setTitle?.({ title: `OWL-Note — capturing page (${completed}/${total})` });
  } catch { /* progress is cosmetic */ }
}

// The tiles are in; what remains is the save, which can take minutes when a large capture
// uploads to Drive. Say so, rather than leave "99%" looking stuck.
async function showCaptureSaving() {
  badgeTurn += 1;
  try {
    await chrome.action?.setBadgeText?.({ text: '…' });
    await chrome.action?.setBadgeBackgroundColor?.({ color: '#3567c8' });
    await chrome.action?.setTitle?.({ title: 'OWL-Note — saving the capture…' });
  } catch { /* progress is cosmetic */ }
}

async function clearCaptureBadge() {
  badgeTurn += 1;
  try {
    await chrome.action?.setBadgeText?.({ text: '' });
    await chrome.action?.setTitle?.({ title: 'Open OWL-Note' });
  } catch { /* badge is cosmetic */ }
}

// Run a capture with the worker kept alive and a marker recording that it is under way.
// The capture hands over its note's id once it has one (`noteCreated`), so a worker that
// finds this marker orphaned can file that exact note instead of leaving it hidden.
async function trackCapture(work) {
  const store = globalThis.chrome?.storage?.session;
  const key = `${CAPTURE_INFLIGHT_PREFIX}${WORKER_INSTANCE}:${++captureSeq}`;
  const at = Date.now();
  const mark = async (extra) => {
    try { await store?.set?.({ [key]: { instance: WORKER_INSTANCE, at, ...extra } }); } catch { /* best-effort */ }
  };
  await mark();
  activeCaptures += 1;
  try {
    return await withKeepAlive(() => work((noteId) => mark({ noteId })));
  } finally {
    activeCaptures -= 1;
    try { await store?.remove?.(key); } catch { /* best-effort */ }
  }
}

// A marker left by another worker means that worker was stopped mid-capture. Its note,
// if it got that far, is known dead and is filed as device-local now rather than after
// the app's grace period; then the stale "99%" is replaced.
export async function clearInterruptedCaptures() {
  const store = globalThis.chrome?.storage?.session;
  if (!store?.get) return false;
  const all = await store.get(null);
  const stale = Object.entries(all || {})
    .filter(([k, v]) => k.startsWith(CAPTURE_INFLIGHT_PREFIX) && v?.instance !== WORKER_INSTANCE);
  if (!stale.length) return false;
  await store.remove(stale.map(([k]) => k));

  let kept = 0;
  const noteIds = stale.map(([, v]) => v?.noteId).filter(Boolean);
  if (noteIds.length) {
    try {
      const root = await ensureRoot();
      let listed = null;
      const bookmarkedIds = async () => (listed ??= await bookmarkedNoteIds(root));
      const folderFor = (folderId) => liveFolderOr(root, folderId);
      for (const id of noteIds) {
        if (await fileAbandonedSave(id, { bookmarkedIds, folderFor })) kept += 1;
      }
    } catch (error) {
      console.warn('[owl-note] Could not file an interrupted capture; the app will retry:', error);
    }
  }
  // A capture this worker is already running owns the badge; do not paint over it.
  if (!activeCaptures) {
    await flashCaptureError(new Error(kept
      ? 'The last capture was interrupted, and is saved on this device only'
      : 'The last capture stopped before it finished'));
  }
  return true;
}

async function flashCaptureError(error) {
  const reason = String(error?.message || error || 'Capture failed').slice(0, 160);
  const turn = ++badgeTurn;
  try {
    await chrome.action?.setBadgeText?.({ text: '!' });
    await chrome.action?.setBadgeBackgroundColor?.({ color: '#b3261e' });
    await chrome.action?.setTitle?.({ title: `OWL-Note — ${reason}` });
    setTimeout(() => {
      if (turn !== badgeTurn) return;
      chrome.action?.setBadgeText?.({ text: '' });
      chrome.action?.setTitle?.({ title: 'Open OWL-Note' });
    }, 8000);
  } catch { /* badge is cosmetic */ }
}

// Capture before focusing OWL-Note (captureVisibleTab always targets the active
// tab), stitch locally, then use the normal attachment and optional Drive path.
export async function handleCaptureFullPage(info, tab, capture = captureFullPage) {
  if (info.menuItemId !== CAPTURE_FULL_PAGE_ID) return null;
  return trackCapture((noteCreated) => saveFullPageCapture(info, tab, capture, noteCreated));
}

async function saveFullPageCapture(info, tab, capture, noteCreated) {
  try {
    await showCaptureProgress({ completed: 0, total: 1 });
    const captured = await capture(tab, { onProgress: showCaptureProgress });
    if (!captured?.dataUri) throw new Error('The browser returned an empty capture');
    await showCaptureSaving();

    const title = cleanCaptureTitle(tab?.title);
    const id = contentHash(captured.dataUri);
    const attachment = {
      id,
      name: captureFilename(title),
      mime: captured.mime || 'image/jpeg',
      dataUri: captured.dataUri,
      width: captured.width,
      height: captured.height,
    };
    const imageRef = `![${markdownAlt(title)}](owl-img:${id})`;
    const { body } = buildQuickNote({
      title,
      url: info.pageUrl || tab?.url || '',
      selectionMarkdown: imageRef,
    });
    const note = createNote({ title, body, attachments: [attachment] });
    await noteCreated(note.id);
    const root = await ensureRoot();
    const saved = await saveNote(note, root, undefined);
    // Unlike a clipped selection, a full-page screenshot is the user's explicit
    // destination: ask the app to open this exact note, not merely reveal it in the
    // list — and to open the screenshot in the photo editor, ready to mark up.
    await signalQuickCapture(note, { openNote: true, editImage: id });
    await focusOrOpenApp();
    await flashSaved();
    return { note, saved, captured };
  } catch (error) {
    console.warn('[owl-note] Full-page capture failed:', error);
    await flashCaptureError(error);
    return null;
  }
}

// Rebuild a readable page as editable Markdown and copy its rendered content images as
// OWL-Note attachments. This remains distinct from full-page screenshot capture: users
// can choose a faithful bitmap or a semantic note depending on what they need.
export async function handleCaptureSmartPage(info, tab, capture = captureSmartPage) {
  if (info.menuItemId !== CAPTURE_SMART_PAGE_ID) return null;
  return trackCapture((noteCreated) => saveSmartPageCapture(info, tab, capture, noteCreated));
}

async function saveSmartPageCapture(info, tab, capture, noteCreated) {
  try {
    await showCaptureProgress({ completed: 0, total: 1 });
    const converted = await capture(tab, { onProgress: showCaptureProgress });
    if (!converted?.markdown) throw new Error('The page did not contain readable content');
    await showCaptureSaving();

    const title = cleanCaptureTitle(converted.title || tab?.title);
    const { body } = buildQuickNote({
      title,
      url: info.pageUrl || tab?.url || '',
      selectionMarkdown: converted.markdown,
    });
    const note = createNote({ title, body, attachments: converted.attachments || [] });
    await noteCreated(note.id);
    const root = await ensureRoot();
    const saved = await saveNote(note, root, undefined);
    await signalQuickCapture(note, { openNote: true });
    await focusOrOpenApp();
    await flashSaved();
    return { note, saved, converted };
  } catch (error) {
    console.warn('[owl-note] Smart page capture failed:', error);
    await flashCaptureError(error);
    return null;
  }
}

export async function handleAppendSelection(info, tab, capture = captureRichSelection) {
  if (info?.menuItemId !== APPEND_SELECTION_ID) return null;
  return trackCapture((noteCreated) => appendSelectionCapture(info, tab, capture, noteCreated));
}

async function appendSelectionCapture(info, tab, capture, noteCreated) {
  try {
    const selection = (info.selectionText || '').trim();
    const url = info.pageUrl || (tab && tab.url) || '';
    const title = (tab && tab.title) || '';
    const rich = await capture(info, tab);
    if (!selection && !rich?.markdown?.trim()) {
      await clearCaptureBadge();
      return null;
    }
    await showCaptureSaving();
    const section = buildAppendedSection({
      title: rich?.title || title,
      url,
      selection,
      selectionMarkdown: rich?.markdown || '',
    });
    return await appendToTargetNote({ section, attachments: rich?.attachments || [] }, noteCreated);
  } catch (error) {
    console.warn('[owl-note] Appending selection failed:', error);
    await flashCaptureError(error);
    return null;
  }
}

export async function handleAppendFullPage(info, tab, capture = captureFullPage) {
  if (info?.menuItemId !== APPEND_FULL_PAGE_ID) return null;
  return trackCapture((noteCreated) => appendFullPageCapture(info, tab, capture, noteCreated));
}

async function appendFullPageCapture(info, tab, capture, noteCreated) {
  try {
    await showCaptureProgress({ completed: 0, total: 1 });
    const captured = await capture(tab, { onProgress: showCaptureProgress });
    if (!captured?.dataUri) throw new Error('The browser returned an empty capture');
    await showCaptureSaving();

    const title = cleanCaptureTitle(tab?.title);
    const id = contentHash(captured.dataUri);
    const attachment = {
      id,
      name: captureFilename(title),
      mime: captured.mime || 'image/jpeg',
      dataUri: captured.dataUri,
      width: captured.width,
      height: captured.height,
    };
    const section = buildAppendedSection({
      title,
      url: info.pageUrl || tab?.url || '',
      selectionMarkdown: `![${markdownAlt(title)}](owl-img:${id})`,
    });
    return await appendToTargetNote({ section, attachments: [attachment] }, noteCreated);
  } catch (error) {
    console.warn('[owl-note] Appending full-page capture failed:', error);
    await flashCaptureError(error);
    return null;
  }
}

export async function handleAppendSmartPage(info, tab, capture = captureSmartPage) {
  if (info?.menuItemId !== APPEND_SMART_PAGE_ID) return null;
  return trackCapture((noteCreated) => appendSmartPageCapture(info, tab, capture, noteCreated));
}

async function appendSmartPageCapture(info, tab, capture, noteCreated) {
  try {
    await showCaptureProgress({ completed: 0, total: 1 });
    const converted = await capture(tab, { onProgress: showCaptureProgress });
    if (!converted?.markdown) throw new Error('The page did not contain readable content');
    await showCaptureSaving();

    const section = buildAppendedSection({
      title: cleanCaptureTitle(converted.title || tab?.title),
      url: info.pageUrl || tab?.url || '',
      selectionMarkdown: converted.markdown,
    });
    return await appendToTargetNote({ section, attachments: converted.attachments || [] }, noteCreated);
  } catch (error) {
    console.warn('[owl-note] Appending smart page capture failed:', error);
    await flashCaptureError(error);
    return null;
  }
}

// ─────────────────────────────────────────────────────────── transcription
// Chrome-native, on-device, no fallback: either Web Speech confirms that the
// requested local language resource is ready or no tab audio is captured. The
// service worker owns the session; the page overlay is only a view of it.

let lastVideoTime = null; // most recent player position reported by the overlay
// The utterance still being spoken. Chrome finalizes text only at a pause, so what
// the overlay shows when Save is pressed has not arrived as a cue — and the end of a
// talk was missing from its note. Kept in memory only: interim text changes several
// times a second, and the session store is written per final cue.
let pendingInterim = null;

// Whatever was mid-sentence becomes the last cue before the recognizer goes away.
async function keepPendingInterim() {
  const pending = pendingInterim;
  pendingInterim = null;
  if (pending) await appendCues([{ text: pending.text, videoTime: lastVideoTime, at: pending.at }], undefined, Date.now(), { allowPaused: true });
}
let asrStarting = false; // a double-click must not start two readiness checks
let captureStarting = false; // two ready messages must not mint two streams

function sessionToken(session) {
  return `${session?.tabId}:${session?.startedAt}`;
}

// The only setup step that can remain: SpeechRecognition.install() needs a user
// gesture in an extension page, so it lives in this small popup. tabCapture is a
// required permission, so nothing here touches chrome.permissions.
async function openLanguageSetup(lang) {
  try {
    await chrome.windows.create({
      url: chrome.runtime.getURL(`enable.html?lang=${encodeURIComponent(lang || 'en-US')}`),
      type: 'popup',
      width: 460,
      height: 460,
    });
  } catch (error) {
    console.warn('[owl-note] Could not open the language setup window:', error);
  }
}

async function showOverlay(tabId) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['overlay.js'] });
    return true;
  } catch (error) {
    await patchSession({ status: { asr: 'error', error: `overlay: ${error?.message || error}` } });
    return false;
  }
}

function sendToOverlay(tabId, message) {
  try {
    const pending = chrome.tabs?.sendMessage?.(tabId, message);
    pending?.catch?.(() => {});
  } catch { /* tab gone */ }
}

function updateOverlay(tabId, patch) {
  sendToOverlay(tabId, { type: 'owl-overlay-update', ...patch });
}

// Full mode reads the whole session back, which is the one place the overlay
// needs more than the live tail. Deliberately pull-based: pushing the full
// transcript on every cue is the O(n)-per-cue write the block design exists to
// avoid, and an hour-long capture would spend its last minutes re-serializing
// everything once a second.
async function sendTranscriptHistory() {
  const session = await getSession();
  if (!session) return null;
  sendToOverlay(session.tabId, {
    type: 'owl-overlay-history',
    // Real markdown here, not the flattened pill text: full mode has the room to
    // show the `## mm:ss` headings and paragraph breaks the note will carry.
    text: cuesToMarkdown(session.cues),
    cueCount: session.cueCount || session.cues.length,
  });
  return true;
}

function transcribeArmStore() {
  return chrome.storage?.session || chrome.storage?.local;
}

async function getArmedTranscription() {
  try {
    const armed = (await transcribeArmStore()?.get?.(TRANSCRIBE_ARM_KEY))?.[TRANSCRIBE_ARM_KEY];
    if (!armed) return null;
    if (Date.now() - Number(armed.armedAt || 0) <= TRANSCRIBE_ARM_TTL_MS) return armed;
    await clearArmedTranscription(armed.tabId);
  } catch { /* unavailable storage means no armed action */ }
  return null;
}

async function armTranscription({ tabId, windowId, url, title, lang }) {
  const armed = {
    tabId,
    windowId,
    url: url || '',
    title: title || 'Transcript',
    lang: lang || 'en-US',
    armedAt: Date.now(),
  };
  await transcribeArmStore()?.set?.({ [TRANSCRIBE_ARM_KEY]: armed });
  return armed;
}

async function clearArmedTranscription(tabId) {
  try { await transcribeArmStore()?.remove?.(TRANSCRIBE_ARM_KEY); } catch { /* best-effort */ }
}

async function preferredSpeechLanguage() {
  try {
    const saved = (await chrome.storage.local.get(SPEECH_LANG_KEY))[SPEECH_LANG_KEY];
    if (typeof saved === 'string' && saved) return pickSpeechLanguage(saved);
  } catch { /* storage unavailable — fall through to the UI language */ }
  return pickSpeechLanguage(chrome.i18n?.getUILanguage?.() || 'en-US');
}

export async function handleTranscribe(info, tab) {
  if (info.menuItemId !== TRANSCRIBE_ID && info.menuItemId !== TRANSCRIBE_PAGE_ID) return null;
  const tabId = tab?.id;
  if (!Number.isInteger(tabId)) return null;
  // A language the reader already got working beats guessing from the browser UI
  // language: Chrome does not have a model for every locale, and for some it reports
  // a successful install and then never delivers one. The setup page records what
  // actually worked; until then the UI language is still the best first guess.
  const lang = await preferredSpeechLanguage();
  const title = cleanCaptureTitle(tab?.title);

  // A context-menu click is an explicit activeTab invocation, and Chrome folds
  // per-tab capture access into that same grant because tabCapture is a required
  // permission. So the FIRST right-click can start transcribing — no page reload,
  // no repeated gesture, no pinned toolbar icon. Moving tabCapture back to
  // optional_permissions would cost both again: the grant is computed at the
  // instant of the gesture, and a permission granted afterwards cannot be
  // backfilled into a grant that already exists.
  //
  // Inject first: a restricted page must fail here, before a session exists, so
  // nothing is ever captured without a visible overlay.
  if (!(await showOverlay(tabId))) return null;

  const target = {
    tabId,
    windowId: tab?.windowId,
    url: info.pageUrl || tab?.url || '',
    title: title === 'Full-page capture' ? 'Transcript' : title,
    lang,
  };
  if (isYouTubeWatchUrl(target.url)) return transcribeFromSubtitles(target);
  return startTranscription(target);
}

// A video with subtitles is transcribed from them: the whole video at once, in the
// creator's own words, with nothing listened to. Without subtitles, the reader is
// asked before the tab's audio is captured — the overlay offers live transcription,
// parked as an armed start so the activeTab grant from this click carries it.
async function transcribeFromSubtitles(target) {
  const armed = await armTranscription(target);
  updateOverlay(target.tabId, { state: 'reading subtitles', text: 'Reading this video’s subtitles…', canSave: false, armed: true });
  const found = await readVideoSubtitles(target.tabId, target.url);
  const live = await getArmedTranscription();
  if (!live || live.tabId !== armed.tabId || live.armedAt !== armed.armedAt) return null;
  if (found?.cues.length) {
    await clearArmedTranscription(target.tabId);
    const startedAt = Date.now();
    const { title, body } = buildTranscriptNote({
      title: target.title,
      url: target.url,
      cues: found.cues,
      startedAt,
      endedAt: startedAt + found.cues[found.cues.length - 1].endAt,
      subtitles: found.label,
    });
    try { await chrome.tabs?.sendMessage?.(target.tabId, { type: 'owl-overlay-close' }); } catch { /* tab gone */ }
    return saveTranscriptNote({ title: title || 'Transcript', body });
  }
  updateOverlay(target.tabId, {
    state: 'no subtitles',
    text: found
      ? 'This video’s subtitles could not be read. Transcribe its speech live instead?'
      : 'This video has no subtitles. Transcribe its speech live instead?',
    canSave: false,
    armed: true,
    offerLive: true,
  });
  return true;
}

// Both steps run in the page's own world: YouTube's player API and its subtitle
// requests exist only there, and activeTab from this click is what grants it.
async function readVideoSubtitles(tabId, pageUrl) {
  try {
    const [{ result: info } = {}] = await chrome.scripting.executeScript({
      target: { tabId }, world: 'MAIN', func: youtubeSubtitleInfo,
    });
    const picked = pickSubtitleTrack(info?.tracks, info?.defaultIndex);
    if (!picked) return null;
    const [{ result: text } = {}] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: fetchPageText,
      args: [subtitleFetchUrl(picked.track.baseUrl, info.playerUrl, picked.translateTo, pageUrl || 'https://www.youtube.com')],
    });
    const { name, kind } = picked.track;
    const label = kind === 'asr' ? `YouTube auto-generated subtitles (${name})` : `YouTube subtitles: ${name}`;
    return {
      cues: subtitleCues(text),
      label: picked.translateTo ? `${label}, in Traditional characters` : label,
    };
  } catch (error) {
    console.warn('[owl-note] Reading the video subtitles failed:', error);
    return { cues: [], label: '' };
  }
}

// The overlay's "Transcribe live" after no subtitles were found.
export async function handleStartLive() {
  const armed = await getArmedTranscription();
  return armed ? startTranscription(armed) : null;
}

async function startTranscription(armed) {
  if (!armed || !Number.isInteger(armed.tabId)) return false;
  await clearArmedTranscription(armed.tabId);
  lastVideoTime = null;
  pendingInterim = null;
  await startSession(armed);
  if (!(await showOverlay(armed.tabId))) {
    await clearSession();
    return true;
  }
  updateOverlay(armed.tabId, { canSave: true, armed: false });
  await handleStartAsr();
  return true;
}

// The language download is finished. Installing it happened in an extension
// window, which never navigated the source tab, so that tab's activeTab grant —
// capture access included — is still live: return to the video and just start.
// In the language the setup page installed, which need not be the one the session
// was armed with: starting in the armed one sent a reader who picked another
// language straight back to the setup page.
export async function handleTranscribeSetupComplete(lang) {
  const armed = await getArmedTranscription();
  if (!armed) return handleLanguageAdded(lang);
  try { await chrome.tabs?.update?.(armed.tabId, { active: true }); } catch { /* tab may have closed */ }
  if (Number.isInteger(armed.windowId)) {
    try { await chrome.windows?.update?.(armed.windowId, { focused: true }); } catch { /* best-effort */ }
  }
  return startTranscription(lang ? { ...armed, lang: pickSpeechLanguage(lang) } : armed);
}

// "Add a language…" from a running overlay: the setup page finished while the
// capture kept going, so move the running session onto the new language.
async function handleLanguageAdded(lang) {
  const session = await getSessionMeta();
  if (!lang || !session || session.state !== 'recording') return null;
  return handleSwitchLanguage(lang);
}

// Switching mid-video restarts only the recognizer. The session and everything
// already transcribed carry over, and so does the tab's activeTab grant, which is
// what lets handleNativeSpeechReady capture the same tab again without a click.
export async function handleSwitchLanguage(lang) {
  const session = await getSessionMeta();
  if (!lang || !session || session.state !== 'recording') return null;
  const next = pickSpeechLanguage(lang);
  if (next === session.lang) return true;
  try { await chrome.storage.local.set({ [SPEECH_LANG_KEY]: next }); } catch { /* preference only */ }
  await patchSession({ switchedFrom: session.lang });
  return handleStartAsr(next);
}

async function handleAddLanguage() {
  const session = await getSessionMeta();
  if (!session) return null;
  await openLanguageSetup(session.lang);
  return true;
}

// What the overlay's language button needs: the current language, and the ones this
// machine can transcribe right now. Only installed ones are offered, so picking one
// never lands mid-video on a download; the rest go through "Add a language…".
function overlayLanguages(session) {
  const ready = new Set([...(session.languages || []), session.lang]);
  return {
    lang: session.lang,
    langName: speechLanguageName(session.lang),
    languages: ON_DEVICE_LANGUAGES
      .filter((entry) => ready.has(entry.tag))
      .map(({ tag, label }) => ({ tag, label, name: speechLanguageName(tag) })),
  };
}

async function showSpeechLanguages(languages) {
  const session = await patchSession({ languages: Array.isArray(languages) ? languages : [] });
  if (session) updateOverlay(session.tabId, overlayLanguages(session));
  return session;
}

// Status lines stand in for captions only until there are captions: a language
// switch mid-video must not blank what the reader is following.
function statusText(session, text) {
  return session?.cueCount ? {} : { text };
}

export async function handleCancelArmedTranscription() {
  const armed = await getArmedTranscription();
  if (!armed) return null;
  await clearArmedTranscription(armed.tabId);
  try { await chrome.tabs?.sendMessage?.(armed.tabId, { type: 'owl-overlay-close' }); } catch { /* tab gone */ }
  return true;
}

// While the language downloads, the armed marker holds the session that will
// resume once setup finishes. Navigating that tab revokes activeTab and destroys
// the injected overlay, so the marker becomes unresumable the moment a reload
// starts: drop it and the dead overlay rather than auto-starting into a capture
// error. The reloaded page is a clean slate — one right-click starts it again.
export async function handleTranscribeTabUpdated(tabId, changeInfo = {}) {
  if (changeInfo.status !== 'loading') return null;
  const armed = await getArmedTranscription();
  if (!armed || armed.tabId !== tabId) return null;
  await clearArmedTranscription(tabId);
  try { await chrome.tabs?.sendMessage?.(tabId, { type: 'owl-overlay-close' }); } catch { /* old document already gone */ }
  return true;
}

// Retrying audio must first release the stream the previous attempt is holding.
// Chrome refuses a second capture of the same tab with "Cannot capture a tab with
// an active stream", and closing the offscreen document is what actually frees it.
async function releaseCapture() {
  try { await chrome.runtime.sendMessage({ target: 'offscreen', type: 'owl-offscreen-stop' }); } catch { /* no doc */ }
  try {
    if (await chrome.offscreen?.hasDocument?.()) await chrome.offscreen.closeDocument();
  } catch { /* nothing open */ }
}

async function ensureOffscreen() {
  if (await chrome.offscreen?.hasDocument?.()) return;
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['USER_MEDIA'],
    justification: 'Transcribe captured tab audio on-device.',
  });
}

export async function handleStartAsr(lang) {
  const session = await getSessionMeta();
  if (!session || asrStarting) return null;
  asrStarting = true;
  const useLang = lang || session.lang;
  try {
    await keepPendingInterim(); // a language switch restarts the recognizer mid-sentence
    await patchSession({ lang: useLang, status: { asr: 'starting', error: null } });
    updateOverlay(session.tabId, {
      state: 'checking native speech',
      ...statusText(session, 'Checking Chrome’s local speech model…'),
    });
    await releaseCapture();
    await ensureOffscreen();
    await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'owl-offscreen-prepare',
      lang: useLang,
      sessionToken: sessionToken(session),
    });
  } catch (error) {
    const message = String(error?.message || error);
    await patchSession({ status: { asr: 'error', error: message } });
    updateOverlay(session.tabId, { state: 'error', text: message });
    await releaseCapture(); // never leave a half-open capture pinning the tab
  } finally {
    asrStarting = false;
  }
  return true;
}

export async function handleNativeSpeechReady(lang, readyToken) {
  const session = await getSessionMeta();
  if (!session || session.state !== 'recording' || captureStarting) return null;
  if (lang && lang !== session.lang) return null; // stale result from an earlier check
  if (readyToken !== sessionToken(session)) return null;
  if (['starting-capture', 'listening'].includes(session.status?.asr)) return null;
  captureStarting = true;
  try {
    await patchSession({ status: { asr: 'starting-capture', error: null } });
    updateOverlay(session.tabId, { state: 'starting', ...statusText(session, 'Listening for speech…') });
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: session.tabId });
    await chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'owl-offscreen-start',
      streamId,
      lang: session.lang,
      sessionToken: readyToken,
    });
  } catch (error) {
    const message = String(error?.message || error);
    await releaseCapture();
    if (/not been invoked|activeTab permission/i.test(message)) {
      // Park the target so the overlay's Cancel button still has something to
      // clear; the next right-click supersedes it either way.
      await armTranscription(session);
      await clearSession();
      updateOverlay(session.tabId, {
        state: 'needs another right-click',
        text: TRANSCRIBE_REINVOKE_TEXT,
        canSave: false,
        armed: true,
      });
    } else {
      await patchSession({ status: { asr: 'error', error: message } });
      updateOverlay(session.tabId, { state: 'error', text: message });
    }
  } finally {
    captureStarting = false;
  }
  return true;
}

export async function handleNativeSpeechInstallRequired(lang, readyToken) {
  const session = await getSessionMeta();
  if (!session || session.state !== 'recording') return null;
  if (lang && lang !== session.lang) return null;
  if (readyToken !== sessionToken(session)) return null;
  // Mid-video, the session already holds what was said, and parking it as an armed
  // start would throw that away. Open setup beside it and keep going in the language
  // it was switched from; finishing setup switches over (handleLanguageAdded).
  if (session.cueCount > 0) {
    await openLanguageSetup(session.lang);
    const fallback = session.switchedFrom && session.switchedFrom !== session.lang ? session.switchedFrom : null;
    if (fallback) return handleStartAsr(fallback);
    await releaseCapture();
    updateOverlay(session.tabId, { state: 'setup required' });
    return true;
  }
  // Preserve the source page untouched while the user installs the language
  // resource: leaving it un-navigated is what keeps its activeTab grant alive,
  // so handleTranscribeSetupComplete can resume without another gesture.
  await releaseCapture();
  await armTranscription(session);
  await clearSession();
  updateOverlay(session.tabId, {
    state: 'one-time setup',
    text: TRANSCRIBE_SETUP_TEXT,
    canSave: false,
    armed: true,
  });
  await openLanguageSetup(session.lang);
  return true;
}

async function teardownEngines(tabId) {
  await releaseCapture();
  try { await chrome.tabs?.sendMessage?.(tabId, { type: 'owl-overlay-close' }); } catch { /* tab gone */ }
}

export async function handleStopCapture() {
  const session = await getSessionMeta();
  if (!session) return null;
  await keepPendingInterim();
  await stopSession();
  await teardownEngines(session.tabId);
  return true;
}

// A paused session resumes by re-injecting the overlay: the old one died with the
// page it was drawn on.
export async function handleResumeCapture() {
  const session = await getSessionMeta();
  if (!session || session.state !== 'paused') return null;
  if (await showOverlay(session.tabId)) {
    const resumed = await patchSession({ state: 'recording', lastCueAt: Date.now() });
    updateOverlay(session.tabId, { canSave: true, armed: false, ...overlayLanguages(resumed) });
  }
  return true;
}

async function ensureTranscriptsNotebook() {
  const root = await ensureRoot();
  try {
    const existing = (await listNotebooks(root)).find((n) => n.title === TRANSCRIPTS_NOTEBOOK);
    return existing ? existing.id : await createNotebook(root, TRANSCRIPTS_NOTEBOOK);
  } catch {
    return root; // never lose a transcript over a notebook that refused to create
  }
}

let savingTranscript = null;
export function handleSaveTranscript() {
  if (savingTranscript) return savingTranscript;
  savingTranscript = (async () => {
    if (!(await getSessionMeta())) return null;
    await keepPendingInterim();
    const session = await getSession();
    await stopSession();
    await teardownEngines(session.tabId);
    if (!session.cues?.length) {
      await clearSession();
      return null;
    }
    const { title, body } = buildTranscriptNote({
      title: session.title || 'Transcript',
      url: session.url,
      cues: session.cues,
      startedAt: session.startedAt,
      endedAt: session.endedAt || Date.now(),
    });
    // Cleared only once the note is saved: a failed save keeps the session to retry.
    return saveTranscriptNote({ title: title || 'Transcript', body, onSaved: clearSession });
  })();
  return savingTranscript.finally(() => { savingTranscript = null; });
}

// Shared by live sessions and video subtitles. A subtitle save passes no onSaved:
// a live session running in another tab is not its to clear.
async function saveTranscriptNote({ title, body, onSaved = null }) {
  try {
    const note = createNote({ title, body });
    // An hour-long transcript passes the bookmark cap and uploads to Drive as a note body.
    const saved = await withKeepAlive(async () => saveNote(note, await ensureTranscriptsNotebook(), undefined));
    await onSaved?.();
    await signalQuickCapture(note, { openNote: true });
    await focusOrOpenApp();
    await flashSaved();
    return { note, saved };
  } catch (error) {
    console.warn('[owl-note] Saving the transcript failed:', error);
    await flashCaptureError(error);
    return null;
  }
}

export async function handleDiscardTranscript() {
  pendingInterim = null;
  const session = await getSessionMeta();
  const armed = await getArmedTranscription();
  const tabId = session?.tabId ?? armed?.tabId;
  if (Number.isInteger(tabId)) await teardownEngines(tabId);
  if (armed) await clearArmedTranscription(armed.tabId);
  await clearSession();
  return true;
}

// Closing the captured tab ends the session and keeps what was said — losing an
// hour of lecture to a stray Ctrl+W would be unforgivable.
export async function handleTabClosed(tabId) {
  const armed = await getArmedTranscription();
  if (armed?.tabId === tabId) {
    await clearArmedTranscription(tabId);
    return true;
  }
  const session = await getSessionMeta();
  if (!session || session.tabId !== tabId || session.state === 'stopped') return null;
  return handleSaveTranscript();
}

// A recording nobody stopped — laptop closed, tab forgotten. Finish it rather
// than leave a session that looks live forever.
export async function finalizeIfSilent() {
  const session = await getSessionMeta();
  if (session && isSilent(session)) await handleStopCapture();
}

// Web Speech receives an audio track, not a video player, so its cues carry no
// position. Stamp them with the player time the overlay last reported.
async function appendAsrCues(cues) {
  pendingInterim = null; // a final supersedes it — cleared before any await, to keep message order
  const stamped = (cues || []).map((cue) => (
    cue.videoTime == null && lastVideoTime != null ? { ...cue, videoTime: lastVideoTime } : cue
  ));
  const count = await appendCues(stamped);
  if (!count) return 0;
  const session = await getSessionTail();
  if (session) {
    // Paragraph breaks flatten to a space, except after Chinese or Japanese
    // sentence punctuation, which takes none.
    const text = cuesToMarkdown(session.cues).replace(/([。！？])\n+/g, '$1').replace(/\n+/g, ' ');
    updateOverlay(session.tabId, { text, state: 'listening' });
  }
  return count;
}

async function showInterimCaption(text) {
  pendingInterim = String(text || '').trim() ? { text: String(text).trim(), at: Date.now() } : null;
  const session = await getSessionMeta();
  if (!session || session.state !== 'recording') return null;
  updateOverlay(session.tabId, { text: String(text || ''), state: 'listening' });
  return true;
}

async function applyCaptureStatus(status = {}) {
  const session = await patchSession({ status });
  if (session) {
    const state = status.asr === 'error' ? 'error'
      : status.asr === 'checking' ? 'checking native speech'
        : status.asr === 'downloading' ? 'downloading speech resource'
          : status.asr === 'needs-install' ? 'setup required'
            : status.asr === 'restarting' ? 'reconnecting'
              : status.asr === 'listening' ? 'listening' : undefined;
    updateOverlay(session.tabId, {
      state,
      ...(status.interim ? { text: status.interim } : {}),
      ...(status.asr === 'error' ? { text: status.error } : {}),
    });
  }
  return session;
}

async function guardSessionTab(sender, action) {
  if (sender?.tab?.id != null) {
    const session = await getSessionMeta();
    if (session?.tabId != null && sender.tab.id !== session.tabId) return null;
  }
  return action();
}

export function handleCaptureMessage(message, sender = null) {
  switch (message?.type) {
    case 'owl-cue': return appendAsrCues(message.cues);
    case 'owl-interim': return showInterimCaption(message.text);
    case 'owl-capture-status': return applyCaptureStatus(message.status);
    case 'owl-capture-paused': return guardSessionTab(sender, () => patchSession({ state: 'paused' }));
    case 'owl-video-time': return guardSessionTab(sender, () => { lastVideoTime = message.videoTime; return true; });
    case 'owl-overlay-ready': return guardSessionTab(sender, () => { lastVideoTime = message.videoTime; return true; });
    case 'owl-native-speech-ready':
      return handleNativeSpeechReady(message.lang, message.sessionToken);
    case 'owl-native-speech-install-required':
      return handleNativeSpeechInstallRequired(message.lang, message.sessionToken);
    case 'owl-native-speech-languages': return showSpeechLanguages(message.languages);
    case 'owl-transcribe-setup-complete': return handleTranscribeSetupComplete(message.lang);
    case 'owl-panel-language': return handleSwitchLanguage(message.lang);
    case 'owl-panel-add-language': return handleAddLanguage();
    case 'owl-panel-start-live': return handleStartLive();
    case 'owl-transcribe-setup-cancelled':
    case 'owl-panel-cancel-arm': return handleCancelArmedTranscription();
    case 'owl-panel-stop': return handleStopCapture();
    case 'owl-panel-save': return handleSaveTranscript();
    case 'owl-panel-discard': return handleDiscardTranscript();
    case 'owl-panel-resume': return handleResumeCapture();
    case 'owl-panel-history': return sendTranscriptHistory();
    default: return undefined;
  }
}

export function handleContextMenuClick(info, tab) {
  if (info?.menuItemId === TRANSCRIBE_ID || info?.menuItemId === TRANSCRIBE_PAGE_ID) return handleTranscribe(info, tab);
  if (info?.menuItemId === SAVE_SELECTION_ID) return handleSaveSelection(info, tab);
  if (info?.menuItemId === APPEND_SELECTION_ID) return handleAppendSelection(info, tab);
  if (info?.menuItemId === CAPTURE_FULL_PAGE_ID) return handleCaptureFullPage(info, tab);
  if (info?.menuItemId === APPEND_FULL_PAGE_ID) return handleAppendFullPage(info, tab);
  if (info?.menuItemId === CAPTURE_SMART_PAGE_ID) return handleCaptureSmartPage(info, tab);
  if (info?.menuItemId === APPEND_SMART_PAGE_ID) return handleAppendSmartPage(info, tab);
  return undefined;
}

// Bring the OWL-Note app tab to the front, or open one if none exists. Permission-free:
// runtime.getContexts enumerates the extension's OWN tabs (no `tabs` permission), and
// tabs.update/windows.update activate+focus without it either. Any gap — old Chrome with
// no getContexts, a query error, a since-closed tab — falls through to opening a new tab.
export async function focusOrOpenApp() {
  if (await focusExistingApp()) return;
  // Fallback also guarded: nothing may escape (the note + signal may already be saved,
  // and this can run as a fire-and-forget callback).
  try { await chrome.tabs.create({ url: 'app.html' }); } catch { /* best-effort */ }
}

// Focus an existing app tab, optionally excluding the newly opened launcher tab.
// The exclusion powers Chrome's "Create shortcut" flow: app.html starts in a fresh
// window, identifies itself through sender.tab.id, and asks us to reuse an older tab.
function appTabStore() {
  // session survives MV3 service-worker sleeps but clears with the browser, so a tab
  // id can never go stale across a browser restart. Older browsers fall back to local;
  // a failed tabs.update below validates and clears that stale entry before use.
  return chrome.storage?.session || chrome.storage?.local;
}

async function rememberAppTab(tabId, windowId) {
  if (typeof tabId !== 'number' || tabId < 0) return;
  try { await appTabStore()?.set?.({ [APP_TAB_KEY]: { tabId, windowId } }); } catch { /* best-effort */ }
}

async function forgetAppTab() {
  try { await appTabStore()?.remove?.(APP_TAB_KEY); } catch { /* best-effort */ }
}

export async function focusExistingApp(excludeTabId = null, excludeDocumentId = null) {
  // Prefer runtime.getContexts (permission-free) whenever available so a tab that
  // navigated away from app.html to an external website is never focused via stale APP_TAB_KEY.
  const base = chrome.runtime?.getURL?.('app.html');
  if (base && typeof chrome.runtime?.getContexts === 'function') {
    let enumerated = false;
    try {
      const ctxs = await chrome.runtime.getContexts({ contextTypes: ['TAB'] });
      enumerated = true;
      const ctx = (ctxs || []).find((c) => typeof c.tabId === 'number' && c.tabId >= 0 && c.tabId !== excludeTabId
        && (!excludeDocumentId || c.documentId !== excludeDocumentId)
        && typeof c.documentUrl === 'string'
        && (c.documentUrl === base || c.documentUrl.startsWith(`${base}#`)));
      if (ctx) {
        await chrome.tabs.update(ctx.tabId, { active: true });
        if (typeof ctx.windowId === 'number' && ctx.windowId >= 0) {
          try { await chrome.windows?.update?.(ctx.windowId, { focused: true }); } catch { /* window focus is best-effort */ }
        }
        await rememberAppTab(ctx.tabId, ctx.windowId);
        return true;
      }
    } catch { /* getContexts/update unavailable or failed — fall back below */ }
    if (enumerated) {
      await forgetAppTab();
      return false;
    }
  }

  // Fallback for browsers older than runtime.getContexts (Chrome 116) or if getContexts threw.
  try {
    const remembered = (await appTabStore()?.get?.(APP_TAB_KEY))?.[APP_TAB_KEY];
    if (typeof remembered?.tabId === 'number' && remembered.tabId >= 0 && remembered.tabId !== excludeTabId) {
      await chrome.tabs.update(remembered.tabId, { active: true });
      if (typeof remembered.windowId === 'number' && remembered.windowId >= 0) {
        try { await chrome.windows?.update?.(remembered.windowId, { focused: true }); } catch { /* best-effort */ }
      }
      return true;
    }
  } catch {
    await forgetAppTab(); // tab closed or a legacy stored id is no longer valid
  }
  return false;
}

// A plain app.html opened through Chrome's desktop shortcut reports itself here. Reply
// before removing the duplicate so its boot can stop cleanly; hash-linked note bookmarks
// deliberately do not send this message.
export function handleRuntimeMessage(message, sender, sendResponse) {
  // Messages we ADDRESSED to the offscreen document are broadcast back to us too.
  if (message?.target === 'offscreen') return undefined;
  if (message && message.type !== APP_OPENED_MESSAGE) {
    const handled = handleCaptureMessage(message, sender);
    if (handled !== undefined) {
      // The setup page waits for this acknowledgement before closing itself.
      // Keeping the message port open also keeps the MV3 worker alive while it
      // focuses the armed source tab and updates its overlay.
      if (['owl-transcribe-setup-complete', 'owl-transcribe-setup-cancelled'].includes(message.type)) {
        Promise.resolve(handled)
          .then((result) => sendResponse?.({ ok: Boolean(result) }))
          .catch(() => sendResponse?.({ ok: false }));
        return true;
      }
      return undefined; // other capture messages are fire-and-forget
    }
  }
  if (!message || message.type !== APP_OPENED_MESSAGE) return undefined;
  // getCurrent() data supplied by app.html is a fallback for shortcut/app-window
  // contexts where Chrome omits sender.tab.
  const senderTabId = sender?.tab?.id ?? message.tabId;
  const senderWindowId = sender?.tab?.windowId ?? message.windowId;
  const checkExisting = message.dedupe === false
    ? Promise.resolve(false)
    : focusExistingApp(senderTabId, sender?.documentId);
  checkExisting.then(async (reused) => {
    if (!reused) await rememberAppTab(senderTabId, senderWindowId);
    sendResponse?.({ reused });
    if (reused && typeof senderTabId === 'number') {
      setTimeout(() => chrome.tabs?.remove?.(senderTabId)?.catch?.(() => {}), 0);
    }
  }).catch(() => sendResponse?.({ reused: false }));
  return true;
}

// Brief ✓ on the toolbar icon as save confirmation (best-effort; no extra permission).
async function flashSaved(title = 'Open OWL-Note') {
  const turn = ++badgeTurn;
  try {
    await chrome.action?.setBadgeText?.({ text: '✓' });
    await chrome.action?.setBadgeBackgroundColor?.({ color: '#2e7d32' });
    await chrome.action?.setTitle?.({ title });
    setTimeout(() => { if (turn === badgeTurn) chrome.action?.setBadgeText?.({ text: '' }); }, 2000);
  } catch { /* badge is cosmetic */ }
}

export async function handleBookmarkChanged(id, changeInfo) {
  const url = changeInfo && changeInfo.url;
  if (!isNoteUrl(url)) return;
  try {
    // A worker waking up can handle an event after the note has moved on: written again,
    // or taken out of its bookmark onto this device. Mirror only what the bookmark holds now.
    const [live] = await chrome.bookmarks.get(id).catch(() => []);
    if (!live || live.url !== url) return;
    const note = await decode(payloadFromUrl(url));
    // An over-cap note's bookmark holds only a stub; its body is in Drive. Copying the stub
    // over the local copy would throw away the one full copy this device has.
    if (note._driveBody && note.body === undefined) return;
    // The app is mid-save on this note and has it marked device-local: it may be taking
    // the note out of this very bookmark right now. Its own final write says where the
    // note lives; writing this copy over it could leave the note in no list at all.
    const entry = await getBackup(note.id);
    if (entry?.localOnly && (entry.current?.version ?? 0) >= (note.version ?? 0)) return;
    // A note with a bookmark is not device-local. Saying so, rather than keeping the old
    // flag, matters when the app has just moved a note back into its bookmark: this runs
    // while that save finishes and would otherwise write the stale flag back over it.
    await saveBackup(note, { localOnly: false });
  } catch {
    /* malformed payload — ignore, the live bookmark is unchanged */
  }
}

const wiredChromes = new WeakSet();
export function wireEvents() {
  /* eslint-disable no-undef */
  const c = typeof chrome !== 'undefined' ? chrome : undefined;
  if (c && wiredChromes.has(c)) return;
  if (c) wiredChromes.add(c);
  c?.runtime?.onInstalled?.addListener(handleInstalled);
  c?.runtime?.onMessage?.addListener(handleRuntimeMessage);
  c?.action?.onClicked?.addListener(handleActionClick);
  c?.contextMenus?.onClicked?.addListener(handleContextMenuClick);
  c?.bookmarks?.onChanged?.addListener(handleBookmarkChanged);
  c?.bookmarks?.onCreated?.addListener((id, node) => handleBookmarkChanged(id, { url: node.url }));
  c?.tabs?.onUpdated?.addListener(handleTranscribeTabUpdated);
  c?.tabs?.onRemoved?.addListener((tabId) => handleTabClosed(tabId));
  c?.storage?.onChanged?.addListener((changes, area) => {
    if (area === 'local' && CAPTURE_TARGET_KEY in (changes || {})) {
      syncCaptureTargetMenus(changes[CAPTURE_TARGET_KEY]?.newValue || null).catch(() => {});
    }
  });
  // The worker wakes on every message, so this is checked often enough to catch a
  // session whose tab was left playing silence.
  finalizeIfSilent().catch(() => {});
  clearInterruptedCaptures().catch(() => {});
  syncCaptureTargetMenus().catch(() => {});
}

// Register on load (no-op in environments where chrome is not yet defined).
wireEvents();
