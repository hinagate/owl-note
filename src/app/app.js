import * as bm from '../lib/bookmarks.js';
import * as mirror from '../lib/mirror.js';
import { encode, decode, selfTest } from '../lib/codec.js';
import { bookmarkedNoteIds, liveFolderOr } from '../lib/stranded.js';
import { isMissingKeyError, reconcileKeyring, watchKeyChanges, importKeyring, exportKeyring } from '../lib/note-key.js';
import { createNote, withUpdatedContent, contentHash, extractTitle, withPinned, orderNotes } from '../lib/note.js';
import { FEEDBACK_URL, renderSidebar } from './sidebar.js';
import { renderNoteList } from './note-list.js';
import { renderEditor } from './editor.js';
import { initPanes } from './panes.js';
import { renderToolbar } from './toolbar.js';
import { searchNotes } from '../lib/search.js';
import { zipFiles } from '../lib/zip.js';
import { buildMarkdownExport } from '../lib/markdown-export.js';
import { unzip } from '../lib/unzip.js';
import { parseMarkdownNote } from '../lib/markdown-import.js';
import { parseEnexNotes } from '../lib/enex-import.js';
import { downscaleImagesInBody } from '../lib/image-downscale.js';
import { extractImages, inlineImagesAsync } from '../lib/note-images.js';
import { resolveReferencedAttachments } from '../lib/attachment-resolver.js';
import { docxToMarkdown } from '../lib/docx-import.js';
import { saveNote, urlByteLength, MAX_URL_BYTES, WARN_URL_BYTES } from '../lib/save-note.js';
import { ensureTrash, trashNotes, restoreNotes, deleteForever } from '../lib/trash.js';
import { rangeHandles } from '../lib/list-selection.js';
import { isSelfOrDescendant } from '../lib/notebook-tree.js';
import { offloadShape, getBytes } from '../lib/attachment-store.js';
import * as noteDrive from '../lib/note-drive.js';
import { isEnabled, enable, disable, reauthorize } from '../lib/drive-sync.js';
import { isConfigured as driveConfigured } from '../lib/drive/auth.js';
import { syncKeysWithDrive } from '../lib/drive-keys.js';
import { createAskIndex } from '../lib/ask-index.js';
import { createFusion } from '../lib/fusion.js';
import { createVectorIndex } from '../lib/vector-index.js';
import { createEmbedClient } from '../lib/embed-client.js';
import { chunkNote } from '../lib/chunker.js';
import { createAskController } from '../lib/ask-controller.js';
import { createRegistry } from '../lib/providers/registry.js';
import { suggestTitle } from '../lib/providers/title.js';
import { tidyMarkdown } from '../lib/tidy-markdown.js';
import { renderAskPanel } from './ask-panel.js';
import { builtinAskActions } from './ask-actions.js';
import { buildOwlNotePackage, parseOwlNotePackage, owlNoteFilename } from '../lib/owl-note-package.js';
import { buildNotePdf, notePdfFilename, verifiedPdfBytes, verifiedPdfFile } from '../lib/note-pdf.js';
import * as driveClient from '../lib/drive/client.js';
import { retryPendingDriveCleanup } from '../lib/drive-gc.js';
import { ensureTable } from '../lib/phonetics.js';
import { readEnglish } from '../lib/english-forms.js';
import { makeSegmenter, detectHanScript, hasHan, hasLatin } from '../lib/segment.js';
import { normalizeZoom, DEFAULT_ZOOM } from './preview-zoom.js';
import {
  FLUSH_OPEN_NOTE_MESSAGE, readCaptureTarget, shortTargetTitle, writeCaptureTarget,
} from '../lib/capture-target.js';
import SparkMD5 from 'spark-md5';
import { showShareLinkDialog } from './share-link-dialog.js';
import { showSettings } from './settings-panel.js';
import { watchTheme } from '../lib/theme.js';
import { showPdfShareDialog } from './pdf-share-dialog.js';
import { updatePdfProgress, hidePdfProgress } from './pdf-progress.js';
// [Task E18] The first-run Welcome note content + its fixed id. Single source: this
// module both creates the note (below) and gates the E17 sample offer's "only-welcome"
// case on WELCOME_NOTE_ID, so no id string is duplicated across the two features.
import { WELCOME_NOTE_ID, WELCOME_NOTE_TITLE, WELCOME_NOTE_BODY } from './welcome-note.js';

export { saveNote, MAX_URL_BYTES, WARN_URL_BYTES }; // moved to ../lib/save-note.js

// The bytes a note WOULD occupy in its bookmark, after Drive offload. With sync on,
// attachments become small references, so the meter reflects what actually syncs.
// Uses the PURE offloadShape (no upload) — this runs on every keystroke.
export async function measuredBytes(note, driveEnabled = null) {
  // Callers that already know the flag pass it in, so the live meter reads storage
  // once per keystroke instead of twice.
  const enabled = driveEnabled === null
    ? (await chrome.storage.local.get('drive:enabled'))['drive:enabled']
    : driveEnabled;
  const toSave = enabled ? offloadShape(note) : note;
  return urlByteLength(await encode(toSave));
}

// Above this raw inline size (without Drive offload), the note is over a hundred times
// the 8 KB bookmark cap; skip double-deflate + AES-GCM encoding in the live size meter
// so opening or switching away from a large full-page capture stays instant.
const SKIP_ENCODE_BYTES = 1024 * 1024;

// Measure what this note will actually cost in its bookmark URL — the same
// compressed bytes the save path caps — so the editor can show it live.
async function measureNoteSize({ title, body, attachments = [] }) {
  // Exactly the condition behind the note list's Drive chip, so the badge and the chip
  // can never disagree: this note keeps its body and/or its attachments in Drive, and a
  // byte count of the bookmark payload would not describe it. Skip encoding altogether —
  // the badge shows "Syncs with Drive" and ignores bytes.
  const usesDrive = !!(ui.current && ui.current._driveBody)
    || (attachments || []).some((a) => a.driveFileId);
  if (usesDrive) {
    return { bytes: 0, warn: WARN_URL_BYTES, max: MAX_URL_BYTES, usesDrive: true };
  }
  const driveEnabled = !!(await chrome.storage.local.get('drive:enabled'))['drive:enabled'];
  if (!driveEnabled) {
    const rawBytes = String(title || '').length
      + String(body || '').length
      + (attachments || []).reduce((sum, a) => sum + String(a?.dataUri || '').length, 0);
    if (rawBytes >= SKIP_ENCODE_BYTES) {
      return { bytes: rawBytes, approx: true, warn: WARN_URL_BYTES, max: MAX_URL_BYTES, usesDrive: false };
    }
  }
  const note = ui.current && ui.activeBookmarkId
    ? withUpdatedContent(ui.current, { title, body, attachments })
    : createNote({ title, body, attachments });
  return {
    bytes: await measuredBytes(note, driveEnabled),
    warn: WARN_URL_BYTES,
    max: MAX_URL_BYTES,
    usesDrive: false,
  };
}

// The open note was moved to another notebook: its next save must file it there, not
// back where it was opened from.
function followOpenNote(handle, folderId) {
  const session = ui.session;
  if (!session || !handle || (handle !== session.bookmarkId && handle !== session.localId)) return;
  session.folder = folderId;
  if (session.localId) {
    session.localFolderId = folderId;
    if (ui.activeLocalId === session.localId) ui.activeLocalFolderId = folderId;
  }
  // A later re-render of this note starts its session from ui.current's folder.
  for (const note of [session.note, ui.current]) if (note && note.id === session.note?.id) note.folderId = folderId;
}

export async function dropNote(handle, folderId) {
  if (await mirror.isLocalOnly(handle)) await mirror.setFolder(handle, folderId);
  else await bm.moveNote(handle, folderId);
}

let toastTimer = null;
export function toast(message, isWarn = false) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = message;
  el.className = isWarn ? 'warn' : '';
  el.hidden = false;
  // Clear a prior hide timer so a rapid second toast gets its OWN full 3s, instead of
  // being cut short when the first toast's timer fires (UI audit).
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; toastTimer = null; }, 3000);
}

// Import progress bar — lives where the toast does, but persists for the whole
// batch instead of auto-hiding. Lazily created so it needs no app.html slot.
// Pass {done, total} ticks to show/update, null to hide when the batch ends.
export function renderImportProgress(p) {
  let el = document.getElementById('import-progress');
  if (!p) { if (el) el.hidden = true; return; }
  if (!el) {
    el = document.createElement('div');
    el.id = 'import-progress';
    const label = document.createElement('span');
    label.className = 'import-progress-label';
    const track = document.createElement('div');
    track.className = 'import-progress-track';
    track.setAttribute('role', 'progressbar');
    track.setAttribute('aria-valuemin', '0');
    const bar = document.createElement('div');
    bar.className = 'import-progress-bar';
    track.append(bar);
    el.append(label, track);
    document.body.append(el);
  }
  el.querySelector('.import-progress-label').textContent = `Importing… ${p.done} / ${p.total}`;
  const track = el.querySelector('.import-progress-track');
  track.setAttribute('aria-valuemax', String(p.total));
  track.setAttribute('aria-valuenow', String(p.done));
  el.querySelector('.import-progress-bar').style.width = `${p.total ? Math.round((p.done / p.total) * 100) : 0}%`;
  el.hidden = false;
}

// Turn Drive attachment sync on/off from the toolbar checkbox. Runs inside the
// checkbox's change handler (a user gesture) so enable() can call
// chrome.permissions.request. Returns the resulting enabled state so the toolbar
// can revert the box if consent is cancelled/denied. NOTE: the first-run consent
// copy uses confirm() — synchronous, so it does NOT spend the gesture before
// enable() reaches chrome.permissions.request.
export async function toggleDriveSync(checked) {
  try {
    if (checked) {
      const ok = confirm(
        'Sync large notes & attachments via Google Drive?\n\n'
        + 'Notes too large to sync as bookmarks, plus image and file attachments, will be '
        + "stored in an 'OWL-Note Sync' folder in your Google Drive so they sync "
        + 'across your devices.\n\n'
        + 'Your encryption key is also backed up, in a hidden folder only OWL-Note can read, so '
        + 'connecting Google Drive in a new or reinstalled browser opens your notes again.\n\n'
        + 'You will be asked to grant access, and can turn this off at any time.',
      );
      if (!ok) { toast('Drive sync not enabled.'); return false; } // user declined consent — leave sync off
      await enable();
      ui.driveEnabled = true; // what the key sync below and the list banner go by
      // Keys first: notes locked on a reinstalled browser open, and the re-save below
      // can then read them.
      let restored = 0;
      try { restored = await syncDriveKeys(); } catch (e) { console.warn('Drive key sync failed:', e); }
      const promoted = await reconcileLocalToDrive(); // push notes stranded local-only while sync was off
      // The mirror image of that catch-up: a permanent delete performed while sync was off
      // checkpointed its Drive file ids but could not reach Drive to remove them. Flush that
      // backlog now instead of leaving it until the next app launch. Floating and guarded —
      // the ids stay checkpointed, so a failure here must not report the toggle as failed.
      void retryPendingDriveCleanup().catch((e) => { console.warn('Drive cleanup retry failed:', e); });
      const done = [
        restored > 0 && `restored ${restored} encryption key${restored === 1 ? '' : 's'} — locked notes are open again`,
        promoted > 0 && `synced ${promoted} local note${promoted === 1 ? '' : 's'} to Drive`,
      ].filter(Boolean);
      toast(done.length ? `Google Drive sync on — ${done.join('; ')}` : 'Google Drive sync on');
      return true;
    }
    // Disabling — warn that attachments will stop syncing.
    const offOk = confirm(
      'Turn off Google Drive sync?\n\n'
      + 'New large notes, photos, and files will no longer sync across your devices — '
      + 'they will stay only on this device. Files already in your Drive are kept.',
    );
    if (!offOk) return await isEnabled(); // changed mind — keep it on (toolbar re-checks the box)
    await disable();
    toast('⚠ Drive sync off — new large notes, photos & files won’t sync across devices', true);
    return false;
  } catch (err) {
    // permission denied, consent window cancelled, or auth failed — reflect reality
    console.warn('Google Drive sync not enabled:', err);
    const m = String((err && err.message) || '');
    const cancelled = /did not approve|access_denied|denied|cancel|closed|interaction_required/i.test(m);
    toast(cancelled ? '⚠ Google Drive sync cancelled — not enabled.' : `⚠ Couldn't enable Drive sync${m ? ': ' + m : ''}`, true);
    return await isEnabled();
  }
}

// --- Note keys in Google Drive (see drive-keys.js) ---------------------------------
//
// While Drive is on, the keys are backed up to it and restored from it: at launch, when
// Drive is turned on, and whenever a key appears. One run at a time; asking during a run
// gets one more run after it. Resolves to how many keys it restored.
let driveKeySync = null;
let driveKeySyncAgain = false;
async function syncDriveKeys() {
  if (driveKeySync) { driveKeySyncAgain = true; return driveKeySync; }
  driveKeySync = (async () => {
    let restored = 0;
    do {
      driveKeySyncAgain = false;
      if (!(await isEnabled())) break;
      const result = await syncKeysWithDrive();
      restored += result.restored;
      if (ui.keyBackupNeedsAccess !== result.needsAccess) {
        ui.keyBackupNeedsAccess = result.needsAccess;
        if (ui.rootId) await refreshNoteList(); // show or clear the "Allow" banner
      }
    } while (driveKeySyncAgain);
    return restored;
  })();
  let restored;
  try { restored = await driveKeySync; } finally { driveKeySync = null; }
  if (restored && ui.rootId) await afterKeysAdded();
  return restored;
}

// Keys just arrived: the notes they lock open now, the one on screen included.
async function afterKeysAdded() {
  await refreshKeyProtection();
  await refreshPanes();
  if (ui.current && ui.current.locked && ui.activeBookmarkId) await openBookmark(ui.activeBookmarkId);
}

// Whether this browser's keys are backed up anywhere they could come back from, for the
// banner below and the Export menu. Kept in ui.keyProtection and re-read only when what
// it depends on changes: at launch, when a key arrives or appears, when a recovery file
// is saved, when a banner is put off. Reading it on every list refresh instead slowed
// each one just enough to throw the list's timing off under load.
async function refreshKeyProtection() {
  ui.keyProtection = await readKeyProtection();
}
const KEY_FILE_IDS = 'owl:recoveryFileKeyIds'; // keys in the last recovery file saved here
const KEY_NOTICE_SNOOZE = 'owl:keyNoticeSnoozedUntil'; // "Not now" on a backup banner
const KEY_NOTICE_SNOOZE_MS = 14 * 24 * 60 * 60 * 1000;
async function readKeyProtection() {
  try {
    const [{ keys }, stored] = await Promise.all([exportKeyring(), chrome.storage.local.get([KEY_FILE_IDS, KEY_NOTICE_SNOOZE])]);
    const inFile = new Set(stored[KEY_FILE_IDS] || []);
    const ids = Object.keys(keys || {});
    return { hasKeys: ids.length > 0, inFile: ids.every((id) => inFile.has(id)), snoozed: Date.now() < (stored[KEY_NOTICE_SNOOZE] || 0) };
  } catch {
    return null; // unreadable: show no backup banner rather than a wrong one
  }
}

async function snoozeKeyNotice() {
  await chrome.storage.local.set({ [KEY_NOTICE_SNOOZE]: Date.now() + KEY_NOTICE_SNOOZE_MS });
  await refreshKeyProtection();
  await refreshNoteList();
}

// The note-list banner about keys, most urgent first:
//   1. notes this browser cannot open, with the ways to open them;
//   2. Drive sync connected before key backup existed — the one permission it lacks;
//   3. keys backed up nowhere at all — which is every install from before this
//      existed that has not turned Drive on or saved a recovery file, and every new
//      install once it holds notes of its own. A key appearing that the saved file
//      does not hold brings it back.
// 2 and 3 can wait ("Not now", for two weeks); 1 cannot. The Export menu's key-backup
// item brings 3 back at any time, snoozed or not (keyBackupNoticeForced).
const BACKUP_NOTICE_TEXT = '🔑 Back up your encryption key. Your notes are encrypted, and without the key they can\'t be opened '
  + 'after reinstalling OWL-Note or on a new computer.';
function keyNotice(list, protection) {
  const locked = list.filter((n) => n.locked).length;
  if (locked) {
    return {
      text: `🔒 ${locked} note${locked === 1 ? '' : 's'} can't be opened — ${locked === 1 ? 'its' : 'their'} key isn't in this browser.`,
      actions: [
        ...(driveConfigured() ? [{ label: 'Restore from Google Drive', run: restoreKeysFromDrive }] : []),
        { label: 'Import recovery key', run: pickRecoveryKey },
      ],
    };
  }
  if (ui.keyBackupNoticeForced && !ui.driveEnabled && protection) {
    const toDrive = driveConfigured() ? [{ label: 'Back up to Google Drive', run: backUpKeysToDrive }] : [];
    const close = { label: 'Close', run: () => { ui.keyBackupNoticeForced = false; return refreshNoteList(); } };
    return protection.inFile
      ? {
        text: '🔑 Your key is in a recovery file you saved — keep that file safe. Backing it up to Google Drive as well means you won\'t need the file.',
        actions: [...toDrive, { label: 'Save a new recovery key file', run: doExportRecoveryKey }, close],
      }
      : { text: BACKUP_NOTICE_TEXT, actions: [...toDrive, { label: 'Save recovery key file', run: doExportRecoveryKey }, close] };
  }
  if (!protection || protection.snoozed) return null;
  if (ui.driveEnabled && ui.keyBackupNeedsAccess) {
    return {
      text: '🔑 Google Drive sync can now back up your encryption key, so your notes open again after a reinstall or on a new computer. '
        + 'Allow it once: Google will ask to let OWL-Note keep its own app data in your Drive.',
      actions: [
        { label: 'Allow', run: allowKeyBackup },
        { label: 'Not now', run: snoozeKeyNotice },
      ],
    };
  }
  const ownNotes = list.some((n) => !n.draft && n.id !== WELCOME_NOTE_ID);
  if (!ui.driveEnabled && protection.hasKeys && !protection.inFile && ownNotes) {
    return {
      text: BACKUP_NOTICE_TEXT,
      actions: [
        ...(driveConfigured() ? [{ label: 'Back up to Google Drive', run: backUpKeysToDrive }] : []),
        { label: 'Save recovery key file', run: doExportRecoveryKey },
        { label: 'Not now', run: snoozeKeyNotice },
      ],
    };
  }
  return null;
}

// "Back up to Google Drive" turns Drive sync on, which backs the keys up as it starts.
// Straight from the click: turning it on asks Chrome for permission.
function backUpKeysToDrive() {
  return toggleDriveSync(true).then(async (on) => {
    ui.driveEnabled = on;
    if (on) ui.keyBackupNoticeForced = false;
    await refreshPanes();
  });
}

// Where the key is backed up, for the Export menu's key-backup item.
function keyBackupStatus(protection) {
  if (!protection.hasKeys) {
    return { state: 'no-key', label: '🔑 Key backup: no key yet', title: 'Your key is made when you save your first note', enabled: false };
  }
  if (ui.driveEnabled && !ui.keyBackupNeedsAccess) {
    return { state: 'drive', label: '🔑 Key backup: Google Drive ✓', title: 'Connecting Google Drive in a new browser restores your key' };
  }
  if (ui.driveEnabled) {
    return { state: 'allow', label: '🔑 Key backup: allow Google Drive…', title: 'Drive sync is on but not yet allowed to back up your key' };
  }
  if (protection.inFile) {
    return { state: 'file', label: '🔑 Key backup: recovery file ✓', title: 'Your key is in a recovery file you saved — keep it safe' };
  }
  return { state: 'none', label: '🔑 Key backup: not backed up…', title: "Without a backup, your notes can't be opened after a reinstall" };
}

// The Export menu's key-backup item does what its state calls for: the way back to a
// backup after the list's banner was put off with "Not now".
async function keyBackupAction() {
  const status = ui.keyProtection && keyBackupStatus(ui.keyProtection);
  if (!status) return;
  if (status.state === 'allow') { await allowKeyBackup(); return; }
  if (status.state === 'drive') {
    toast('Your encryption key is backed up to Google Drive — connecting Drive in a new browser restores it');
    await syncDriveKeys().catch((e) => console.warn('Drive key sync failed:', e));
    return;
  }
  // Not on Drive: bring the banner back with every option, snoozed or not. Trash shows
  // no banner, so go to the notes.
  ui.keyBackupNoticeForced = true;
  if (ui.activeFolder === ui.trashId) { ui.activeFolder = ui.rootId; await refreshPanes(); } else await refreshNoteList();
  document.querySelector('#note-list .list-notice')?.scrollIntoView?.({ block: 'nearest' });
}

// "Restore from Google Drive". Turning Drive on asks Chrome for permission, which must
// happen straight from the click — so no await comes before toggleDriveSync.
function restoreKeysFromDrive() {
  const restore = ui.driveEnabled
    ? (ui.keyBackupNeedsAccess ? allowKeyBackup() : syncDriveKeys())
    : toggleDriveSync(true).then(async (on) => { ui.driveEnabled = on; await refreshPanes(); return on; });
  return Promise.resolve(restore).then((started) => {
    if (started === false) return; // Drive was not turned on; its own toast said why
    if ((ui.notes || []).some((n) => n.locked)) {
      toast("Google Drive has no key for these notes — they were locked before its backup. Try your recovery key file.", true);
    }
  });
}

// Drive connected before key backup existed: connect once more to grant its permission.
async function allowKeyBackup() {
  try { await reauthorize(); } catch (err) {
    console.warn('Drive reconnect failed:', err);
    toast('Key backup not turned on — Google Drive was not reconnected', true);
    return false;
  }
  await syncDriveKeys().catch((e) => console.warn('Drive key sync failed:', e));
  if (ui.keyBackupNeedsAccess) toast('Key backup still not allowed — when Google asks, allow OWL-Note its own app data', true);
  else toast('Encryption key backed up to Google Drive');
  return true;
}

function pickRecoveryKey() {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = '.json,application/json';
  input.addEventListener('change', () => { if (input.files?.[0]) doImportRecoveryKey(input.files[0]); });
  input.click();
}

// Bring back notes an interrupted save left in storage that no list reads (see
// mirror.recoverStrandedNotes). Copies stranded the old way, with no pending marker, can
// no longer be created, so the pass that looks for them runs once per installation.
const LEGACY_SWEEP_KEY = 'owl:strandedLegacySweepV1';

export async function recoverStrandedCaptures(rootId = ui.rootId) {
  const includeLegacy = !(await chrome.storage.local.get(LEGACY_SWEEP_KEY))[LEGACY_SWEEP_KEY];
  const recovered = await mirror.recoverStrandedNotes({
    folderFor: (folderId) => liveFolderOr(rootId, folderId),
    bookmarkedIds: () => bookmarkedNoteIds(rootId),
    includeLegacy,
  });
  if (includeLegacy) await chrome.storage.local.set({ [LEGACY_SWEEP_KEY]: Date.now() });
  return recovered;
}

// When Drive sync is (re)enabled, push every note kept device-local while sync was off up to
// Drive so it becomes synced. Reuses saveNote's offload pipeline (no new permissions); a note
// whose upload fails stays local-only and is retried on the next re-enable. Returns count synced.
export async function reconcileLocalToDrive(save = saveNote) {
  let synced = 0;
  for (const listed of await mirror.allLocalOnly()) {
    // Work from the copy as it is when its turn comes: the open editor may have saved this
    // very note meanwhile (clicking the toggle blurred it), even taken it off this device.
    const session = ui.session?.localId === listed.id ? ui.session : null;
    const promote = async () => {
      const entry = await mirror.getBackup(listed.id);
      if (!entry?.localOnly || !entry.current) return null;
      const { folderId, ...clean } = { ...entry.current, folderId: entry.folderId };
      const res = await save(clean, folderId ?? ui.rootId, undefined);
      if (res?.status !== 'capped') adoptNewBookmark(listed.id, res, session);
      return res;
    };
    try {
      let run;
      if (session) {
        // The open note: run in turn with its own saves, so that none of them starts
        // before this one has given it a bookmark — each would create one otherwise.
        session.pending += 1;
        run = session.queue.then(promote);
        session.queue = run.catch(() => {});
      } else {
        await settleSaves(listed.id);
        run = promote();
      }
      // Opening or deleting this note waits for this, as for a save of it: opened as the
      // device-local note it still is, its first save would make a second bookmark, and a
      // delete would be undone by the bookmark made here.
      // A save of this note it queued behind may already have moved it into a bookmark,
      // leaving nothing to do: then that save's result is the one to report.
      const before = savesInFlight.get(listed.id);
      const done = run.then((res) => (res?.bookmarkId
        ? { note: res.note, bookmarkId: res.bookmarkId, localId: null }
        : (res ? { note: res.note, bookmarkId: null, localId: listed.id } : (before ?? null))), () => before ?? null);
      savesInFlight.set(listed.id, done);
      let res;
      try {
        res = await run;
      } finally {
        if (savesInFlight.get(listed.id) === done) savesInFlight.delete(listed.id);
        if (session) session.pending -= 1;
      }
      // A failed Drive upload no longer throws for a note like this — saveNote keeps it
      // device-local and says so with 'capped' — so count only what actually synced.
      if (res && res.status !== 'capped') synced += 1;
    } catch { /* leave it local-only; retried on the next re-enable */ }
  }
  return synced;
}

// The note open in the editor is device-local and was just given a bookmark elsewhere.
// Its next save must update that bookmark — creating one more would duplicate the note.
function adoptNewBookmark(id, res, session) {
  if (!session || session.localId !== id || !res?.bookmarkId) return;
  session.bookmarkId = res.bookmarkId;
  session.localId = null;
  session.localFolderId = null;
  if (session.note && res.note) {
    if (res.note._driveBody) session.note._driveBody = res.note._driveBody;
    else delete session.note._driveBody;
  }
  if (ui.session !== session) return; // the reader has moved to another note meanwhile
  ui.activeBookmarkId = res.bookmarkId;
  ui.activeLocalId = null;
  ui.activeLocalFolderId = null;
  syncCaptureTarget({
    id,
    title: ui.current?.title,
    bookmarkId: res.bookmarkId,
    localOnly: false,
    folderId: session.folder,
  });
}

// ── Phonetic readings (M10) ─────────────────────────────────────────────────────
// Off by default and per-reader, not per-note: whether you want pronunciation help is
// a property of who is reading, and it must never alter the note's own text.
//
// One table per language — IPA over English, hiragana over kanji, Cantonese Jyutping over
// Chinese characters — and each is fetched only when a note actually uses that script. That
// is what keeps the cost honest: a reader of English notes never pays to parse the 1.7 MB
// kana table, and a reader of Cantonese notes pays 250 KB rather than all 2.8 MB.
const PHONETICS_KEY = 'owl:phonetics';
const TABLE_FILES = { en: 'ipa-en.tsv.gz', ja: 'kana-ja.tsv.gz', yue: 'jyutping-yue.tsv.gz' };
const tableUrl = (lang) => chrome.runtime?.getURL?.(TABLE_FILES[lang]) || TABLE_FILES[lang];

const currentBody = () => ui.current?.body || '';

async function loadPhoneticsPref() {
  try { return !!(await chrome.storage.local.get(PHONETICS_KEY))[PHONETICS_KEY]; } catch { return false; }
}

/** Which tables this note needs, from the scripts its text actually uses. */
function neededTables(text) {
  const need = [];
  if (hasLatin(text)) need.push('en');
  if (!hasHan(text)) return need;

  const script = detectHanScript(text);
  need.push(script);
  // A note with kana in it is Japanese overall, but can still hold a Cantonese paragraph —
  // a language-learning note comparing the two is the obvious case. The Jyutping table is
  // 250 KB against the kana table's 1.7 MB, so carrying it as insurance is cheap enough to
  // be worth doing unconditionally. The reverse does not hold: a note with no kana anywhere
  // has no Japanese in it, so it never pays for the big table.
  if (script === 'ja') need.push('yue');
  return need;
}

/**
 * Fetch whatever the given text needs and is not already in memory. Resolves true when
 * every needed table is loaded. Tables already in flight are not re-requested, which is
 * what stops the render → load → render cycle from looping.
 */
async function loadPhoneticsTables(text) {
  const missing = neededTables(text)
    .filter((lang) => !ui.phoneticsTables[lang] && !ui.phoneticsLoading.has(lang));
  for (const lang of missing) phoneticsFailed.delete(lang); // the reader asked: try again
  if (!missing.length) return neededTables(text).every((lang) => ui.phoneticsTables[lang]);

  for (const lang of missing) ui.phoneticsLoading.add(lang);
  ui.phoneticsBusy = true;
  renderCurrentEditor(); // the button has to show its loading state while the table arrives
  try {
    await Promise.all(missing.map(async (lang) => {
      try {
        ui.phoneticsTables[lang] = await ensureTable(tableUrl(lang));
      } finally {
        ui.phoneticsLoading.delete(lang);
      }
    }));
    return true;
  } catch (error) {
    console.warn('Phonetic dictionary failed to load:', error);
    return false;
  } finally {
    ui.phoneticsBusy = ui.phoneticsLoading.size > 0;
  }
}

/**
 * Fire-and-forget version for note switches: opening a Japanese note while phonetics is
 * already on has to pull the kana table without blocking the render.
 *
 * Deliberately does NOT re-render synchronously — it is called from inside
 * renderCurrentEditor, and re-entering that would tear down the editor mid-build. Marking
 * `busy` is enough; the render already in progress picks it up, and the async tail
 * re-renders once the table lands.
 */
// Tables that failed to load this session. Not fetched again on their own: the render
// after a failure would ask again, fail again, and render again, forever. Turning
// phonetics on again (loadPhoneticsTables) does retry them.
const phoneticsFailed = new Set();

function syncPhoneticsTables(text) {
  if (!ui.phonetics) return;
  const missing = neededTables(text)
    .filter((lang) => !ui.phoneticsTables[lang] && !ui.phoneticsLoading.has(lang) && !phoneticsFailed.has(lang));
  if (!missing.length) return;

  for (const lang of missing) ui.phoneticsLoading.add(lang);
  ui.phoneticsBusy = true;
  void Promise.all(missing.map((lang) => ensureTable(tableUrl(lang))
    .then((table) => { ui.phoneticsTables[lang] = table; })
    .catch((error) => {
      phoneticsFailed.add(lang);
      console.warn(`Phonetic table for ${lang} failed to load:`, error);
    })
    .finally(() => { ui.phoneticsLoading.delete(lang); })))
    .finally(() => {
      ui.phoneticsBusy = ui.phoneticsLoading.size > 0;
      // Rebuilding the editor mid-keystroke would take the caret with it, so when the
      // reader is typing, repaint only the preview; the toolbar catches up on the next
      // full render. Typing is exactly when this fires — the script of a note usually
      // only becomes clear once there is text in it.
      if (document.activeElement?.classList?.contains('note-body')) ui.editor?.refresh?.();
      else renderCurrentEditor();
    });
}

export async function togglePhonetics() {
  if (ui.phoneticsBusy) return ui.phonetics; // a second click during the download is a no-op
  const next = !ui.phonetics;
  if (next && !(await loadPhoneticsTables(currentBody()))) {
    toast('Could not load the pronunciation dictionary', true);
    renderCurrentEditor(); // clear the loading state; stay off
    return ui.phonetics;
  }
  ui.phonetics = next;
  try { await chrome.storage.local.set({ [PHONETICS_KEY]: next }); } catch { /* preference is best-effort */ }
  renderCurrentEditor();
  return next;
}

// Boot: a reader who left phonetics on last session gets the tables fetched in the
// background once a note is open. Floating and guarded, like the other boot catch-ups — a
// failed fetch leaves the note plain rather than blocking first paint.
function restorePhonetics(enabled) {
  ui.phonetics = enabled;
}

/** null while nothing is loaded, which renders the note plain instead of half-annotated. */
function phoneticsSegmenter(text) {
  if (!ui.phonetics) return null;
  const { en, ja, yue } = ui.phoneticsTables;
  if (!en && !ja && !yue) return null;
  return makeSegmenter({ ipa: en, kana: ja, jyutping: yue, script: detectHanScript(text) });
}

// Speaking practice needs reading tables even when ruby annotations are off: English
// uses the IPA dictionary for homophones, and Japanese compares words by kana reading.
async function loadPracticeTable(lang) {
  if (lang !== 'en' && lang !== 'ja') return;
  if (ui.phoneticsTables[lang]) return;
  try { ui.phoneticsTables[lang] = await ensureTable(tableUrl(lang)); } catch { /* best-effort; offline still records */ }
}

function practiceSegmenter() {
  const { en, ja, yue } = ui.phoneticsTables;
  if (!ja) return null;
  return makeSegmenter({ ipa: en, kana: ja, jyutping: yue, script: 'ja' });
}

// ── Preview zoom ────────────────────────────────────────────────────────────────
// A reader-level preference like phonetics, not a property of any note: someone who needs
// 150% needs it on every note. Persisted so it survives closing the extension.
// Where the reader was in each note, so leaving to check something else and coming
// back does not reset a long note to the top. Device-local by nature — a scroll
// offset means nothing on another screen — so `local`, never `sync`, following the
// preview-zoom precedent below.
//
// One object rather than a key per note: it is read once at boot and rewritten on
// note switch, and holding it in one place is what makes the cap below trivial.
// An entry is ~100 bytes, so even the full cap is a few tens of KB.
const VIEW_STATE_KEY = 'owl:viewState';
const VIEW_STATE_MAX = 200; // most-recently-viewed notes; bounded by construction
let viewStates = null; // { [noteId]: { top, caret, previewTop, at } }

async function loadViewStates() {
  try { viewStates = (await chrome.storage.local.get(VIEW_STATE_KEY))[VIEW_STATE_KEY] || {}; }
  catch { viewStates = {}; } // unreadable storage just means no restore, never a broken open
  return viewStates;
}

function persistViewStates() {
  if (!viewStates) return;
  Promise.resolve(chrome.storage.local.set({ [VIEW_STATE_KEY]: viewStates }))
    .catch(() => { /* position is a convenience; losing it must never surface */ });
}

function rememberViewState(id, state) {
  if (!id || !state || !viewStates) return;
  viewStates[id] = { ...state, at: Date.now() };
  const ids = Object.keys(viewStates);
  if (ids.length > VIEW_STATE_MAX) {
    // Oldest-touched go first. Evicting by age keeps the notes actually in rotation.
    ids.sort((a, b) => (viewStates[a].at ?? 0) - (viewStates[b].at ?? 0));
    for (const stale of ids.slice(0, ids.length - VIEW_STATE_MAX)) delete viewStates[stale];
  }
  persistViewStates();
}

// Delete forever should leave nothing behind, including this.
function forgetViewStates(ids) {
  if (!viewStates || !ids || !ids.length) return;
  let dropped = false;
  for (const id of ids) if (id && viewStates[id]) { delete viewStates[id]; dropped = true; }
  if (dropped) persistViewStates();
}

const PREVIEW_ZOOM_KEY = 'owl:previewZoom';

async function loadPreviewZoom() {
  try {
    return normalizeZoom((await chrome.storage.local.get(PREVIEW_ZOOM_KEY))[PREVIEW_ZOOM_KEY]);
  } catch {
    return DEFAULT_ZOOM;
  }
}

// No re-render: the zoom bar has already applied the change to the live preview, and
// rebuilding the editor here would throw away the reader's scroll position mid-click.
function savePreviewZoom(zoom) {
  ui.previewZoom = zoom;
  chrome.storage.local.set({ [PREVIEW_ZOOM_KEY]: zoom })
    .catch(() => { /* preference is best-effort, same as phonetics */ });
}

const QUICK_CAPTURE_KEY = 'owl:quickCapture';
// A capture opens straight in the photo editor only while it is fresh. A signal left
// over for a later boot (the tab was closed mid-capture) still opens the note, but
// springing an editor on someone who has moved on would be a surprise.
const CAPTURE_EDIT_FRESH_MS = 2 * 60 * 1000;
let lastQuickCaptureToken = null;
let quickCaptureQueue = Promise.resolve();

const ui = { rootId: null, trashId: null, activeFolder: null, activeBookmarkId: null, activeLocalId: null, activeLocalFolderId: null, current: null, editor: null, session: null, editorNoteId: null, toolbar: null, query: '', notes: [], notebooks: [], collapsed: new Set(), hashWired: false, isNew: false, selected: new Set(), anchor: null, focus: -1, indexReady: null, driveEnabled: false, phonetics: false, phoneticsTables: { en: null, ja: null, yue: null }, phoneticsLoading: new Set(), phoneticsBusy: false, previewZoom: DEFAULT_ZOOM, keyBackupNeedsAccess: false, keyBackupNoticeForced: false, keyProtection: null, driveKeysReady: null };

export function resetUI() {
  ui.rootId = null;
  ui.trashId = null;
  ui.activeFolder = null;
  ui.activeBookmarkId = null;
  ui.activeLocalId = null;
  ui.activeLocalFolderId = null;
  ui.current = null;
  if (ui.editor && ui.editor.destroy) ui.editor.destroy();
  ui.editor = null;
  ui.session = null; // so a save still in flight from before the reset changes nothing here
  ui.query = '';
  ui.notes = [];
  ui.notebooks = [];
  ui.collapsed = new Set();
  ui.hashWired = false;
  ui.isNew = false;
  ui.selected = new Set(); ui.anchor = null; ui.focus = -1;
  ui.keyBackupNeedsAccess = false;
  ui.keyBackupNoticeForced = false;
  ui.keyProtection = null;
  ui.driveKeysReady = null;
  lastQuickCaptureToken = null;
  quickCaptureQueue = Promise.resolve();
  lastCaptureTargetSig = null;
  reviewCountQueue = Promise.resolve();
  ui.indexReady = null;
  ui.driveEnabled = false;
  ui.phonetics = false;
  ui.phoneticsTables = { en: null, ja: null, yue: null };
  ui.phoneticsLoading = new Set();
  ui.phoneticsBusy = false;
  phoneticsFailed.clear();
  savesInFlight.clear();
  deleting = false;
  openTicket += 1; // an open still waiting on a save from before the reset gives way
  ui.previewZoom = DEFAULT_ZOOM;
  // Drop the Ask drawer/controller so the next initUI rebinds to the fresh DOM
  // (test harnesses replace document.body between runs).
  if (askPanel && askPanel.destroy) askPanel.destroy();
  askPanel = null;
  askController = null;
  // Drop the semantic singletons + gate so the next boot starts un-opted-in — keeps
  // test runs isolated (each begins with no worker/vector and the flag unread).
  embedClient?.dispose?.();
  vectorIndex?.close?.();
  vectorIndex = null;
  embedClient = null;
  semanticEnabled = false;
  semanticStatus = { state: 'off' };
  // [Task E16] Drop the in-memory review-ask latch (re-read from storage on the next
  // initUI) and clear any lingering banner so each test boot starts clean.
  reviewAsked = false;
  if (typeof document !== 'undefined') document.getElementById('review-banner')?.remove();
}

// Ask-Your-Notes lexical index — ONE module-level instance for the app's lifetime.
// T4's ask-controller and the lifecycle tests query the corpus through getAskIndex().
const askIndex = createAskIndex();
export function getAskIndex() { return askIndex; }

// Deferred, coalesced full (re)build of the whole live corpus. loadNotes(ui.rootId)
// already yields every note under root minus Trash, bodies materialized — exactly the
// shape build() wants. Exposed so boot/tests can await the rebuild deterministically.
export async function rebuildAskIndex() {
  if (!ui.rootId) return; // not booted (or reset between tests)
  askIndex.build(await loadNotes(ui.rootId));
}

// The real provider registry (M3): defaults to the built-in on-device provider.
// Constructed once for the app's lifetime — the built-in provider re-feature-detects
// globalThis.LanguageModel on every call, so where the model is absent (or in jsdom
// tests) availability()->'unavailable' and Ask degrades to retrieval-only snippets,
// exactly as the M2 stub did. Construction cannot throw, so it's boot-safe.
const askRegistry = createRegistry();

// Persisted "don't offer the on-device model download" flag. Read once when the
// drawer is built and passed to the panel so its opt-in card stays gated; the panel
// writes it back through onDeclineAi (below). chrome.storage key.
const AI_DECLINED_KEY = 'ask:aiDeclined';

// --- Semantic (vector) index orchestration [Task V4] ----------------------------
// The hybrid Ask feature's expensive half. Everything here is gated behind ONE
// explicit user opt-in (the footer's Build button), persisted as a flag, because
// enabling it fetches a ~130MB on-device model. NOTHING semantic — no worker spawn,
// no download, no embedding — may happen before that click.
//
// The persisted opt-in. Once true, later boots silently catch the vector index up to
// the live corpus (rule 2). Read at boot and after a Build; never assumed.
const SEMANTIC_BUILT_KEY = 'ask:semanticBuilt';

// Lazy singletons — NULL until opt-in. Constructing either spawns a Worker / opens
// IndexedDB (and can trigger the model download), so they are built ONLY inside
// ensureSemantic(), called from the Build click or a flag-gated boot catch-up —
// NEVER implicitly. jsdom has no Worker, so this lazy construction is ALSO what keeps
// every existing (Worker-free) test green.
let vectorIndex = null;
let embedClient = null;
// In-memory mirror of SEMANTIC_BUILT_KEY for cheap synchronous gating on the hot
// save/delete paths. Flipped true only after a successful Build or a flag-set boot.
let semanticEnabled = false;
// Footer status surfaced to the panel via getSemanticStatus(); pushed with
// refreshFooter(). 'off' before opt-in, 'building' during a Build, 'ready' after.
let semanticStatus = { state: 'off' };

// Factory seam (documented test choice): production callers never pass factories;
// tests swap in fakes via __setSemanticFactoriesForTests so no real Worker/IndexedDB
// is touched. The consent test asserts these are NEVER called before the Build click.
let semanticFactories = { createVectorIndex, createEmbedClient };
export function __setSemanticFactoriesForTests(f) {
  semanticFactories = f
    ? { createVectorIndex, createEmbedClient, ...f }
    : { createVectorIndex, createEmbedClient };
}

// Construct the semantic singletons ONCE (idempotent). The ONLY place either factory
// runs. Callers must already have decided the user opted in — this does not check the
// flag, it just materializes the machinery.
function ensureSemantic() {
  if (!vectorIndex) vectorIndex = semanticFactories.createVectorIndex();
  if (!embedClient) embedClient = semanticFactories.createEmbedClient();
}

// Passage embedder handed to vector-index.upsertMissing — resolves the LIVE singleton
// at call time (non-null because upsertMissing only runs after ensureSemantic).
const embedPassages = (texts) => embedClient.embedPassages(texts);

async function isSemanticBuilt() {
  try { return !!(await chrome.storage.local.get(SEMANTIC_BUILT_KEY))[SEMANTIC_BUILT_KEY]; }
  catch { return false; } // storage read failed — treat as not-built (stay lexical)
}

// Normalize a worker load-progress event to a 0..1 fraction (or null). The worker
// forwards Transformers.js progress, whose `progress` is 0..100; loaded/total is the
// authoritative pair when present.
function progressFraction(e) {
  if (!e) return null;
  if (typeof e.loaded === 'number' && typeof e.total === 'number' && e.total > 0) return e.loaded / e.total;
  if (typeof e.progress === 'number') return e.progress > 1 ? e.progress / 100 : e.progress;
  return null;
}

// Push the footer status to the panel (safe no-op when no drawer is mounted).
function setSemanticStatus(s) { semanticStatus = s; askPanel?.refreshFooter?.(); }

// The live corpus shaped to vector-index's contract: { id, hash, chunks:[{id,text}] }.
// Reuses loadNotes(ui.rootId) — the SAME source the lexical rebuild uses (every note
// under root minus Trash, bodies materialized) — then chunks each note. The chunk
// TEXT field is what gets embedded (matches the eval's indexing).
async function corpusNotes() {
  const notes = ui.rootId ? await loadNotes(ui.rootId) : [];
  return notes.map(noteToCorpusShape);
}
function noteToCorpusShape(note) {
  return { id: note.id, hash: note.hash, chunks: chunkNote(note) };
}

// The Build click path: the one-time semantic index build. Ordered so nothing
// downloads or embeds until this explicit opt-in.
//   1. construct + open the vector store,
//   2. ensureReady() — where the ~130MB model downloads (progress PHASE 1),
//   3. upsertMissing() — embed every note's chunks (progress PHASE 2; hash-diff so a
//      re-run is cheap),
//   4. persist the flag (ONLY on success) + refresh the footer.
// Exported so the panel's Build handler and the app tests can drive it.
export async function buildSemanticIndex({ onProgress } = {}) {
  ensureSemantic();
  await vectorIndex.open();
  // PHASE 1 — model download/load. ensureReady emits the worker's load-progress.
  onProgress?.({ phase: 'download' });
  await embedClient.ensureReady({
    onProgress: (e) => onProgress?.({ phase: 'download', progress: progressFraction(e) }),
  });
  // PHASE 2 — embed the corpus. upsertMissing skips notes whose hash is unchanged.
  const notes = await corpusNotes();
  onProgress?.({ phase: 'embed', done: 0, total: notes.length });
  await vectorIndex.upsertMissing(notes, embedPassages, {
    onProgress: (done, total) => onProgress?.({ phase: 'embed', done, total }),
  });
  // Success ONLY: flip the gate and persist. A failed/aborted build leaves the user
  // un-opted-in (retrieval stays lexical) rather than claiming a half-built index.
  semanticEnabled = true;
  try { await chrome.storage.local.set({ [SEMANTIC_BUILT_KEY]: true }); } catch { /* best-effort */ }
  setSemanticStatus({ state: 'ready' });
}

// Bring the vector index up to date with `notes` (defaults to the whole live corpus).
// ensureReady FIRST so the embedder is loaded before upsertMissing embeds any changed
// note; hash-diff means unchanged notes cost nothing (no embed call). Only ever called
// when semantic is enabled — the caller's job to gate on semanticEnabled.
async function syncSemantic(notes) {
  ensureSemantic();
  await vectorIndex.open();
  await embedClient.ensureReady();
  await vectorIndex.upsertMissing(notes || await corpusNotes(), embedPassages);
}

// Boot catch-up: if the user opted into semantic search on a PRIOR run, silently
// re-sync the vector index to the current corpus. Gated on the persisted flag so a
// never-opted-in user spawns NO worker and downloads NOTHING at boot. ensureSemantic
// runs BEFORE flipping semanticEnabled so removeSemantic never sees a null singleton.
async function maybeCatchUpSemantic() {
  if (!(await isSemanticBuilt())) return; // never opted in — do nothing semantic
  ensureSemantic();
  semanticEnabled = true;
  setSemanticStatus({ state: 'ready' });
  await syncSemantic(); // hash-diff makes this cheap when nothing changed
}

// Test/boot accessor for the floating boot catch-up (mirrors how tests await
// ui.indexReady via rebuildAskIndex): resolves once the catch-up settles.
export function whenSemanticReady() { return ui.semanticReady || Promise.resolve(); }

// Mirror a lexical save into the vector index when semantic is on. Fire-and-forget +
// .catch (the ui.indexReady discipline): a semantic hiccup must never break saving or
// leak an unhandled rejection. hash-diff: a folder-only move (body unchanged) embeds
// nothing.
function upsertSemantic(note) {
  if (!semanticEnabled) return;
  syncSemantic([noteToCorpusShape(note)]).catch((e) => console.warn('semantic upsert failed', e));
}

// Mirror a lexical removeNote into the vector index. Fire-and-forget + .catch
// (removeNote is async — it hits IndexedDB). No-op before opt-in, or if the singleton
// isn't up yet (the note isn't tracked, so there's nothing to remove).
function removeSemantic(id) {
  if (!semanticEnabled || !vectorIndex) return;
  Promise.resolve()
    .then(() => vectorIndex.removeNote(id))
    .catch((e) => console.warn('semantic removeNote failed', e));
}

// --- [Task E16] Gentle one-time review ask [growth flywheel] ---------------------
// One respectful, policy-safe prompt shown at a VALUE moment, at most ONCE per install
// EVER: the 100th successful save, or sooner for someone who mostly captures. Any dismissal (Rate it / No thanks / ✕) — or the
// mere act of showing it — persists owl:reviewAsked, so it can never reappear. It is a
// SEPARATE persistent card, never the transient #toast.
const REVIEW_ASKED_KEY = 'owl:reviewAsked';    // once-ever latch (persisted)
const REVIEW_SAVE_COUNT_KEY = 'owl:saveCount';  // successful-save tally toward the threshold
const REVIEW_SAVE_THRESHOLD = 100;              // the 100th save is the value moment
const REVIEW_CAPTURE_POINTS = 20;               // ...and so is the 5th capture or transcript
// The Chrome Web Store review page for OWL-Note. (A future Edge Add-ons store would
// need its own URL + a store-detect — deliberately out of scope here.)
const REVIEW_STORE_URL = 'https://chromewebstore.google.com/detail/hjkbpgkmiaeojfhkpnhmokgjipenhcfl/reviews';

// In-memory mirror of REVIEW_ASKED_KEY for a cheap synchronous guard on the hot save
// and ask paths. Loaded at boot (initUI), reset in resetUI. Once true we stop counting
// saves entirely — the guard means no unbounded storage churn.
let reviewAsked = false;

// Ask controller + drawer are constructed once per app lifetime (reset between
// tests via resetUI). The controller is pure; the panel binds to the #ask-panel
// aside, which some test harnesses omit — then askPanel stays null and the toolbar
// simply renders no Ask button.
let askController = null;
let askPanel = null;

async function ensureAskUI() {
  if (!askController) {
    // Null-safe proxy handed to fusion as its `vector`: consults the LIVE singleton
    // (null until opt-in) and reports not-ready whenever semantic is off, so fusion's
    // short-circuit (`if (!stats.ready || stats.chunks<=0) return lex`) keeps the
    // hybrid path — and embedQuery below — UNREACHABLE before the Build click. WHY
    // this matters: an implicit ensure here would be a 130MB download without consent.
    const vectorProxy = {
      stats: () => (vectorIndex ? vectorIndex.stats() : { notes: 0, chunks: 0, ready: false }),
      query: (vec, k) => (vectorIndex ? vectorIndex.query(vec, k) : []),
    };
    // Query embedder wrapper. Fusion only reaches this AFTER vectorProxy.stats()
    // reports ready+populated — which only happens post-Build — so it is provably
    // unreachable before the flag. It must NEVER trigger the download itself:
    // ensureReady is the Build path's job, not the query path's.
    const embedQuery = (q) => embedClient.embedQuery(q);
    askController = createAskController({
      index: getAskIndex(),
      fusion: createFusion(getAskIndex(), { vector: vectorProxy, embedQuery }),
      registry: askRegistry,
      onState: (s) => { askPanel?.update(s); },
    });
  }
  if (!askPanel) {
    const el = document.getElementById('ask-panel');
    if (!el) return; // no drawer mount in this environment — controller still exists
    // Read the persisted opt-out so the download card never re-appears after a past
    // dismiss (best-effort; a read failure just leaves the card eligible to show).
    let aiDeclined = false;
    try { aiDeclined = !!(await chrome.storage.local.get(AI_DECLINED_KEY))[AI_DECLINED_KEY]; } catch { /* best-effort */ }
    // [Task E12] The chip's quick actions, as data. builtinAskActions composes the
    // Summarize + Tidy descriptors; the panel renders one button per descriptor and
    // stays agnostic to what each does. Adding a skill later = append one descriptor
    // (here or by concatenating extras onto this list). Each action's non-panel deps
    // are injected here at composition time; the panel supplies ctx.ask at click time.
    const askActions = builtinAskActions({
      // [Task E11] Tidy quick action: run the deterministic, rule-based markdown tidy
      // (src/lib/tidy-markdown.js) on the CHIP'S note and apply it directly. Fully
      // SYNCHRONOUS — no model, no proposal, no pending state — so there is no
      // stale-edit window: read → tidy → replaceBody in one go. tidyMarkdown is
      // content-preserving by construction (it only fixes structural whitespace and
      // markers), so it applies without review. replaceBody keeps the editor's native
      // undo stack, so a single Ctrl+Z reverts it; when nothing changes we skip the
      // write entirely and just say so.
      // Returns a status string so the action can also post an IN-PANEL notice —
      // the editor sits BEHIND the drawer, so a body change alone is invisible from
      // the Ask panel (user-reported: "clicked Tidy, nothing happened").
      tidyNote: (noteId) => {
        if (!ui.current || ui.current.id !== noteId || !ui.editor) { toast('Open the note first', true); return 'no-note'; }
        const body = ui.current.body || '';
        const tidied = tidyMarkdown(body);
        if (tidied === body) { toast('Already tidy'); return 'unchanged'; }
        ui.editor.replaceBody(tidied); // undo-preserving apply (single Ctrl+Z reverts)
        toast('Tidied — Ctrl+Z to undo');
        return 'tidied';
      },
    });
    askPanel = renderAskPanel(el, {
      // [Task E7] Forward the panel's ask opts (e.g. { pinnedNoteId }) to the controller.
      onAsk: (q, opts) => askController.ask(q, opts),
      onCitation: (noteId) => openCitation(noteId),
      getStats: () => getAskIndex().stats(),
      // [Task E7] The currently-open note for the context chip; null when none is open.
      getCurrentNote: () => (ui.current ? { id: ui.current.id, title: ui.current.title || 'Untitled' } : null),
      aiDeclined,
      // USER-GESTURE (critical): the panel's [Enable] handler calls this synchronously
      // from the click, and this MUST reach askController.enableModel() before any
      // await. enableModel()->provider.ensureReady()->LanguageModel.create() needs the
      // click's user activation to permit the model download; an intervening await
      // would consume the gesture and Chrome would refuse it. So enableModel() is the
      // first statement here — the re-ask is deferred to its .then().
      onEnableModel: (question, opts) => {
        const done = askController.enableModel(); // fires the download NOW (still in the gesture)
        if (question) {
          // On success re-run the ask (downloading -> generating -> answered). Skip the
          // re-ask if the download errored — the controller already emitted `error`
          // (with the preserved chunks), and re-asking would clobber that message.
          // [Task E9] Thread the original opts through so the re-ask preserves the pin
          // and pinAll — a summarize that triggered the download re-runs AS a summarize,
          // not a plain keyword search.
          done.then(() => { if (askController.getState().kind !== 'error') askController.ask(question, opts); })
            .catch(() => { /* enableModel never rejects, but stay unhandled-rejection-free */ });
        }
      },
      // Persist the opt-out so the card is gone for good (this session AND future ones).
      onDeclineAi: () => { chrome.storage.local.set({ [AI_DECLINED_KEY]: true }).catch(() => {}); },
      // [Task E12] Chip quick actions as data (Summarize + Tidy, composed above).
      actions: askActions,
      // [Task V4] Footer semantic segment: the host owns the status; the panel reads
      // it back on open()/refreshFooter(). onBuildSemantic drives the one-time build.
      getSemanticStatus: () => semanticStatus,
      onBuildSemantic: () => startSemanticBuild(),
    });
  }
}

// The Build click driver. Flip the footer to 'building', run buildSemanticIndex with
// progress surfaced to the footer, then 'ready'. .catch so a failed build resets the
// footer to 'off' (retryable) and never leaks an unhandled rejection — retrieval keeps
// working lexically throughout.
function startSemanticBuild() {
  if (semanticStatus.state === 'building') return; // ignore double-clicks
  setSemanticStatus({ state: 'building', progress: null });
  buildSemanticIndex({ onProgress: (progress) => setSemanticStatus({ state: 'building', progress }) })
    .catch((e) => {
      console.warn('semantic build failed', e);
      setSemanticStatus({ state: 'off' }); // nothing persisted on failure — let the user retry
    });
}

// --- Open in new tab ------------------------------------------------------------
//
// For reading two notes without swapping between them in one page: the open note goes
// to a tab of its own, next to this one, which stays the main app tab. That tab is
// app.html?note=<id> — the note's id, which stays the same through every save, where
// the #payload a bookmark opens by changes with each one (and a note kept only on this
// device has none). It shows that note alone (body.note-tab in app.css) and never
// registers as the app tab, so the toolbar button keeps coming back here.
export function noteTabId() {
  try { return new URLSearchParams(location.search).get('note') || null; } catch { return null; }
}

// The note's tab is told apart in the tab strip by the note it holds.
function titleNoteTab() {
  if (typeof document === 'undefined' || !noteTabId()) return;
  const title = ui.current?.title?.trim();
  document.title = title ? `${title} — OWL-Note` : 'OWL-Note';
}

// The new tab reads the note from storage, so what is typed here is saved first —
// and a new note with nothing written in it yet has nothing to open.
async function openInNewTab() {
  await ui.editor?.flush?.();
  const id = ui.current?.id;
  if (id) await settleSaves(id, stillSaving(() => ui.current?.id === id));
  if (!id || ui.current?.id !== id || (!ui.activeBookmarkId && !ui.activeLocalId)) {
    toast('Nothing to open yet — write something first', true);
    return;
  }
  try {
    // Right after this tab, and opened from it, the way a link opened in a new tab is.
    const here = await chrome.tabs.getCurrent?.();
    await chrome.tabs.create({
      url: chrome.runtime.getURL(`app.html?note=${encodeURIComponent(id)}`),
      ...(here ? { index: here.index + 1, windowId: here.windowId, openerTabId: here.id } : {}),
    });
  } catch (err) {
    console.warn('open in new tab failed', err);
    toast("Couldn't open a new tab", true);
  }
}

// In that tab: open the note it was made for, from whichever notebook holds it.
async function openTabNote(id) {
  const note = (await loadNotes(ui.rootId)).find((n) => n.id === id);
  if (!note) { toast('This note is no longer available — it may have been deleted', true); return; }
  if (note.folderId && note.folderId !== ui.activeFolder) {
    ui.activeFolder = note.folderId;
    await refreshPanes();
  }
  if (note.localOnly) await openLocalNote(note.id);
  else await openBookmark(note.bookmarkId, note);
}

// Open a cited note from the Ask drawer. Uses the index's citation snapshot rather
// than openHandle: openHandle resolves against the ACTIVE folder's ui.notes only,
// so a citation into another notebook would miss. noteMeta().folderId (kept correct
// across moves by T3.5) lets us switch to the note's folder first, then open it.
async function openCitation(noteId) {
  const meta = getAskIndex().noteMeta(noteId);
  if (!meta) return; // note vanished (e.g. trashed after retrieval) — ignore
  if (meta.folderId && meta.folderId !== ui.activeFolder) {
    ui.activeFolder = meta.folderId;
    await refreshPanes(); // load the target folder's list first so openBookmark can find it
  }
  if (meta.localOnly) openLocalNote(noteId);
  else openBookmark(meta.bookmarkId);
}

// --- [Task E16] Review-ask wiring ------------------------------------------------

// Persist the once-ever latch. Fire-and-forget + .catch — a write failure must never
// break a click handler, block a save, or leak an unhandled rejection.
function persistReviewAsked() {
  try { chrome.storage.local.set({ [REVIEW_ASKED_KEY]: true }).catch(() => {}); } catch { /* best-effort */ }
}

// Open the Chrome Web Store review page in a new tab. Called only from the [Rate it]
// click — a user gesture — so window.open is not popup-blocked. Wrapped so a blocked
// or failed open never throws into the handler (the banner still dismisses).
function openReviewPage() {
  try { window.open(REVIEW_STORE_URL, '_blank', 'noopener'); } catch { /* best-effort */ }
}

// Remove the banner. Re-affirms the latch (idempotent — the flag was already set when
// the banner showed) so any dismissal path provably persists owl:reviewAsked.
function dismissReviewBanner() {
  persistReviewAsked();
  document.getElementById('review-banner')?.remove();
}

// Show the one-time review ask: a slim persistent card in the bottom-right corner,
// ABOVE the transient #toast (NOT the toast — the toast auto-fades; this must wait for
// a deliberate choice). Showing it latches owl:reviewAsked immediately so it can never
// reappear, even if the user navigates away without touching a button. textContent
// only; it never steals focus and never blocks a save or an ask.
function showReviewBanner() {
  if (reviewAsked) return; // once EVER
  if (typeof document === 'undefined' || !document.body) return; // no DOM (non-UI import)
  if (document.getElementById('review-banner')) return; // already up — don't stack
  reviewAsked = true;   // in-memory latch: stop counting + block re-entry this session
  persistReviewAsked(); // and persist across future boots

  const card = document.createElement('div');
  card.id = 'review-banner';
  card.setAttribute('role', 'complementary');
  card.setAttribute('aria-label', 'Rate OWL-Note');

  const msg = document.createElement('span');
  msg.className = 'review-msg';
  msg.textContent = 'Enjoying OWL-Note? A rating helps a lot 🦉';

  const rate = document.createElement('button');
  rate.type = 'button';
  rate.className = 'review-rate';
  rate.textContent = 'Rate it';
  rate.addEventListener('click', () => { openReviewPage(); dismissReviewBanner(); });

  const no = document.createElement('button');
  no.type = 'button';
  no.className = 'review-dismiss';
  no.textContent = 'No thanks';
  no.addEventListener('click', dismissReviewBanner);

  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'review-close';
  close.setAttribute('aria-label', 'Dismiss');
  close.textContent = '✕';
  close.addEventListener('click', dismissReviewBanner);

  const actions = document.createElement('div');
  actions.className = 'review-actions';
  actions.append(rate, no);

  const problem = document.createElement('a');
  problem.className = 'review-problem';
  problem.href = FEEDBACK_URL;
  problem.target = '_blank';
  problem.rel = 'noopener';
  problem.textContent = 'Something wrong? Report a problem';

  card.append(close, msg, actions, problem);
  document.body.append(card);
}

// Count a successful save toward the review ask. Cheap guard first — once the ask has
// been shown/dismissed we stop counting, so there's no unbounded storage growth. The
// whole body is try/caught so, called fire-and-forget, it can never break a save or leak
// an unhandled rejection. Both manual and auto saves count — either is a real value moment.
// Captures and transcripts are saved by the service worker, and a typed save is worth far
// less than one of those, so they arrive here with REVIEW_CAPTURE_POINTS.
let reviewCountQueue = Promise.resolve();
function countSaveTowardReview(points = 1) {
  if (reviewAsked) return Promise.resolve(); // already asked once, ever
  const run = reviewCountQueue.catch(() => {}).then(async () => {
    if (reviewAsked) return;
    try {
      const n = (((await chrome.storage.local.get(REVIEW_SAVE_COUNT_KEY))[REVIEW_SAVE_COUNT_KEY]) || 0) + points;
      await chrome.storage.local.set({ [REVIEW_SAVE_COUNT_KEY]: n });
      if (n >= REVIEW_SAVE_THRESHOLD) showReviewBanner();
    } catch { /* best-effort — never block a save */ }
  });
  reviewCountQueue = run.catch(() => {});
  return run;
}

// --- [Task E18] First-run Welcome note [onboarding] ------------------------------
// A brand-new install lands on a blank editor because the open-latest-note boot flow has
// no note to open. Fix: on the FIRST run (empty corpus + owl:welcomed unset) create ONE
// ordinary Welcome note via the REAL save path, so the landing always shows content. The
// flag is checked BEFORE emptiness, so deleting the note never resurrects it; an existing
// user (any notes) silently latches the flag and gets no surprise note.
const WELCOMED_KEY = 'owl:welcomed'; // once-ever latch (persisted): first run has been handled

// Test seam (mirrors __setSemanticFactoriesForTests): the failure test swaps in a save
// that throws to prove a creation hiccup never blocks boot or leaks an unhandled rejection.
// Production callers never touch this — the default IS the real saveNote.
let welcomeSaveImpl = saveNote;
export function __setWelcomeSaveForTests(fn) { welcomeSaveImpl = typeof fn === 'function' ? fn : saveNote; }

// Create the first-run Welcome note when (and only when) this install has never been
// welcomed AND the corpus is empty. Runs inside initUI — AFTER refreshPanes (so the
// emptiness probe can reuse ui.notes) and BEFORE
// the open-latest-note flow (so the editor lands on the new note). Gated on the Ask drawer
// being mounted (#ask-panel): the Welcome note is
// a full-app onboarding experience (it points at Ask Owl), so it
// stays inert in a bare harness/embedding without one — and app.html always mounts it.
// Fully guarded: it must never throw into boot.
async function maybeCreateWelcomeNote() {
  if (typeof document === 'undefined' || !document.getElementById('ask-panel')) return;
  let welcomed;
  try { welcomed = !!(await chrome.storage.local.get(WELCOMED_KEY))[WELCOMED_KEY]; }
  catch { return; } // storage unreadable — don't risk a duplicate; retried next boot
  if (welcomed) return; // first run already handled — never recreate (survives a delete)
  // Emptiness probe. At this point activeFolder is
  // still rootId, so ui.notes IS the whole corpus; guarded fallback to a direct read.
  let empty;
  try {
    empty = ui.activeFolder === ui.rootId
      ? !(ui.notes || []).some((n) => !n.draft)
      : (await loadNotes(ui.rootId)).length === 0;
  } catch { return; } // can't confirm emptiness — don't create
  // Existing user (any notes): latch the flag WITHOUT creating anything — no surprise note
  // now, and a later delete-everything can't resurrect one.
  if (!empty) { try { await chrome.storage.local.set({ [WELCOMED_KEY]: true }); } catch { /* best-effort */ } return; }
  // Empty + unflagged: create the Welcome note through the REAL save path so it is an
  // ordinary note (syncs, lists, deletes, indexes like any other — no special storage).
  const note = { ...createNote({ title: WELCOME_NOTE_TITLE, body: WELCOME_NOTE_BODY }), id: WELCOME_NOTE_ID };
  try {
    await welcomeSaveImpl(note, ui.rootId, undefined);
    await refreshPanes(); // repopulate ui.notes so the open-latest-note flow can land on it
    // Latch ONLY after a successful create. If this write fails, the next (now non-empty)
    // boot hits the existing-user branch above and latches then — still no duplicate.
    try { await chrome.storage.local.set({ [WELCOMED_KEY]: true }); } catch { /* best-effort */ }
  } catch (e) {
    // Storage/bookmark hiccup — leave the flag UNSET (retried next boot) and let boot
    // proceed exactly as before (a blank editor this once). Never a blocked boot or leak.
    console.warn('welcome note creation failed', e);
  }
}

export async function initUI(rootId) {
  ui.rootId = rootId;
  ui.activeFolder = rootId;
  ui.trashId = await ensureTrash(rootId);
  // Per-device sidebar collapse state (bookmark ids differ per device, so don't sync it).
  const storedCollapsed = (await chrome.storage.local.get('owl:collapsed'))['owl:collapsed'];
  ui.collapsed = new Set(Array.isArray(storedCollapsed) ? storedCollapsed : []);
  // [Task E16] Load the once-ever review-ask latch so a prior dismissal stays
  // suppressed across boots. Best-effort — a read failure just leaves it eligible.
  try { reviewAsked = !!(await chrome.storage.local.get(REVIEW_ASKED_KEY))[REVIEW_ASKED_KEY]; } catch { /* best-effort */ }
  await refreshKeyProtection(); // for the key-backup banner and menu item, from the first paint
  // Repair notes whose bookmark URL embeds an old/foreign extension id (e.g. created
  // by an unpacked dev build) so clicking them opens this extension instead of being
  // blocked by Chrome. No-op once every note already uses the current id.
  try { await bm.healNoteUrls(rootId); } catch { /* best-effort; never block boot */ }
  await ensureAskUI(); // construct the Ask controller + drawer before the toolbar renders (needs askPanel)
  await initPanes();
  await refreshPanes();
  // [Task E18] First-run onboarding: create the Welcome note on a brand-new, empty install
  // so the open-latest-note flow below has content to land on instead of a blank editor.
  // Self-gating (flag + emptiness) and fully guarded, so it never blocks or breaks boot.
  await maybeCreateWelcomeNote();
  restorePhonetics(await loadPhoneticsPref()); // before the first render, so the toggle shows its true state
  ui.previewZoom = await loadPreviewZoom(); // ditto: the bar must open showing the saved level
  await loadViewStates(); // before the first note opens, or its position cannot be restored
  renderCurrentEditor();
  await openByHash();
  if (!ui.current && noteTabId()) await openTabNote(noteTabId());
  // Register before reading the one-shot value so a capture arriving during boot
  // cannot slip between the initial storage read and listener installation. A note's
  // own tab stays on its note: the worker brings captures to the main tab, and both
  // reacting would pull this one away too.
  if (!noteTabId()) await wireQuickCapture();
  wireFlushListener();
  // No specific note in the URL — default to the latest. Not in a note's own tab,
  // where some other note would stand in for the one that has gone.
  if (!ui.current && !noteTabId()) await openLatestNote();
  if (!ui.hashWired) {
    window.addEventListener('hashchange', openByHash);
    // Flush a pending auto-save when the tab is hidden/closed — focus can stay in the
    // textarea on a tab switch, so the blur flush alone won't always catch it.
    document.addEventListener('visibilitychange', () => { if (document.hidden) ui.editor?.flush?.(); });
    ui.hashWired = true;
  }
  wireLiveRefresh();
  trackPresses();
  // Build the ask index in the background — a FLOATING promise so indexing never
  // delays first paint. .catch keeps a build failure from surfacing as an unhandled
  // rejection (best-effort, like healNoteUrls above); ui.indexReady lets tests await it.
  ui.indexReady = rebuildAskIndex().catch((e) => { console.warn('Ask index build failed:', e); });
  // Boot catch-up: if the user opted into semantic search on a PRIOR run, silently
  // re-sync the vector index to the current corpus — a FLOATING, .catch-guarded promise
  // (same discipline as ui.indexReady) so it never delays first paint and a failure
  // (or a rejecting embed) degrades to lexical rather than surfacing. Gated inside
  // maybeCatchUpSemantic on the persisted flag, so a never-opted-in user does nothing
  // semantic at boot. ui.semanticReady lets tests await it deterministically.
  ui.semanticReady = maybeCatchUpSemantic().catch((e) => { console.warn('semantic boot catch-up failed:', e); });
  // With Drive on: back up any key Drive lacks, restore any key this browser lacks.
  // Floating like the two above; ui.driveKeysReady lets tests await it. Not started at
  // all with Drive off (refreshPanes has just read whether it is on).
  ui.driveKeysReady = ui.driveEnabled
    ? syncDriveKeys().catch((e) => { console.warn('Drive key sync failed:', e); })
    : Promise.resolve();
  // A permanent delete performed while offline may have deferred Drive cleanup. Retry in
  // the background after launch; reference scanning keeps this safe across synced devices.
  void isEnabled()
    .then((enabled) => enabled && retryPendingDriveCleanup())
    .catch((e) => { console.warn('Drive cleanup retry failed:', e); });
}

// A notebook lists the notes of every notebook nested inside it too, the way All notes
// lists everything — Trash aside, which only ever holds notes.
export async function loadNotes(folderId) {
  const inTrash = folderId === ui.trashId;
  const tree = inTrash
    ? { notes: await bm.listNotes(folderId), folderIds: [folderId] }
    : await bm.notesInTree(folderId);
  const visible = inTrash ? tree.notes : tree.notes.filter((r) => r.folderId !== ui.trashId);
  const folders = new Set(inTrash ? tree.folderIds : tree.folderIds.filter((id) => id !== ui.trashId));
  const decoded = [];
  const seen = new Set();
  for (const r of visible) {
    try {
      const note = await decode(r.payload);
      // A Drive-backed (over-cap) note keeps only a short preview in the bookmark. On the
      // device that wrote it the local mirror still holds the full body — use that so the
      // note is fully searchable here; other devices fall back to the synced preview.
      let body = note.body;
      if (note._driveBody) {
        const backup = await mirror.getBackupMeta(note.id);
        body = (backup && backup.current && backup.current.body !== undefined && backup.current.hash === note.hash)
          ? backup.current.body
          : (note.preview || '');
      }
      decoded.push({ ...note, body, bookmarkId: r.bookmarkId, folderId: r.folderId || folderId, dateAdded: r.dateAdded });
      if (note.id) seen.add(note.id);
    } catch (err) {
      // A note whose key is missing is intact, not corrupt. Dropping it made a
      // profile without the key look empty — the worst possible way to say "you
      // are missing a key". List it under its real title, marked locked, so the
      // state is visible and explains itself when opened.
      const env = isMissingKeyError(err) && err.envelope;
      if (env) {
        decoded.push({ ...env, locked: true, bookmarkId: r.bookmarkId, folderId: r.folderId || folderId, dateAdded: r.dateAdded });
        if (env.id) seen.add(env.id);
      }
      /* anything else really is malformed — skip it */
    }
  }
  for (const ln of await mirror.localOnlyBackups(folders)) {
    if (!seen.has(ln.id)) { decoded.push(ln); seen.add(ln.id); }
  }
  return decoded;
}

const DRAFT_ID = '__draft__';

// Saves still running, by note id. A save can outlive its editor: clicking another note
// blurs the editor, and its save finishes after the next note is open. Reopening the
// note before then loaded the list's copy from before the edit — the list is refreshed
// only once the save lands — and the next autosave wrote that old text back over it.
const savesInFlight = new Map();
const SAVE_WAIT_MS = 15_000; // never leave a click unanswered longer than this
// Counts requests to open a note, so one still waiting on a save can tell that the
// reader has since asked for another and give way to it.
let openTicket = 0;

// Wait for every save of note `id` still running, including the follow-up an editor
// makes for edits typed while its first save ran. Resolves null if there was none, else
// { stored }: where the note now is and what it holds ({ note, bookmarkId, localId }), or
// null if the last save failed or did not finish in time.
async function settleSaves(id, { maxWaitMs = SAVE_WAIT_MS, onSlow = null } = {}) {
  const giveUp = Date.now() + maxWaitMs;
  const slow = onSlow && id && savesInFlight.has(id) ? setTimeout(onSlow, SAVE_WAIT_MS) : null;
  let waited = null;
  try {
    for (let running; id && (running = savesInFlight.get(id)) && Date.now() < giveUp;) {
      const stored = Number.isFinite(maxWaitMs)
        ? await Promise.race([running, new Promise((resolve) => { setTimeout(() => resolve(null), giveUp - Date.now()); })])
        : await running;
      waited = { stored };
      await new Promise((resolve) => { setTimeout(resolve, 0); }); // a follow-up save registers here
    }
  } finally {
    clearTimeout(slow);
  }
  return waited;
}
// Opening or deleting a note waits for its saves however long they take — a Drive upload
// can run past a minute — since acting on it any sooner can duplicate the note or undo
// the delete. A later click on another note still wins (openTicket); this says why
// nothing has happened yet.
const stillSaving = (stillWanted) => ({
  maxWaitMs: Infinity,
  onSlow: () => { if (stillWanted()) toast('Still saving this note — one moment…'); },
});

// The press that moves focus out of the editor — on a note card or "+ New note" — starts
// a blur-save, and that save's list refresh rebuilt the list before the button came up:
// the click then landed on nothing and had to be repeated. List refreshes wait for the
// press to end (and for its click to be handled), never longer than PRESS_WAIT_MS.
const PRESS_WAIT_MS = 1500;
let pressesTracked = false;
let pressing = false;
let pressEnded = [];
function trackPresses() {
  if (pressesTracked) return;
  pressesTracked = true;
  const end = () => {
    pressing = false;
    const resume = pressEnded;
    pressEnded = [];
    setTimeout(() => { for (const fn of resume) fn(); }, 0); // after the click this press ends in
  };
  document.addEventListener('pointerdown', () => { pressing = true; }, true);
  document.addEventListener('pointerup', end, true);
  document.addEventListener('pointercancel', end, true); // also fired when a drag starts
  window.addEventListener('blur', end);
}
async function pressOver() {
  // Resumed one task after the press ends, by when the next press may have begun.
  const giveUp = Date.now() + PRESS_WAIT_MS;
  while (pressing && Date.now() < giveUp) {
    await new Promise((resolve) => { pressEnded.push(resolve); setTimeout(resolve, giveUp - Date.now()); });
  }
}

// Refreshes overlap: opening a note, a save, a move and every bookmark event each ask
// for one, and each reads the notes at its own moment and takes its own time over them.
// Whichever FINISHED last used to draw the list, so a reading from before a note was
// moved could land after the reading from after it — the note was then listed, and
// opened, back in the notebook it had left. Readings are numbered as they start, and
// one that finishes behind a later reading is dropped: the list never goes back in time.
let listReadings = 0;
let listShown = 0; // the reading the list on screen came from

async function refreshNoteList() {
  await pressOver();
  const inTrash = ui.activeFolder === ui.trashId;
  const driveEnabled = await isEnabled();
  if (!ui.rootId || !ui.activeFolder) return; // the app was reset meanwhile (tests)
  const folder = ui.activeFolder;
  const reading = ++listReadings;
  let notes = await loadNotes(folder);
  const protection = ui.keyProtection; // see refreshKeyProtection
  // A press may have started while the notes loaded: redraw only once it is over.
  await pressOver();
  if (ui.activeFolder !== folder || !ui.rootId) return; // a newer refresh lists the new notebook
  if (reading < listShown) return; // a later reading is already on screen
  listShown = reading;
  const totalCount = notes.length;
  if (ui.query) notes = searchNotes(notes, ui.query);
  const list = orderNotes(notes);
  const isDraft = ui.isNew && ui.current && !ui.activeBookmarkId && !ui.query;
  if (isDraft) {
    list.unshift({ bookmarkId: DRAFT_ID, title: ui.current.title || 'New note', body: ui.current.body, draft: true });
  }
  ui.notes = list;
  const H = list.filter((n) => !n.draft).map((n) => n.bookmarkId ?? n.id);
  // drop selections whose notes are gone (e.g. after an external refresh)
  const Hset = new Set(H);
  ui.selected = new Set([...ui.selected].filter((h) => Hset.has(h)));
  if (protection) ui.toolbar?.setKeyBackup?.(keyBackupStatus(protection));
  renderNoteList(document.getElementById('note-list'), {
    notes: list,
    query: ui.query,
    totalCount,
    onClearQuery: clearSearch,
    notice: inTrash ? null : keyNotice(list, protection),
    driveEnabled,
    activeHandle: ui.activeBookmarkId ?? ui.activeLocalId ?? (isDraft ? DRAFT_ID : null),
    onOpen: (handle) => { if (handle !== DRAFT_ID) openHandle(handle); },
    onTogglePin: (handle) => togglePin(handle),
    onNew: () => newNote(),
    trashView: inTrash,
    onRestore: (handle) => trashAction('restore', handle),
    onDeleteForever: (handle) => trashAction('deleteForever', handle),
    onEmptyTrash: () => trashAction('empty'),
    selected: ui.selected,
    focusIndex: ui.focus,
    onCardClick: (index, handle, mod) => onCardClick(H, index, handle, mod),
    onMove: (dir, shift) => onMove(H, dir, shift),
    onSelectAll: () => { ui.selected = new Set(H); refreshNoteList(); },
    onClearSelection: () => { ui.selected = new Set(); refreshNoteList(); },
    onOpenFocused: () => { if (H[ui.focus]) openHandle(H[ui.focus]); },
    onBatchDelete: () => batchTrash(),
    onAsk: askPanel ? () => askPanel.open(document.activeElement) : null,
  });
}

// Opening from the list. While a search is on, every note listed is a search result, so
// it opens on the keyword that put it there.
function openHandle(handle) {
  const note = (ui.notes || []).find((n) => (n.bookmarkId ?? n.id) === handle);
  const reveal = String(ui.query || '').trim();
  if (note && note.localOnly) openLocalNote(note.id, { reveal });
  else openBookmark(handle, null, { reveal });
}

async function setSearch(q) {
  ui.selected = new Set(); ui.anchor = null; ui.focus = -1; ui.query = q;
  ui.editor?.clearRevealed?.(); // the open note may be lit up for the old keyword
  await refreshNoteList();
}

async function clearSearch() {
  ui.toolbar?.setQuery?.('');
  await setSearch('');
  // The list just got longer: keep the open note's card in sight within it.
  document.querySelector('#note-list .item.card.active')?.scrollIntoView?.({ block: 'nearest' });
}

function onCardClick(H, index, handle, mod) {
  if (mod.ctrl) {
    if (ui.selected.has(handle)) ui.selected.delete(handle); else ui.selected.add(handle);
    ui.anchor = index; ui.focus = index; refreshNoteList();
  } else if (mod.shift) {
    ui.selected = new Set(rangeHandles(H, ui.anchor ?? index, index));
    ui.focus = index; refreshNoteList();
  } else {
    ui.selected = new Set(); ui.anchor = index; ui.focus = index;
    refreshNoteList();
    openHandle(handle);
  }
}

function onMove(H, dir, shift) {
  if (!H.length) return;
  const start = ui.focus < 0 ? 0 : ui.focus;
  const next = Math.max(0, Math.min(H.length - 1, start + dir));
  if (shift) {
    ui.selected = new Set([...ui.selected, ...rangeHandles(H, ui.anchor ?? start, next)]);
  } else {
    ui.selected = new Set(); ui.anchor = next;
  }
  ui.focus = next;
  refreshNoteList();
  const el = document.querySelector('#note-list .item.focused');
  if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest' });
}

async function batchTrash() {
  if (!ui.selected.size) return;
  const targets = (ui.notes || []).filter((n) => !n.draft && ui.selected.has(n.bookmarkId ?? n.id));
  if (!targets.length) return;
  if (!confirm(`Move ${targets.length} note(s) to Trash?`)) return;
  await trashNotes(targets, ui.trashId);
  for (const t of targets) { askIndex.removeNote(t.id); removeSemantic(t.id); } // trashed notes leave the live corpus (lexical + vector)
  if (ui.current && targets.some((t) => t.id === ui.current.id)) {
    ui.current = null; ui.activeBookmarkId = null; ui.activeLocalId = null; renderCurrentEditor();
  }
  ui.selected = new Set(); ui.anchor = null; ui.focus = -1;
  await refreshPanes();
  toast(`${targets.length} note(s) moved to Trash`);
}

async function trashAction(kind, handle) {
  const items = (ui.notes || []).filter((n) => !n.draft);
  const targets = kind === 'empty' ? items : items.filter((n) => (n.bookmarkId ?? n.id) === handle);
  if (!targets.length) return;
  if (kind === 'restore') { await restoreNotes(targets, ui.rootId); toast('Restored'); }
  else {
    if (kind === 'empty' && !confirm(`Permanently delete ${targets.length} note(s)? This cannot be undone.`)) return;
    if (kind === 'deleteForever' && !confirm('Permanently delete this note? This cannot be undone.')) return;
    await deleteForever(targets);
    for (const t of targets) { askIndex.removeNote(t.id); removeSemantic(t.id); } // purged notes are gone for good (no-op if never indexed, e.g. already in Trash)
    forgetViewStates(targets.map((t) => t.id)); // leave nothing behind for a note deleted forever
    toast(kind === 'empty' ? 'Trash emptied' : 'Deleted');
  }
  if (ui.current && targets.some((t) => t.id === ui.current.id)) {
    ui.current = null; ui.activeBookmarkId = null; ui.activeLocalId = null; renderCurrentEditor();
  }
  await refreshPanes();
}

// Load the open note's current stored content into the editor, replacing the copy
// it was opened with. Only called once the two are known to differ.
// discard: the reader chose this version over the text in the editor (Reload). Loaded on
// its own (the editor held nothing unsaved), the old editor is let go normally.
function adoptRemoteNote(fresh, { discard = false } = {}) {
  ui.current = fresh;
  renderCurrentEditor({ discardEdits: discard });
}

// Reload on the "changed on another device" bar. A save of the local text may already be
// running — the bar stays up until a save lands — and it would then write that text over
// the version the reader just chose. Wait for it, and if it did, store their choice again.
let reloadingId = null;
async function reloadRemoteNote(fresh) {
  reloadingId = fresh.id;
  try {
    adoptRemoteNote(fresh, { discard: true });
    const chosen = ui.editor; // holds the version the reader chose, even if they move on
    // However long it takes: nothing waits on this, and giving up would let that save
    // put back the text the reader just turned down.
    const settled = await settleSaves(fresh.id, { maxWaitMs: Infinity });
    if (settled?.stored) await chosen?.save?.();
  } finally {
    reloadingId = null;
  }
}

// Refreshing the note list re-reads every bookmark, but the OPEN note lives in
// ui.current — a separate copy taken when it was opened. Without this, an edit
// synced in from another device updates the card while the editor keeps showing
// (and, on its next save, writes back) the pre-sync text.
async function reconcileOpenNote() {
  if (!ui.current || !ui.activeBookmarkId || !ui.editor) return; // draft or device-local note: nothing remote to follow
  // A save of the open note is running, and its own bookmark write is what fired this.
  // Look again once it lands, in case a change from elsewhere arrived meanwhile.
  if (ui.session?.pending > 0) { ui.session.reconcileSkipped = true; return; }
  if (reloadingId && reloadingId === ui.current.id) return; // storing the reader's choice
  let fresh;
  try {
    const payload = await bm.payloadAt(ui.activeBookmarkId);
    if (!payload) return; // note gone or no longer a note — the list refresh already handled it
    const stored = await decode(payload);
    if (!ui.current || stored.id !== ui.current.id) return; // a different note occupies this bookmark now (or none is open)
    // payloadAt gives the note only; keep the device-local fields the editor needs
    // (breadcrumb folder, creation fallback). An edit never moves a note — a move
    // fires onMoved and is handled by the list refresh.
    fresh = await resolveNote({ ...stored, bookmarkId: ui.activeBookmarkId, folderId: ui.current.folderId, dateAdded: ui.current.dateAdded });
  } catch {
    return; // unreadable payload / Drive hiccup — leave the editor untouched
  }
  // A Drive-backed note degrades to its short preview when Drive is unreachable
  // (resolveNote's fallback). Adopting that would truncate the editor — wait for a
  // cycle where the real body loads instead.
  if (fresh._driveBody && fresh.hash && contentHash(fresh.body) !== fresh.hash) return;
  if (!ui.current || !ui.editor || fresh.id !== ui.current.id) return; // closed or switched meanwhile
  if (fresh.body === ui.current.body && fresh.title === ui.current.title) return; // already in sync
  // Stored exactly as this editor last loaded or saved it: whatever changed was another
  // note. Comparing with ui.current alone (which holds the unsaved text) raised the
  // "changed on another device" bar whenever any bookmark changed while the reader typed.
  const base = ui.session?.baseline;
  if (base && fresh.body === base.body && fresh.title === base.title) return;
  // This app's own save fires onChanged too. If the editor already shows exactly what
  // is stored, just re-base ui.current — re-rendering would take the caret with it.
  if (fresh.body === ui.editor.getBody() && fresh.title === ui.editor.getTitle()) {
    ui.current = fresh;
    if (ui.session) { // the open editor's next save builds on this copy
      ui.session.note = fresh;
      ui.session.baseline = { title: fresh.title ?? '', body: fresh.body ?? '' };
    }
    return;
  }
  // Unsaved edits here, or a file or drawing on its way in: never discard them. Offer the
  // choice instead.
  if (ui.editor.isDirty?.() || ui.editor.isBusy?.()) {
    ui.editor.notifyRemoteChange?.({ onReload: () => reloadRemoteNote(fresh) });
    return;
  }
  adoptRemoteNote(fresh);
  if (fresh.id === ui.current?.id) markActiveCard(ui.activeBookmarkId);
}

// Keep the note list live: re-render when bookmarks change outside the app's own
// actions — the "Save selection" context menu, another tab, or sync from another
// device. Coalesces bursts without a timer (if a refresh is running, run one more).
let liveRefreshing = false;
let liveRefreshQueued = false;
async function liveRefreshNoteList() {
  if (!ui.rootId) return; // not booted (or reset between tests)
  if (liveRefreshing) { liveRefreshQueued = true; return; }
  liveRefreshing = true;
  try {
    do {
      liveRefreshQueued = false;
      // .catch: a mid-mutation refresh can fail (a folder deleted by sync between the
      // event and the read — or, in tests, a stale pre-reset run). It must neither
      // become an unhandled rejection NOR die while holding the liveRefreshing lock:
      // a queued NEWER refresh still drains on the next pass, which is what actually
      // recovers the list. Same discipline as the index rebuild below.
      await refreshNoteList().catch((e) => console.warn('live refresh failed', e));
      // The list is only half the picture — pull the OPEN note forward too, so a
      // cross-device edit can't sit invisible behind a card that already updated.
      // .catch for the same reason as the refresh above: best-effort, never fatal.
      await reconcileOpenNote().catch((e) => console.warn('open-note reconcile failed', e));
      // Rebuild the ask index on the SAME coalesced cycle as the note-list refresh:
      // a burst of external chrome.bookmarks events (Drive sync, another tab) collapses
      // into ONE rebuild per cycle via the do/while queue below — never one per event.
      // .catch: a rebuild failure here (e.g. a bad note) must not become a NEW
      // unhandled rejection or abort this refresh cycle — best-effort, like
      // bm.healNoteUrls above.
      await rebuildAskIndex().catch((e) => console.warn('ask index rebuild failed', e));
      // Mirror the coalesced rebuild into the vector index when semantic is on: an
      // external burst (Drive sync, another tab, a cross-notebook move/restore)
      // collapses into ONE catch-up per cycle, hash-diff-cheap (moves don't change
      // content → no-op by hash; restores re-add). .catch for the same reason as the
      // lexical rebuild above — a semantic hiccup must not abort this cycle or leak.
      if (semanticEnabled) await syncSemantic().catch((e) => console.warn('semantic rebuild failed', e));
    } while (liveRefreshQueued);
  } finally {
    liveRefreshing = false;
  }
}

const wiredLiveChromes = new WeakSet();
function wireLiveRefresh() {
  const c = typeof chrome !== 'undefined' ? chrome : undefined;
  if (!c || !c.bookmarks || wiredLiveChromes.has(c)) return;
  wiredLiveChromes.add(c);
  c.bookmarks.onCreated?.addListener(liveRefreshNoteList);
  c.bookmarks.onChanged?.addListener(liveRefreshNoteList);
  c.bookmarks.onRemoved?.addListener(liveRefreshNoteList);
  // Restore-from-Trash and cross-notebook moves (in-app drag AND remote sync)
  // fire ONLY onMoved, not onCreated/onChanged/onRemoved. Routing it through the
  // same coalesced liveRefreshNoteList refreshes the note list AND rebuilds the
  // index in one collapsed cycle — for an external move the list refresh is
  // correct (the note really moved); for an in-app move the app already
  // refreshed, so this is an idempotent extra pass (cheap: moves are infrequent
  // and the cycle is coalesced). Safe even for a trash-move: rebuildAskIndex ->
  // loadNotes already filters out Trash, so it can't resurrect a trashed note.
  c.bookmarks.onMoved?.addListener(liveRefreshNoteList);
}

// Reveal a note created by either context-menu command. Selection captures retain the
// non-disruptive list-only behavior. A full-page capture carries openNote:true: flush the
// current editor first, then open the exact captured note instead of merely showing it.
let lastCaptureTargetSig = null;
function syncCaptureTarget(target) {
  const next = target && target.id ? {
    id: target.id,
    title: String(target.title ?? '').replace(/\s+/g, ' ').trim() || 'Untitled',
    bookmarkId: target.bookmarkId || null,
    localOnly: !!target.localOnly,
    folderId: target.folderId || null,
  } : null;
  const sig = next
    ? `${next.id}|${next.title}|${next.bookmarkId || ''}|${next.localOnly ? 1 : 0}|${next.folderId || ''}`
    : '';
  if (sig === lastCaptureTargetSig) return;
  lastCaptureTargetSig = sig;
  writeCaptureTarget(next).catch(() => {});
}

async function clearCaptureTargetIfMatches(noteId) {
  if (!noteId) return;
  const current = await readCaptureTarget();
  if (current?.id === noteId) {
    lastCaptureTargetSig = '';
    await writeCaptureTarget(null);
  }
}

async function applyAppendedCapture(capture) {
  await refreshNoteList();
  if (ui.current?.id === capture.id) {
    const listed = (ui.notes || []).find((note) => note.id === capture.id);
    let fresh = null;
    let nextBookmarkId = ui.activeBookmarkId;
    let nextLocalId = ui.activeLocalId;
    let nextLocalFolderId = ui.activeLocalFolderId;
    if (listed?.localOnly) {
      const backup = await mirror.getBackup(listed.id);
      if (backup?.current) {
        fresh = backup.current;
        nextBookmarkId = null;
        nextLocalId = listed.id;
        nextLocalFolderId = backup.folderId ?? nextLocalFolderId ?? null;
      }
    } else if (listed?.bookmarkId) {
      fresh = await resolveNote(listed);
      nextBookmarkId = listed.bookmarkId;
      nextLocalId = null;
    } else {
      const backup = await mirror.getBackup(capture.id);
      if (backup?.localOnly && backup.current) {
        fresh = backup.current;
        nextBookmarkId = null;
        nextLocalId = capture.id;
        nextLocalFolderId = backup.folderId ?? nextLocalFolderId ?? null;
      } else if (ui.activeBookmarkId) {
        try {
          const payload = await bm.payloadAt(ui.activeBookmarkId);
          if (payload) {
            const decoded = await decode(payload);
            if (decoded?.id === capture.id) {
              fresh = await resolveNote({
                ...decoded,
                bookmarkId: ui.activeBookmarkId,
                folderId: ui.current.folderId,
                dateAdded: ui.current.dateAdded,
              });
            }
          }
        } catch { /* best-effort */ }
      }
    }
    if (fresh && !(fresh._driveBody && fresh.hash && contentHash(fresh.body) !== fresh.hash)
      && ui.current?.id === capture.id
      && (fresh.body !== ui.current.body || fresh.title !== ui.current.title || fresh.hash !== ui.current.hash)) {
      const adopt = () => {
        ui.activeBookmarkId = nextBookmarkId;
        ui.activeLocalId = nextLocalId;
        ui.activeLocalFolderId = nextLocalFolderId;
        adoptRemoteNote(fresh, { discard: true });
      };
      if (ui.editor?.isDirty?.() || ui.editor?.isBusy?.()) {
        ui.editor.notifyRemoteChange?.({ onReload: () => reloadRemoteNote(fresh) });
      } else {
        adopt();
      }
    }
  }
  await rebuildAskIndex().catch(() => {});
  toast(`Appended to “${shortTargetTitle(capture.title || ui.current?.title)}”`);
}

async function revealQuickCapture(capture) {
  if (!ui.rootId || !capture?.id) return; // not booted (or malformed signal)
  if (capture.appended === true) {
    await applyAppendedCapture(capture);
    return;
  }
  const openCapturedNote = capture.openNote === true;

  // Opening another note destroys the current editor and cancels its debounce timer.
  // Await the save first so focusing a capture cannot discard an in-progress edit.
  if (openCapturedNote && ui.current) await ui.editor?.flush?.();

  // A brand-new, not-yet-saved draft derives its CREATION folder from ui.activeFolder at
  // (debounced) save time, so switching to root here would silently file it in All notes
  // instead of the notebook the user is composing in. Don't disrupt an in-progress new
  // note: leave the folder as-is — the existing live-refresh still surfaces the capture,
  // and the user can navigate to root themselves. (Existing notes save in place regardless
  // of activeFolder, so they're unaffected.)
  const draftOpen = ui.isNew && ui.current && !ui.activeBookmarkId && !ui.activeLocalId;
  if (!draftOpen || openCapturedNote) {
    ui.activeFolder = ui.rootId;
    ui.query = '';
    ui.selected = new Set(); ui.anchor = null; ui.focus = -1;
  }
  await refreshPanes();

  if (!openCapturedNote) return;
  const target = (ui.notes || []).find((note) => note.id === capture.id);
  if (!target) throw new Error('The captured note could not be loaded');
  ui.focus = (ui.notes || []).filter((note) => !note.draft).findIndex((note) => note.id === capture.id);
  if (target.localOnly) await openLocalNote(target.id);
  else await openBookmark(target.bookmarkId);
  document.querySelector('#note-list .item.card.active')?.scrollIntoView?.({ block: 'nearest' });
  // A full-page capture lands in the photo editor. It is already saved, so Save swaps
  // the marked-up one into its place, and Cancel asks whether the note is wanted at all.
  const fresh = Date.now() - (Number(capture.at) || 0) < CAPTURE_EDIT_FRESH_MS;
  if (capture.editImage && fresh && ui.current?.id === capture.id) {
    // Not awaited: a screenshot kept in Drive can take a while to fetch, and the
    // capture itself has been delivered either way.
    Promise.resolve(ui.editor?.editImage?.(capture.editImage, {
      // The screenshot is the whole note, so leaving the editor without saving may
      // mean not wanting the capture at all: the editor asks, and offers to delete the
      // note. That button is the question, so the note goes to Trash without a second
      // one — and only while it is still the note that is open.
      onDeleteNote: () => (ui.current?.id === capture.id ? deleteCurrentNote({ ask: false }) : undefined),
    })).catch(() => {});
  }
}

function quickCaptureToken(capture) {
  return capture?.id ? `${capture.id}:${capture.at ?? ''}` : null;
}

async function consumeQuickCapture(capture) {
  const token = quickCaptureToken(capture);
  if (!token || token === lastQuickCaptureToken) return;
  lastQuickCaptureToken = token;
  try {
    await revealQuickCapture(capture);
  } catch (error) {
    // Leave a failed signal stored so the next app boot can retry it.
    if (lastQuickCaptureToken === token) lastQuickCaptureToken = null;
    throw error;
  }
  await countSaveTowardReview(REVIEW_CAPTURE_POINTS);
  // Consume only the value we handled. A newer capture may arrive while the editor
  // is saving, and this older handler must never remove the newer signal.
  try {
    const current = (await chrome.storage.local.get(QUICK_CAPTURE_KEY))[QUICK_CAPTURE_KEY];
    if (quickCaptureToken(current) === token) await chrome.storage.local.remove(QUICK_CAPTURE_KEY);
  } catch { /* one-shot cleanup is best-effort */ }
}

function enqueueQuickCapture(capture) {
  // Preserve arrival order: if two captures complete close together, the newer one
  // must be the final note in focus rather than racing an older editor flush.
  quickCaptureQueue = quickCaptureQueue.catch(() => {}).then(() => consumeQuickCapture(capture));
  return quickCaptureQueue;
}

// Watch for the service worker's one-shot capture signal. Scoped to this key so ordinary
// storage writes and bookmark sync never yank the user's view. Read the stored value too:
// the worker writes it before opening OWL-Note, so a new app tab otherwise misses the
// onChanged event that occurred before its listener existed.
const wiredQuickChromes = new WeakSet();
const wiredFlushChromes = new WeakSet();
function wireFlushListener() {
  const c = typeof chrome !== 'undefined' ? chrome : undefined;
  if (!c?.runtime?.onMessage?.addListener || wiredFlushChromes.has(c)) return;
  wiredFlushChromes.add(c);
  c.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type !== FLUSH_OPEN_NOTE_MESSAGE) return undefined;
    if (!ui.current || ui.current.id !== message.noteId || !ui.editor?.flush) {
      return undefined; // let whichever tab actually holds this note respond
    }
    Promise.resolve(ui.editor.flush())
      .then(() => settleSaves(message.noteId))
      .then(() => sendResponse?.({ flushed: true }), () => sendResponse?.({ flushed: false }));
    return true;
  });
}

async function wireQuickCapture() {
  const c = typeof chrome !== 'undefined' ? chrome : undefined;
  if (!c?.storage?.local) return;
  if (!wiredQuickChromes.has(c)) {
    wiredQuickChromes.add(c);
    c?.storage?.onChanged?.addListener((changes, area) => {
      const value = changes?.[QUICK_CAPTURE_KEY]?.newValue;
      if (area === 'local' && value) {
        enqueueQuickCapture(value).catch((e) => console.warn('quick-capture reveal failed', e));
      }
    });
  }
  try {
    const pending = (await c.storage.local.get(QUICK_CAPTURE_KEY))[QUICK_CAPTURE_KEY];
    if (pending) await enqueueQuickCapture(pending);
  } catch (e) {
    console.warn('quick-capture restore failed', e);
  }
}

async function persistCollapsed() {
  try { await chrome.storage.local.set({ 'owl:collapsed': [...ui.collapsed] }); } catch { /* best-effort */ }
}

async function refreshPanes() {
  ui.notebooks = await bm.listNotebooks(ui.rootId); // cached for the editor breadcrumb (sync path lookup)
  const notebooks = ui.notebooks.filter((nb) => nb.id !== ui.trashId);
  const trashCount = (await loadNotes(ui.trashId)).length;
  renderSidebar(document.getElementById('sidebar'), {
    rootId: ui.rootId,
    notebooks,
    activeId: ui.activeFolder,
    collapsed: ui.collapsed,
    onSelect: async (id) => { ui.selected = new Set(); ui.anchor = null; ui.focus = -1; ui.activeFolder = id; await refreshPanes(); },
    onNewNotebook: async () => {
      const title = prompt('Notebook name?');
      if (!title) return;
      // Create under the selected notebook (a sub-notebook), or at the top level
      // when "All notes (root)" or Trash is selected.
      const parent = (ui.activeFolder && ui.activeFolder !== ui.trashId) ? ui.activeFolder : ui.rootId;
      const id = await bm.createNotebook(parent, title);
      if (parent !== ui.rootId) { expandToReveal(parent); await persistCollapsed(); } // reveal the new child + its ancestors
      ui.activeFolder = id; // select + focus the new notebook immediately
      await refreshPanes();
    },
    onRenameNotebook: (id, current) => renameNotebook(id, current),
    onDeleteNotebook: (id) => deleteNotebook(id),
    onDropNote: async (folderId, draggedHandle) => {
      // Dragging any member of the current multi-selection moves the whole set.
      // A non-selected card keeps the familiar single-note behaviour even when
      // some other cards are selected.
      const handles = ui.selected.has(draggedHandle)
        ? [...ui.selected]
        : [draggedHandle];
      if (folderId === ui.trashId) {
        const target = await readCaptureTarget();
        if (target && (ui.notes || []).some((n) => n.id === target.id && handles.includes(n.bookmarkId ?? n.id))) {
          lastCaptureTargetSig = '';
          await writeCaptureTarget(null);
        }
      }
      for (const handle of handles) {
        await dropNote(handle, folderId);
        followOpenNote(handle, folderId);
      }
      ui.selected = new Set(); ui.anchor = null; ui.focus = -1;
      await refreshPanes();
      toast(handles.length === 1 ? 'Note moved' : `${handles.length} notes moved`);
    },
    onMoveNotebook: async (childId, newParentId) => {
      if (childId === newParentId) return;
      if (isSelfOrDescendant(ui.notebooks, childId, newParentId)) { toast("Can't move a notebook into itself", true); return; }
      await bm.moveNotebook(childId, newParentId);
      if (newParentId !== ui.rootId) { expandToReveal(newParentId); await persistCollapsed(); } // reveal the moved notebook + ancestors
      await refreshPanes();
      refreshEditorIfFolderAffected(childId); // the open note's breadcrumb path may have changed
      toast('Notebook moved');
    },
    onToggleCollapse: async (id) => {
      if (ui.collapsed.has(id)) ui.collapsed.delete(id); else ui.collapsed.add(id);
      await persistCollapsed();
      await refreshPanes();
    },
    trashId: ui.trashId,
    trashCount,
    trashActive: ui.activeFolder === ui.trashId,
    onOpenTrash: async () => { ui.selected = new Set(); ui.anchor = null; ui.focus = -1; ui.activeFolder = ui.trashId; await refreshPanes(); },
  });
  ui.driveEnabled = await isEnabled();
  ui.toolbar = renderToolbar(document.getElementById('toolbar'), {
    query: ui.query,
    onSearch: setSearch,
    onExportNote: () => exportCurrentOwlNote(),
    onExportMarkdown: () => doExportMarkdown(),
    onExportKey: doExportRecoveryKey,
    onImport: (files) => doImportFiles(files),
    onImportKey: (file) => doImportRecoveryKey(file),
    onKeyBackup: () => { keyBackupAction().catch((e) => console.warn('key backup failed', e)); },
    driveEnabled: ui.driveEnabled,
    onToggleDrive: async (checked) => {
      const result = await toggleDriveSync(checked);
      ui.driveEnabled = result;
      ui.editor?.setShareActionVisible?.('drive', result);
      await refreshNoteList(); // refresh note-card sync badges right after toggling
      return result;
    },
    // Ask button only when the drawer is mounted. Pass the focused element (the just-
    // clicked toolbar Ask button) as the opener so the panel returns focus to it on
    // close (a11y — T10/M4.5). The panel falls back to document.activeElement anyway.
    onAsk: askPanel ? () => askPanel.open(document.activeElement) : null,
    onSettings: () => showSettings(),
  });
  await refreshNoteList();
  // Editor is intentionally NOT re-rendered here. It is rendered only by
  // initUI, newNote, openBookmark, and openByHash, so sidebar/search
  // interactions never clobber in-progress edits or steal search focus.
}

// Build the clickable notebook path (root → the note's folder) for the editor breadcrumb.
// The bookmark folder itself keeps its historical "📓 Notes" name, but this crumb
// navigates to the app's aggregate root view, so label the destination "All notes".
function folderPath(folderId) {
  if (folderId === ui.trashId) return [{ id: ui.trashId, title: '🗑 Trash' }];
  const byId = new Map((ui.notebooks || []).map((n) => [n.id, n]));
  const chain = [];
  let cur = folderId;
  while (cur && cur !== ui.rootId && byId.has(cur)) {
    chain.unshift({ id: cur, title: byId.get(cur).title });
    cur = byId.get(cur).parentId;
  }
  chain.unshift({ id: ui.rootId, title: '📓 All notes' });
  return chain;
}

async function navigateToFolder(id) {
  // Guard against a stale breadcrumb crumb pointing at a deleted folder — fall back
  // to root instead of letting chrome.bookmarks throw "Can't find bookmark for id".
  if (id !== ui.rootId && id !== ui.trashId) {
    try { const [n] = await chrome.bookmarks.get(id); if (!n || n.url) id = ui.rootId; } catch { id = ui.rootId; }
  }
  ui.selected = new Set(); ui.anchor = null; ui.focus = -1;
  ui.activeFolder = id;
  await refreshPanes();
}

// Un-collapse a folder and all its ancestors so a child placed there is visible.
function expandToReveal(folderId) {
  const byId = new Map((ui.notebooks || []).map((n) => [n.id, n]));
  let cur = folderId;
  while (cur && cur !== ui.rootId) { ui.collapsed.delete(cur); cur = byId.get(cur)?.parentId; }
}

// Re-render the editor (refreshing its breadcrumb) only when the open note's folder
// chain includes `folderId` — e.g. after that notebook is renamed or re-nested.
function refreshEditorIfFolderAffected(folderId) {
  if (!ui.current) return;
  const openFolder = ui.activeLocalId ? ui.activeLocalFolderId : ui.current.folderId;
  if (openFolder && isSelfOrDescendant(ui.notebooks, folderId, openFolder)) renderCurrentEditor();
}

function renderCurrentEditor(opts = {}) {
  const noteFolderId = ui.activeLocalId
    ? (ui.activeLocalFolderId ?? ui.activeFolder)
    : (ui.current?.folderId ?? ui.activeFolder);
  // Capture where the reader was BEFORE the old editor goes away. This runs on
  // every re-render, not just note switches, so toggling phonetics no longer
  // throws you back to the top of a long note either.
  if (ui.editor && ui.editorNoteId) rememberViewState(ui.editorNoteId, ui.editor.getViewState?.());
  // Cancel the prior editor's pending auto-save. discardEdits: the reader threw its text
  // away (deleted the note, or took another device's version), so nothing may save it.
  if (ui.editor && ui.editor.destroy) ui.editor.destroy({ discard: !!opts.discardEdits });
  // A note switch can bring a script whose table isn't in memory yet — opening a Japanese
  // note with phonetics already on pulls the kana table here.
  syncPhoneticsTables(ui.current ? ui.current.body : '');
  // A note in Trash opens as a reading view: you need to see what it is to choose
  // between Restore and Delete forever, but editing something already deleted (and
  // autosaving it back) would be a trap.
  const inTrash = !!ui.trashId && noteFolderId === ui.trashId;
  // A locked note is ciphertext we cannot read. It MUST be read-only: saving would
  // write the placeholder over the encrypted contents and destroy them for good.
  const isLocked = !!(ui.current && ui.current.locked);
  // A Drive-backed note whose body could not be fetched opens showing its short stored
  // preview. Editing that would save the preview over the whole note.
  const previewOnly = !!ui.current && previewOnlyNotes.has(ui.current);
  // Which note this editor saves into, and where that note is stored. A save can finish
  // after the reader has moved on: clicking "New note" blurs the old editor, and its
  // blur-save resolves after the new editor exists. That save used to read and write the
  // app-wide ui.current / ui.activeBookmarkId, so it pointed the app back at the old
  // note's bookmark and the new note's next autosave overwrote the old note. Each note
  // now has its own session, and only the session still open updates ui.
  //
  // Re-rendering the note already open (a phonetics toggle, say) while one of its saves
  // is still running keeps that session: the save may be creating the note, or moving it
  // between a bookmark and this device, and the new editor must save where it lands.
  const previous = ui.session?.note && ui.session.note.id === ui.current?.id ? ui.session : null;
  const session = !opts.discardEdits && previous?.pending > 0 ? previous : {
    note: ui.current,
    bookmarkId: ui.activeBookmarkId,
    localId: ui.activeLocalId,
    localFolderId: ui.activeLocalFolderId,
    // The notebook the note is filed in (for a new note, the one being viewed).
    folder: ui.activeLocalId
      ? (ui.activeLocalFolderId ?? ui.activeFolder)
      : (ui.current?.folderId ?? previous?.folder ?? ui.activeFolder),
    pending: 0, // saves queued or running
    queue: Promise.resolve(), // they run one at a time, each building on the last
    // The text as this session last loaded or saved it: what a change from elsewhere is
    // measured against (see reconcileOpenNote).
    baseline: { title: ui.current?.title ?? '', body: ui.current?.body ?? '' },
  };
  ui.session = session;
  const isCurrent = () => ui.session === session;
  let editor = null;
  const isOnScreen = () => isCurrent() && (editor === null || ui.editor === editor);
  const canAppendHere = !inTrash && !isLocked && !previewOnly && !ui.isNew && !!ui.current?.id
    && !!(ui.activeBookmarkId || ui.activeLocalId);
  if (canAppendHere) {
    syncCaptureTarget({
      id: ui.current.id,
      title: ui.current.title,
      bookmarkId: ui.activeBookmarkId,
      localOnly: !!ui.activeLocalId,
      folderId: noteFolderId,
    });
  }

  async function saveInto({ title, body, attachments }, { auto = false } = {}) {
    const existing = session.note && (session.bookmarkId || session.localId);
    const note = existing
      ? withUpdatedContent(session.note, { title, body, attachments })
      : createNote({ title, body, attachments });
    // An existing note stays in its own notebook. A new one is filed, on its first save,
    // in the notebook being viewed (never Trash) while it is still the note open.
    const viewed = ui.activeFolder !== ui.trashId ? ui.activeFolder : session.folder;
    const folder = existing || !isCurrent() ? session.folder : viewed;
    const res = await saveNote(note, folder, session.bookmarkId);
    const savedNote = res.note || note;
    session.note = savedNote;
    session.bookmarkId = res.bookmarkId;
    session.localId = res.bookmarkId ? null : savedNote.id;
    session.localFolderId = res.bookmarkId ? null : folder;
    session.folder = folder;
    session.baseline = { title: savedNote.title ?? '', body: savedNote.body ?? '' };
    if (isCurrent()) {
      ui.current = savedNote;
      ui.activeBookmarkId = session.bookmarkId;
      ui.activeLocalId = session.localId;
      ui.activeLocalFolderId = session.localFolderId;
      ui.isNew = false;
      if (!inTrash && !isLocked && !previewOnly) {
        syncCaptureTarget({
          id: savedNote.id,
          title: savedNote.title,
          bookmarkId: session.bookmarkId,
          localOnly: !!session.localId,
          folderId: folder,
        });
      }
    }
    // Keep the ask index in sync with this save. Synchronous in-memory op — do NOT
    // await it. upsertNote replaces the note's stale chunks when its content hash
    // changed (edit), or just refreshes citation meta when only the folder moved.
    askIndex.upsertNote({
      ...savedNote, // id, title, body, hash
      bookmarkId: session.bookmarkId || null,
      folderId: folder,
      localOnly: !!session.localId,
    });
    // Mirror the save into the vector index too, when semantic search is on. Same
    // fire-and-forget, .catch-guarded discipline as the lexical upsert above; hash-
    // diff means an unchanged body (e.g. a folder-only move) re-embeds nothing.
    upsertSemantic(savedNote);
    // [Task E16] Count this successful save toward the one-time review ask. Fire-and-
    // forget (its body is fully .catch-guarded) so it never delays or blocks the save;
    // a cheap in-memory guard stops all counting once the ask has been shown.
    countSaveTowardReview();
    // Auto-saves stay quiet — the editor's inline status confirms them and the size
    // meter already flags oversized notes. Only manual saves pop a toast.
    if (!auto) {
      if (res.driveFailed) toast("Couldn't upload to Google Drive — saved on this device only", true);
      else if (res.status === 'capped') toast('Too large to sync — saved locally only', true);
      else if (res.status === 'synced') toast('Saved — large note synced via Drive');
      else if (res.status === 'warn') toast('Large note — may not sync across devices', true);
      else toast('Saved');
    }
    // Auto-save only needs the list (snippet/title) refreshed, not the whole shell —
    // and nor does a save from an editor no longer on screen, whose full refresh would
    // rebuild the editor the reader is typing in now.
    if (auto || !isOnScreen()) await refreshNoteList();
    else await refreshPanes();
    return savedNote;
  }

  ui.editor = editor = renderEditor(document.getElementById('editor'), {
    readOnly: inTrash || isLocked || previewOnly,
    readOnlyNotice: isLocked
      ? 'Locked — the key for this note is not in this browser. Restore it from Google Drive, or import your recovery key, above the note list.'
      : (inTrash ? 'In Trash — read only. Restore this note to edit it.'
        : (previewOnly ? 'Only the start of this note could be loaded from Google Drive. Reopen it when Drive is reachable to edit it.' : '')),
    title: ui.current ? ui.current.title : '',
    body: ui.current ? ui.current.body : '',
    attachments: ui.current ? (ui.current.attachments || []) : [],
    created: ui.current ? (ui.current.created ?? ui.current.dateAdded) : null,
    updated: ui.current?.updated ?? null,
    recoverAttachments: async ({ body, attachments }) =>
      (await resolveReferencedAttachments({ body, attachments }, { rootId: ui.rootId })).attachments,
    focusTitle: !!opts.focusTitle,
    measure: measureNoteSize,
    onChange: ({ title, body, attachments }) => {
      if (!isOnScreen()) return; // a replaced editor must not write into the note now open
      if (ui.current) { ui.current.title = title; ui.current.body = body; ui.current.attachments = attachments; }
      titleNoteTab();
      // A note is usually empty when it opens, so typing is where its script first shows.
      // No-op once the tables it needs are in memory.
      syncPhoneticsTables(body);
      // Keep the Ask drawer's context chip label in sync with TITLE edits too —
      // manual typing or the ✨ suggest-title fill (user-reported: chip kept the old
      // title). Cheap: rebuilds one small pill row; per-note dismissal survives
      // same-note refreshes by design.
      askPanel?.refreshChip?.();
    },
    onSave: (content, options) => {
      // Reopening this note, deleting it, or syncing it to Drive waits for this save
      // (see settleSaves). Keyed by the note as it was when the save was asked for.
      const key = session.note?.id;
      // Queued behind another save — a slow Drive upload, say: keep this text on the
      // device meanwhile, so closing the tab or a crash before its turn does not lose it.
      // (Device-local notes only: a bookmarked note reopens from its bookmark, never from
      // this copy, and one deleted elsewhere must not be left behind in it.)
      if (session.pending > 0 && session.note && session.localId) {
        const early = withUpdatedContent(session.note, content);
        void mirror.getBackup(early.id)
          .then((entry) => (entry?.localOnly ? mirror.saveBackup(early) : null))
          .catch(() => {});
      }
      session.pending += 1;
      const run = session.queue.then(() => saveInto(content, options));
      session.queue = run.catch(() => {});
      // Resolves to where the note now is and what it holds (null if the save failed), so
      // that reopening it can show exactly that.
      const stored = () => ({ note: session.note, bookmarkId: session.bookmarkId, localId: session.localId });
      const done = run.then(stored, () => null).then((result) => {
        session.pending -= 1;
        if (key && savesInFlight.get(key) === done) savesInFlight.delete(key);
        if (session.pending === 0 && session.reconcileSkipped) {
          session.reconcileSkipped = false;
          if (ui.session === session) void reconcileOpenNote().catch((e) => console.warn('open-note reconcile failed', e));
        }
        return result;
      });
      if (key) savesInFlight.set(key, done);
      return run;
    },
    onDelete: ui.current ? () => deleteCurrentNote() : null,
    breadcrumb: ui.current ? folderPath(noteFolderId) : [],
    onNavigate: (id) => navigateToFolder(id),
    // ✨ Suggest title: the on-device model PROPOSES a title into the field. It
    // returns null for both an empty note and an unavailable/failed model — one
    // shared toast per case is fine in v1; the editor leaves the field untouched.
    onSuggestTitle: async (body) => {
      if (!body || !body.trim()) { toast('Nothing to title yet', true); return null; }
      const title = await suggestTitle(body).catch(() => null);
      if (title === null) toast("On-device AI isn't available — enable it in the Ask panel", true);
      return title;
    },
    // `segment` is null until a table is in memory, which is what makes the editor render
    // plain text during the download instead of half-annotating.
    // A tab that already shows just this note has nowhere further to send it.
    onOpenInTab: ui.current && !noteTabId() ? openInNewTab : null,
    phonetics: {
      enabled: ui.phonetics,
      busy: ui.phoneticsBusy,
      segmenter: () => phoneticsSegmenter(ui.current ? ui.current.body : ''),
      practiceSegmenter,
      ensurePracticeLanguage: loadPracticeTable,
      readingOf: (word) => readEnglish(ui.phoneticsTables.en, word),
      onToggle: togglePhonetics,
    },
    previewZoom: { value: ui.previewZoom, onChange: savePreviewZoom },
    shareActions: [
      { id: 'pdf', label: 'Share with PDF', run: shareNoteWithPdf },
      { id: 'drive', label: 'Create Drive share link', hidden: !ui.driveEnabled, run: createDriveShareLink },
    ],
  });
  // A brand-new draft has nowhere to return to, and a locked note shows a
  // placeholder whose offsets mean nothing.
  ui.editorNoteId = (ui.current && !ui.isNew && !ui.current.locked) ? ui.current.id : null;
  titleNoteTab();
  // A locked note's body is a placeholder, so there is nothing worth packaging.
  ui.toolbar?.setNoteExportEnabled?.(!!ui.current && !ui.current.locked);
  if (ui.editorNoteId && viewStates) ui.editor.restoreViewState?.(viewStates[ui.editorNoteId]);
  if (opts.reveal) ui.editor.revealKeyword?.(opts.reveal); // after the restore, which it overrides

  // Every note open/close/switch funnels through this function, so this one call
  // keeps the Ask drawer's context chip following the open note live (not just at
  // drawer-open/ask time). Safe when the panel doesn't exist (test harnesses).
  askPanel?.refreshChip?.();
}

// A Delete still waiting for its note's save: pressing Delete again (nothing seems to
// happen while it waits) must not ask twice.
let deleting = false;
// `ask: false` when the person has already been asked where they clicked.
async function deleteCurrentNote({ ask = true } = {}) {
  if (!ui.current || deleting) return;
  deleting = true;
  try {
    await deleteOpenNote({ ask });
  } finally {
    deleting = false;
  }
}

async function deleteOpenNote({ ask = true } = {}) {
  // Clicking Delete blurred the editor, which started a save. Let it land first: a note
  // trashed mid-save was filed straight back by that save, and a new note "discarded"
  // while its first save ran was created by it anyway.
  const session = ui.session;
  // Its own card may have been clicked meanwhile, reopening it in a new editor: that is
  // still the note being deleted. Only another note means the reader moved on.
  const stillThisNote = () => !!ui.current && (ui.session === session || ui.current.id === session?.note?.id);
  await settleSaves(session?.note?.id, stillSaving(stillThisNote));
  if (!stillThisNote()) return;
  const saved = ui.activeBookmarkId || ui.activeLocalId;
  if (saved) {
    if (ask && !confirm('Move this note to Trash?')) return;
    await trashNotes([{
      id: ui.current.id,
      bookmarkId: ui.activeBookmarkId || null,
      folderId: ui.activeLocalId ? (ui.activeLocalFolderId ?? ui.activeFolder) : ui.activeFolder,
      localOnly: !!ui.activeLocalId,
    }], ui.trashId);
    askIndex.removeNote(ui.current.id); removeSemantic(ui.current.id); // note left the live corpus (lexical + vector)
  } else if (ask && !confirm('Discard this unsaved note?')) {
    return;
  }
  const deletedId = ui.current.id;
  ui.current = null;
  ui.activeBookmarkId = null;
  ui.activeLocalId = null;
  if (saved) clearCaptureTargetIfMatches(deletedId).catch(() => {});
  // Nothing still pending in the old editor — an image that finishes loading, say — may
  // save the note again: that would create a discarded draft or pull a note out of Trash.
  renderCurrentEditor({ discardEdits: true });
  await refreshPanes();
  toast(saved ? 'Moved to Trash' : 'Discarded');
}

async function renameNotebook(id, current) {
  const title = prompt('Rename notebook', current ?? '');
  if (title == null) return; // cancelled
  const trimmed = title.trim();
  if (!trimmed || trimmed === current) return; // empty or unchanged — nothing to do
  await bm.renameFolder(id, trimmed);
  await refreshPanes();
  refreshEditorIfFolderAffected(id); // update the open note's breadcrumb if it shows this notebook
  toast('Notebook renamed');
}

export async function deleteNotebook(id) {
  const hasSubs = (ui.notebooks || []).some((nb) => nb.id !== id && isSelfOrDescendant(ui.notebooks, id, nb.id));
  const msg = hasSubs
    ? 'Delete this notebook and its sub-notebooks? Their notes are moved to Trash (restorable).'
    : 'Delete this notebook? Its notes are moved to Trash (restorable).';
  if (!confirm(msg)) return;

  // Move the subtree's notes to Trash (recoverable) rather than hard-deleting — same as deleting
  // a note directly. Their Drive files are cleaned later, at Delete forever (ref-counted).
  const subtree = new Set((ui.notebooks || []).filter((nb) => isSelfOrDescendant(ui.notebooks, id, nb.id)).map((nb) => nb.id));
  subtree.add(id);
  const targets = [];
  for (const n of await bm.allNotes(id)) {
    // bm.deleteFolder() below is a removeTree: any note NOT moved to Trash first is destroyed
    // outright, with no recovery path. A note whose key has not reached this device yet is
    // unreadable but completely intact — skipping it here would hard-delete a healthy note.
    // Refuse the whole operation; it succeeds normally once the key lands.
    try { targets.push({ id: (await decode(n.payload)).id, bookmarkId: n.bookmarkId, folderId: n.folderId }); }
    catch (err) {
      if (isMissingKeyError(err)) {
        toast('Can’t delete this notebook yet — some notes are still waiting for their encryption key');
        return;
      }
      /* genuinely malformed payload — skip it as before */
    }
  }
  for (const ln of await mirror.allLocalOnly()) {
    if (subtree.has(ln.folderId)) targets.push({ id: ln.id, bookmarkId: null, folderId: ln.folderId, localOnly: true });
  }
  const movedBookmarks = new Set(targets.filter((t) => t.bookmarkId).map((t) => t.bookmarkId));
  await trashNotes(targets, ui.trashId);
  for (const t of targets) { askIndex.removeNote(t.id); removeSemantic(t.id); } // the whole subtree's notes left the live corpus (lexical + vector)

  // The subtree now holds only empty folders — remove them. (Computed while ui.notebooks
  // still reflects the old tree.)
  const openFolder = ui.activeLocalId ? ui.activeLocalFolderId : (ui.current && ui.current.folderId);
  const openNoteMoved = (ui.activeBookmarkId && movedBookmarks.has(ui.activeBookmarkId))
    || (openFolder && (openFolder === id || isSelfOrDescendant(ui.notebooks, id, openFolder)));
  const activeInSubtree = ui.activeFolder === id || (ui.activeFolder && isSelfOrDescendant(ui.notebooks, id, ui.activeFolder));
  await bm.deleteFolder(id);
  if (activeInSubtree) ui.activeFolder = ui.rootId;
  if (openNoteMoved) {
    ui.current = null;
    ui.activeBookmarkId = null;
    ui.activeLocalId = null;
    ui.activeLocalFolderId = null;
    renderCurrentEditor();
  }
  await refreshPanes();
  toast('Notebook deleted — notes moved to Trash');
}

function newNote() {
  openTicket += 1; // an open still waiting on a save gives way to this
  ui.current = createNote({ title: 'New note', body: '' });
  ui.activeBookmarkId = null;
  ui.activeLocalId = null;
  ui.isNew = true;
  renderCurrentEditor({ focusTitle: true });
  refreshNoteList();
}

async function openLocalNote(id, { reveal } = {}) {
  const ticket = ++openTicket;
  markActiveCard(id); // before any wait, so the click feels answered
  const settled = await settleSaves(id, stillSaving(() => ticket === openTicket));
  if (settled) {
    if (ticket !== openTicket) return; // another note was asked for meanwhile
    // That save may have moved it back into bookmarks (it shrank under the cap).
    const { stored } = settled;
    if (stored?.bookmarkId) { await openBookmark(stored.bookmarkId, { ...stored.note, bookmarkId: stored.bookmarkId }, { reveal }); return; }
  }
  const backup = await mirror.getBackup(id);
  if (!backup || !backup.current || ticket !== openTicket) return;
  // Moved into a bookmark since the list was drawn: opened as device-local, its next save
  // would make a second bookmark. Open the bookmark instead.
  if (!backup.localOnly) {
    if (!(ui.notes || []).some((n) => n.id === id && n.bookmarkId)) await refreshNoteList();
    if (ticket !== openTicket) return; // another note was asked for meanwhile
    const listed = (ui.notes || []).find((n) => n.id === id && n.bookmarkId);
    if (listed) { await openBookmark(listed.bookmarkId, null, { reveal }); return; }
  }
  markActiveCard(id); // ahead of renderCurrentEditor, which is the slow part here
  ui.current = backup.current;
  ui.activeBookmarkId = null;
  ui.activeLocalId = id;
  ui.activeLocalFolderId = backup.folderId ?? null;
  ui.isNew = false;
  renderCurrentEditor({ reveal });
  await refreshNoteList();
}

// Resolve a (possibly Drive-backed) note to its full body. For a stub, prefer the local
// mirror when it holds the same content (origin device — no fetch), else pull the full
// payload from Drive. Falls back to the preview if Drive is unreachable, so it still opens.
// Notes opened showing only their stored preview because Drive could not be reached (see
// resolveNote). Kept beside the note object rather than on it, so the mark can never be
// written into a saved payload, and rather than on ui, so a background resolve of the same
// note (reconcileOpenNote) can neither lock a fully loaded editor nor unlock this one.
const previewOnlyNotes = new WeakSet();

async function resolveNote(n) {
  if (!n || !n._driveBody) return n;
  const backup = await mirror.getBackup(n.id);
  if (backup && backup.current && backup.current.body !== undefined && backup.current.hash === n.hash) {
    return { ...backup.current, _driveBody: n._driveBody, bookmarkId: n.bookmarkId, folderId: n.folderId };
  }
  try {
    const full = await decode(await noteDrive.loadNoteBody(n._driveBody));
    return { ...full, _driveBody: n._driveBody, bookmarkId: n.bookmarkId, folderId: n.folderId, dateAdded: n.dateAdded };
  } catch {
    const preview = { ...n, body: n.preview || '' }; // Drive unavailable — open with the preview
    previewOnlyNotes.add(preview);
    return preview;
  }
}

// Move the selection outline NOW, on the click, rather than after the note has been
// fetched and rendered. openBookmark previously updated it last, behind an await that
// can be a Drive round-trip and a full markdown render: measured on a 400-row note,
// the new content appeared at 82ms and the border caught up at 200ms, so the outline
// visibly trailed the note it pointed at. refreshNoteList still repaints
// authoritatively a moment later; this only closes the gap the eye notices.
function markActiveCard(handle) {
  const list = typeof document !== 'undefined' && document.getElementById('note-list');
  if (!list) return;
  const want = handle == null ? null : String(handle);
  for (const card of list.querySelectorAll('.item.card')) {
    card.classList.toggle('active', want !== null && card.dataset.handle === want);
  }
}

// known: the note itself, when the caller already has it rather than a list entry.
async function openBookmark(bookmarkId, known = null, { reveal } = {}) {
  let found = known || (ui.notes || []).find((n) => n.bookmarkId === bookmarkId);
  if (!found) return;
  markActiveCard(bookmarkId); // before the await, so the click feels answered
  const ticket = ++openTicket;
  const settled = await settleSaves(found.id, stillSaving(() => ticket === openTicket));
  if (settled) {
    if (ticket !== openTicket) return; // another note was asked for meanwhile
    // Open what that save stored, not the list's older copy (which a search, or another
    // notebook selected meanwhile, may no longer even show). A note that outgrew
    // bookmarks during it lives on as a device-local copy.
    const { stored } = settled;
    if (stored?.localId) { await openLocalNote(stored.localId, { reveal }); return; }
    if (stored?.note && stored.bookmarkId) {
      // Its content from the save; where it lives from the list, which follows a move
      // (a drag onto another notebook) made while the save ran.
      found = {
        ...found,
        ...stored.note,
        bookmarkId: stored.bookmarkId,
        folderId: found.folderId ?? stored.note.folderId,
        dateAdded: found.dateAdded ?? stored.note.dateAdded,
      };
      // Where its body lives on Drive is the save's to say: if it shrank back into its
      // bookmark, the list's older pointer names a file that save just deleted.
      if (!stored.note._driveBody) delete found._driveBody;
      bookmarkId = stored.bookmarkId;
    }
  }
  const resolved = await resolveNote(found); // may wait on Drive
  if (ticket !== openTicket) return; // another note was asked for meanwhile
  ui.current = resolved;
  ui.activeBookmarkId = bookmarkId;
  ui.activeLocalId = null;
  ui.isNew = false;
  renderCurrentEditor({ reveal });
  await refreshNoteList();
}

// On a plain launch (no note id in the URL hash) open the latest note so the editor
// isn't blank. ui.notes is already loaded and ordered (pinned/newest-first) by refreshPanes.
async function openLatestNote() {
  const top = (ui.notes || []).find((n) => !n.draft);
  if (!top) return; // empty folder — leave the blank new-note editor
  if (top.localOnly) await openLocalNote(top.id);
  else await openBookmark(top.bookmarkId);
}

export async function togglePin(handle) {
  const note = (ui.notes || []).find((n) => (n.bookmarkId ?? n.id) === handle);
  // The locked card contains an explanatory placeholder plus the still-encrypted
  // envelope. Re-encoding it would replace the only normally-readable path to the
  // real note. The UI hides Pin as well; this guard protects stale/keyboard calls.
  if (!note || note.locked) return;
  // Strip device-local UI fields so they are not baked into the synced note payload;
  // loadNotes re-attaches bookmarkId/folderId on read.
  // localOnlyBackups strips attachment data URIs, so read the full copy before saving a pin.
  let full = note.localOnly ? ((await mirror.getBackup(note.id))?.current || note) : note;
  if (note._driveBody) {
    full = await resolveNote(note);
    if (previewOnlyNotes.has(full)) {
      toast("Can't pin this note right now — its full text is in Google Drive and could not be loaded", true);
      return;
    }
  }
  const { bookmarkId, folderId, localOnly, draft, preview, dateAdded, ...clean } = { ...note, ...full };
  const updated = withPinned(clean, !note.pinned);
  const folder = folderId ?? ui.activeFolder;
  const res = await saveNote(updated, folder, bookmarkId ?? undefined);
  if (res.driveFailed) toast("Couldn't upload to Google Drive — saved on this device only", true);
  else if (res.status === 'capped') toast('Too large to sync — saved locally only', true);
  if (ui.current && ui.current.id === note.id) ui.current.pinned = updated.pinned;
  await refreshNoteList();
}

export async function openByHash() {
  const payload = location.hash.replace(/^#/, '');
  if (!payload) return;
  const ticket = ++openTicket; // an open still waiting on a save gives way to this one
  try {
    let note;
    try {
      note = await decode(payload);
    } catch (err) {
      const env = isMissingKeyError(err) && err.envelope;
      if (!env) throw err;
      // A direct bookmark click must open THIS locked note. Falling through left
      // ui.current empty, after which boot opened an unrelated latest note and made
      // the requested bookmark appear to have vanished.
      note = { ...env, locked: true };
    }
    // The decoded payload carries no folderId/bookmarkId. Resolve them from the real
    // bookmark so the breadcrumb shows the right path and edits update it (not duplicate it).
    let match = null;
    try { match = (await bm.allNotes(ui.rootId)).find((r) => r.payload === payload); } catch { /* tree read failed */ }
    const matched = match ? { ...note, folderId: match.folderId, bookmarkId: match.bookmarkId } : note;
    const resolved = note.locked ? matched : await resolveNote(matched);
    if (ticket !== openTicket) return; // another note was asked for meanwhile
    ui.current = resolved;
    ui.activeBookmarkId = match ? match.bookmarkId : null;
    ui.activeLocalId = null;
    ui.isNew = false; // an opened note is not a new-note draft
    renderCurrentEditor();
    await refreshNoteList();
  } catch { /* not a valid note payload */ }
}

// The keys alone. There used to be a whole-notes JSON backup here, and it was
// dangerous: it collected notes from the LOCAL MIRROR, which only holds what this
// device saved itself, so every note synced in from another device was silently
// missing from a file people reasonably treated as a complete restore. The Markdown
// export reads the bookmark tree and is complete, so that is the note backup now,
// and this carries the one thing a .zip cannot.
async function doExportRecoveryKey() {
  const ring = await exportKeyring();
  if (!ring || !Object.keys(ring.keys || {}).length) {
    toast('No encryption keys on this device yet', true);
    return;
  }
  // Wrapped under `keyring` so the existing JSON import path restores it unchanged.
  const blob = new Blob([JSON.stringify({ version: 1, keyring: ring }, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'owl-note-recovery-key.json';
  a.click();
  URL.revokeObjectURL(a.href);
  toast('Recovery key saved — keep this file private');
  // Which keys that file holds, so the backup banner goes until a key appears that it lacks.
  try { await chrome.storage.local.set({ [KEY_FILE_IDS]: Object.keys(ring.keys) }); } catch { /* best-effort */ }
  ui.keyBackupNoticeForced = false;
  await refreshKeyProtection();
  if (ui.rootId) await refreshNoteList();
}

function downloadBlob(blob, filename) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}

// Called from the toolbar's Export menu, which has no snapshot of its own. Uses the
// editor's live content (unsaved edits included) exactly as the Share entry did.
function exportCurrentOwlNote() {
  if (!ui.current || ui.current.locked) return;
  // A Drive-backed note whose body could not be fetched opens showing its stored
  // preview. Packaging that would write a truncated note into a file labelled as a
  // backup — the same silent under-export the JSON backup was just removed for.
  if (previewOnlyNotes.has(ui.current)) {
    toast("Can't back up this note — its full text is in Drive and could not be loaded", true);
    return;
  }
  const snapshot = ui.editor?.getSnapshot?.()
    ?? { title: ui.current.title, body: ui.current.body, attachments: ui.current.attachments || [] };
  const notebook = (ui.notebooks || []).find((nb) => nb.id === (ui.current.folderId ?? ui.activeFolder));
  snapshot.notebook = notebook && notebook.id !== ui.rootId ? notebook.title : undefined;
  return exportSharedOwlNote(snapshot);
}

async function exportSharedOwlNote(snapshot) {
  try {
    toast('Creating .owl-note package…');
    const blob = await buildOwlNotePackage({ ...ui.current, ...snapshot }, getBytes);
    downloadBlob(blob, owlNoteFilename(snapshot.title));
    toast('Editable .owl-note copy exported');
  } catch (error) {
    console.warn('OWL-Note package export failed:', error);
    toast("Couldn't export this note — an attachment may be unavailable", true);
  }
}

async function pdfForSnapshot(snapshot) {
  updatePdfProgress({ percent: 0, label: 'Creating PDF…' });
  try {
    return await buildNotePdf(
      { ...ui.current, ...snapshot },
      { onProgress: ({ percent }) => updatePdfProgress({ percent, label: 'Creating PDF…' }) },
    );
  } catch (error) {
    hidePdfProgress();
    throw error;
  }
}

async function createDriveShareLink(snapshot) {
  try {
    if (!(await isEnabled())) {
      ui.driveEnabled = false;
      ui.editor?.setShareActionVisible?.('drive', false);
      toast('Enable Drive sync to create a Drive share link', true);
      return;
    }
    const confirmed = window.confirm(
      'Create a public read-only PDF link?\n\n'
      + 'A PDF copy of this note will be stored in your Google Drive. Anyone '
      + 'who receives the link can view it until you revoke access or delete the file in Drive.',
    );
    if (!confirmed) return;
    const blob = await pdfForSnapshot(snapshot);
    updatePdfProgress({ percent: null, label: 'Uploading PDF to Drive…' });
    const bytes = await verifiedPdfBytes(blob);
    const hash = `share-${SparkMD5.ArrayBuffer.hash(bytes.buffer)}`;
    let fileId = await driveClient.findByHash(hash);
    if (!fileId) {
      fileId = await driveClient.uploadFile({
        name: notePdfFilename(snapshot.title),
        mime: 'application/pdf',
        bytes,
        hash,
      });
    }
    const link = await driveClient.createPublicShareLink(fileId);
    showShareLinkDialog(link);
    hidePdfProgress();
    toast('Read-only Drive share link created');
  } catch (error) {
    hidePdfProgress();
    console.warn('Drive share failed:', error);
    toast("Couldn't create the Drive share link", true);
  }
}

async function shareNoteWithPdf(snapshot) {
  try {
    const blob = await pdfForSnapshot(snapshot);
    const file = await verifiedPdfFile(blob, notePdfFilename(snapshot.title));
    showPdfShareDialog({
      file,
      title: snapshot.title,
      download: (readyFile) => downloadBlob(readyFile, readyFile.name),
      onShared: () => toast('PDF shared'),
    });
    hidePdfProgress();
  } catch (error) {
    hidePdfProgress();
    console.warn('PDF share failed:', error);
    toast("Couldn't create the PDF", true);
  }
}

// Gather every saved note from the bookmark tree, decode it, and build the
// per-note markdown file list. Pure of DOM/download concerns so it is testable.
export async function collectExportEntries(root, fetchDriveBody = noteDrive.loadNoteBody) {
  const trashId = await ensureTrash(root);
  const folders = (await bm.listNotebooks(root)).filter((f) => f.id !== trashId);
  const raw = (await bm.allNotes(root)).filter((r) => r.folderId !== trashId);
  const notes = [];
  let skipped = 0;
  const seen = new Set();
  for (const r of raw) {
    try {
      let n = await decode(r.payload);
      // A Drive-offloaded note's bookmark is a body-less metadata stub. Hydrate it —
      // local mirror first (origin device, no fetch), else the Drive body — or the
      // export writes an empty .md that a later import silently skips, losing the
      // note across an export → import round-trip. If neither source is reachable,
      // the throw lands in the catch below: skipped, never exported empty.
      if (n && n._driveBody) {
        const backup = await mirror.getBackup(n.id);
        if (backup && backup.current && backup.current.body !== undefined && backup.current.hash === n.hash) n = backup.current;
        else n = await decode(await fetchDriveBody(n._driveBody));
      }
      // Async inlining: offloaded attachments (driveFileId, no dataUri) resolve via the
      // local byte cache or Drive; unresolvable refs stay as-is instead of corrupting.
      notes.push({ id: n.id, title: n.title, body: await inlineImagesAsync(n.body, n.attachments, getBytes), folderId: r.folderId });
      if (n.id) seen.add(n.id);
    } catch {
      skipped += 1; // unreadable payload or unreachable Drive body — leave it out rather than abort the export
    }
  }
  // Device-local notes (e.g. image notes too large to be bookmarks) have no
  // bookmark, so include them from the mirror — images inlined so each exported
  // .md stays self-contained.
  for (const ln of await mirror.allLocalOnly()) {
    if (ln && ln.id && !seen.has(ln.id) && ln.folderId !== trashId) {
      notes.push({ id: ln.id, title: ln.title, body: await inlineImagesAsync(ln.body, ln.attachments, getBytes), folderId: ln.folderId });
      seen.add(ln.id);
    }
  }
  return { entries: buildMarkdownExport(notes, folders, root), skipped, count: notes.length };
}

async function doExportMarkdown() {
  const root = ui.rootId ?? (await bm.ensureRoot());
  const { entries, skipped, count } = await collectExportEntries(root);
  if (!count) { toast('No notes to export'); return; }
  const files = entries.map((e) => ({ path: e.path, data: new TextEncoder().encode(e.text) }));
  const blob = await zipFiles(files);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'owl-note-export.zip';
  a.click();
  URL.revokeObjectURL(a.href);
  toast(skipped ? `Exported ${count} notes — ${skipped} skipped (locked or unreachable)` : `Exported ${count} notes`, skipped > 0);
}

// --- Markdown / JSON import ----------------------------------------------

async function buildIdMap(root) {
  const map = new Map();
  for (const r of await bm.allNotes(root)) {
    try {
      const n = await decode(r.payload);
      if (n && n.id) map.set(n.id, { bookmarkId: r.bookmarkId, folderId: r.folderId });
    } catch { /* undecodable note — can't dedup against it */ }
  }
  return map;
}

async function findOrCreateNotebook(parentId, name, cache) {
  const key = `${parentId} ${name}`;
  if (cache.has(key)) return cache.get(key);
  const children = await chrome.bookmarks.getChildren(parentId);
  const existing = children.find((c) => !c.url && c.title === name);
  const id = existing ? existing.id : await bm.createNotebook(parentId, name);
  cache.set(key, id);
  return id;
}

async function folderForZipDir(dir, root, cache) {
  const segments = String(dir || '').split(/[\\/]+/).filter((s) => s && s !== '.' && s !== '..');
  if (segments.length === 0 || segments[0] === 'Inbox') return root;
  let parent = root;
  for (const rawSeg of segments) {
    const seg = parent === root && rawSeg === '🗑 Trash' ? 'Imported Trash' : rawSeg;
    parent = await findOrCreateNotebook(parent, seg, cache);
  }
  return parent;
}

function importedTimestamp(value) {
  if (value == null || value === '') return null;
  const timestamp = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

async function importOne({ id, title, body, attachments, created, updated }, targetFolderId, ctx) {
  const { idMap, tally } = ctx;
  // Imported ids are untrusted. Strip angle brackets so a crafted id can never forge
  // the <<<NOTE c:...>>> sentinel the Ask prompt wraps chunks in — the chunk id
  // round-trips as a citation key, so it must be sanitized here at ingestion (a fixed
  // choke point for every import format), not in the prompt where it can't be altered.
  const safeId = typeof id === 'string' ? id.replace(/[<>]/g, '') : id;
  const existing = safeId ? idMap.get(safeId) : undefined;
  const now = Date.now();
  const createdAt = importedTimestamp(created) ?? now;
  const updatedAt = importedTimestamp(updated) ?? createdAt;
  const note = {
    id: safeId || crypto.randomUUID(),
    title,
    body,
    attachments: attachments || [],
    created: createdAt,
    updated: updatedAt,
    version: 1,
    hash: contentHash(body),
  };
  const res = await saveNote(note, targetFolderId, existing ? existing.bookmarkId : undefined);
  ctx.touched.add(targetFolderId); // remember where notes landed, to reveal it after import
  if (existing) tally.updated += 1;
  // Only record a real bookmark for dedup; a capped note has no bookmark (bookmarkId null).
  else { tally.created += 1; if (res.bookmarkId) idMap.set(note.id, { bookmarkId: res.bookmarkId, folderId: targetFolderId }); }
  if (res.status === 'capped') tally.tooLarge += 1;
}

const basename = (p) => p.replace(/^.*[\\/]/, '');
const dirname = (p) => { const n = String(p || '').replaceAll('\\', '/'); const i = n.lastIndexOf('/'); return i < 0 ? '' : n.slice(0, i); };
const enexStem = (p) => basename(p).replace(/\.enex$/i, '');
const docxStem = (p) => basename(p).replace(/\.docx$/i, '');

// Downscale large inline images, then move them into attachments leaving short
// owl-img refs in the body, so the editable body never carries a wall of base64.
async function prepareImport(body, attachments = []) {
  return extractImages(await downscaleImagesInBody(body), attachments);
}

async function importMarkdown(text, path, fromZip, ctx) {
  const { meta, title, body } = parseMarkdownNote(text, basename(path));
  if (!body.trim()) { ctx.tally.skipped += 1; return; }
  const folder = fromZip
    ? await folderForZipDir(dirname(path), ctx.root, ctx.nbCache)
    : (meta.notebook ? await findOrCreateNotebook(ctx.root, String(meta.notebook), ctx.nbCache) : ctx.root);
  const prepared = await prepareImport(body);
  await importOne({ id: meta.id, title, body: prepared.body, attachments: prepared.attachments }, folder, ctx);
}

// Import .zip / .md / .json files. Pure of DOM/toast concerns so it is testable.
// Progress: each file is one unit of work; parsing a container (.zip/.enex/.json)
// grows the total by its inner note count. onProgress (optional) receives monotonic
// {done, total} ticks and always ends with done === total, even on unreadable files.
export async function importFiles(files, onProgress) {
  const root = ui.rootId ?? (await bm.ensureRoot());
  const progress = { done: 0, total: files.length };
  const report = () => { if (onProgress) onProgress({ ...progress }); };
  report();

  // JSON backups may carry keys for bookmarks already in the shared tree. Parse
  // and restore every keyring before buildIdMap: otherwise those bookmarks are
  // still undecodable during deduplication and importing their plaintext backup
  // creates a second copy. Cache the parse result so every file is read once.
  const parsedJson = new Map();
  let keysRestored = 0;
  for (const file of files) {
    const name = String(file && file.name || '').toLowerCase();
    if (!name.endsWith('.json')) continue;
    try {
      const data = JSON.parse(await file.text());
      parsedJson.set(file, { data });
      if (data.keyring) {
        // Counted so the summary can say so: a recovery-key file carries no notes,
        // and reporting only "0 new, 0 updated" would read as nothing having happened.
        try { keysRestored += await importKeyring(data.keyring); } catch { /* keys are a bonus; continue with the normal note import */ }
      }
    } catch (error) {
      parsedJson.set(file, { error });
    }
  }

  const ctx = { root, idMap: await buildIdMap(root), nbCache: new Map(), tally: { created: 0, updated: 0, skipped: 0, tooLarge: 0, keys: 0 }, touched: new Set() };
  for (const file of files) {
    const name = (file.name || '').toLowerCase();
    let pending = 1; // this file's unfinished units: its own parse + discovered notes
    const discover = (n) => { progress.total += n; pending += n; report(); };
    const step = () => { progress.done += 1; pending -= 1; report(); };
    try {
      if (name.endsWith('.owl-note')) {
        const imported = await parseOwlNotePackage(new Uint8Array(await file.arrayBuffer()));
        // A package carrying its id is a backup of that note: restore it in place.
        // Packages written before the format carried one still import as a fresh
        // copy, which is exactly what they were. The notebook is honoured too, so a
        // restored note lands back where it lived rather than at the root.
        const targetFolder = imported.notebook
          ? await findOrCreateNotebook(root, imported.notebook, ctx.nbCache)
          : root;
        await importOne(imported, targetFolder, ctx);
        step();
      } else if (name.endsWith('.zip')) {
        const entries = (await unzip(new Uint8Array(await file.arrayBuffer())))
          .filter((e) => e.path.toLowerCase().endsWith('.md'));
        discover(entries.length); step(); // file parsed; each entry is now its own unit
        for (const entry of entries) {
          await importMarkdown(new TextDecoder().decode(entry.bytes), entry.path, true, ctx);
          step();
        }
      } else if (name.endsWith('.md')) {
        await importMarkdown(await file.text(), file.name, false, ctx);
        step();
      } else if (name.endsWith('.enex')) {
        const notes = parseEnexNotes(await file.text());
        const folder = await findOrCreateNotebook(ctx.root, enexStem(file.name) || 'Imported', ctx.nbCache);
        discover(notes.length); step();
        for (const n of notes) {
          if (!n.body.trim()) { ctx.tally.skipped += 1; step(); continue; }
          const prepared = await prepareImport(n.body);
          await importOne({ id: n.meta.id, title: n.title, body: prepared.body, attachments: prepared.attachments }, folder, ctx);
          step();
        }
      } else if (name.endsWith('.docx')) {
        const md = await docxToMarkdown(await file.arrayBuffer());
        if (!md.trim()) { ctx.tally.skipped += 1; }
        else {
          const prepared = await prepareImport(md);
          await importOne(
            { title: docxStem(file.name), body: prepared.body, attachments: prepared.attachments },
            ctx.root, ctx);
        }
        step();
      } else if (name.endsWith('.json')) {
        const parsed = parsedJson.get(file);
        if (parsed && parsed.error) throw parsed.error;
        const data = parsed ? parsed.data : JSON.parse(await file.text());
        const notes = Array.isArray(data.notes) ? data.notes : [];
        discover(notes.length); step();
        for (const n of notes) {
          if (!n || typeof n.id !== 'string') { step(); continue; }
          const prepared = await prepareImport(n.body || '', n.attachments || []);
          await importOne({
            id: n.id,
            title: n.title || extractTitle(prepared.body),
            body: prepared.body,
            attachments: prepared.attachments,
            created: n.created,
            updated: n.updated,
          }, root, ctx);
          step();
        }
      } else {
        ctx.tally.skipped += 1;
        step();
      }
    } catch { // couldn't read this file — continue the batch
      ctx.tally.skipped += 1;
      progress.done += pending; pending = 0; report(); // close out its units so the bar still completes
    }
  }
  return { ...ctx.tally, keys: keysRestored, touched: [...ctx.touched] };
}

// Installing a decryption key from another installation is a deliberate act, not a
// side effect of loading a file, so it has its own menu entry and its own
// confirmation. It used to happen silently whenever an imported .json happened to
// contain a keyring — undiscoverable if you needed it, and unannounced if you did not.
async function doImportRecoveryKey(file) {
  let ring = null;
  try {
    const data = JSON.parse(await file.text());
    ring = data && (data.keyring || (data.keys ? data : null));
  } catch { /* not JSON at all */ }
  const keys = ring && ring.keys && Object.keys(ring.keys);
  if (!keys || !keys.length) {
    toast("That file doesn't contain a recovery key", true);
    return;
  }
  const n = keys.length;
  if (!confirm(`Add ${n} decryption key${n === 1 ? '' : 's'} from another OWL-Note installation?

Notes locked by ${n === 1 ? 'it' : 'them'} will become readable here. Your own keys are kept.`)) return;
  let added = 0;
  try { added = await importKeyring(ring); }
  catch { toast("Couldn't add the key", true); return; }
  if (!added) { toast('Already had that key — nothing changed'); return; }
  toast(`${added} key${added === 1 ? '' : 's'} added — locked notes should open now`);
  await afterKeysAdded();
}

async function doImportFiles(files) {
  // This runs fire-and-forget from the toolbar's file input. It must NEVER fail
  // silently: a throw anywhere in the import used to escape uncaught — the progress
  // bar vanished and the user saw no toast and no refresh, indistinguishable from
  // "nothing happened" (user-reported). Whatever happens: the user gets feedback,
  // and the panes re-render (a failed import may still have partially landed).
  let t;
  try { t = await importFiles(files, renderImportProgress); }
  catch (e) {
    console.warn('import failed', e);
    toast('Import failed — nothing (or only part) was imported', true);
  }
  finally { renderImportProgress(null); } // the summary toast (or the error) takes over from here
  if (t) {
    // A recovery-key file carries no notes at all, so lead with the keys when that
    // is what was imported — "0 new, 0 updated" alone reads as a failed import.
    const parts = t.keys && !t.created && !t.updated
      ? [`${t.keys} encryption key${t.keys === 1 ? '' : 's'} restored`]
      : [`${t.created} new`, `${t.updated} updated`];
    if (t.keys && (t.created || t.updated)) parts.push(`${t.keys} key${t.keys === 1 ? '' : 's'} restored`);
    if (t.tooLarge) parts.push(`${t.tooLarge} local-only (not synced — use Export → Import to copy to other devices)`);
    if (t.skipped) parts.push(`${t.skipped} skipped`);
    toast(`Imported: ${parts.join(', ')}`, t.tooLarge > 0 || t.skipped > 0);
  }
  try {
    await refreshPanes(); // updates ui.notebooks with the newly created folders
    // Reveal what was imported: expand the folders it landed in (and their ancestors) and show
    // them, so the user doesn't have to hunt for or expand the tree. Select the single imported
    // folder if there's exactly one, otherwise fall back to root ("All notes").
    const touched = ((t && t.touched) || []).filter((f) => f && f !== ui.rootId);
    for (const f of touched) expandToReveal(f);
    ui.activeFolder = touched.length === 1 ? touched[0] : ui.rootId;
    await refreshPanes();
  } catch (e) { console.warn('post-import refresh failed', e); }
}

// Boot is implemented incrementally; guarded so tests importing saveNote don't run UI.
export async function boot() {
  // Chrome's "Create shortcut" launches app.html itself, bypassing action.onClicked.
  // Register every app tab so action clicks still find it on browsers that predate
  // runtime.getContexts. Plain launches are deduplicated; #note bookmarks only register.
  // A note's own tab does neither: it is not the app the toolbar button brings back,
  // and it must not be closed in favour of the app tab.
  if (noteTabId()) document.body.classList.add('note-tab');
  else if (chrome.runtime?.sendMessage) {
    try {
      const currentTab = await chrome.tabs?.getCurrent?.();
      const claim = await chrome.runtime.sendMessage({
        type: 'owl-app-opened',
        dedupe: !location.hash,
        tabId: currentTab?.id,
        windowId: currentTab?.windowId,
      });
      if (claim?.reused) {
        // The worker removes tab-backed duplicates. window.close is the fallback for
        // Chrome shortcut/app-window contexts that do not expose a tab id.
        try { window.close(); } catch { /* best-effort */ }
        return;
      }
    } catch { /* service worker unavailable — continue booting this tab */ }
  }
  if (!(await selfTest(createNote({ body: 'self-test' })))) {
    toast('Encoding self-test failed — saving disabled', true);
    return;
  }
  // Square the two storage areas: re-upload any key minted while sync was unavailable,
  // and take a durable local copy of every key another device has shared. The copy down
  // is what leaves each install able to restore the others — a key only ever held in
  // sync vanishes from EVERY device the moment that copy is cleared. Best-effort:
  // it may not block boot.
  try { await reconcileKeyring(); } catch { /* offline / sync off — local copy still works */ }
  // A key arriving — from another device, a recovery file, Google Drive — opens the notes
  // it locks, and a key new to this browser is backed up to Drive.
  watchKeyChanges(() => {
    afterKeysAdded().catch(() => {});
    syncDriveKeys().catch((e) => console.warn('Drive key sync failed:', e));
  });
  const root = await bm.ensureRoot();
  await initUI(root);
  // theme-boot.js set the theme before the first paint; this keeps it right afterwards.
  watchTheme();
  // After the first paint, and after the Ask index's own full read of storage, so the two
  // never hold every note in memory at once. It runs on every launch because a save can be
  // cut off at any time (a browser crash), and a marked copy only becomes recoverable 90
  // minutes on; the service worker files the captures it knows were interrupted at once.
  Promise.resolve(ui.indexReady)
    .then(() => recoverStrandedCaptures(root))
    .then((count) => {
      if (!count) return;
      toast(`Recovered ${count} capture${count === 1 ? '' : 's'} that did not finish saving`);
      // The live refresh re-lists AND rebuilds the Ask index, so Ask can find them too.
      liveRefreshNoteList().catch(() => {});
    })
    .catch((e) => { console.warn('[owl-note] Recovering unfinished saves failed:', e); });
}

if (typeof document !== 'undefined' && document.getElementById('panes')) {
  boot();
}
