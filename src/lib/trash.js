// src/lib/trash.js — move notes to a recoverable Trash folder under the OWL root.
import * as bm from './bookmarks.js';
import * as mirror from './mirror.js';
import { decode } from './codec.js';
import { driveFileIdsOf, deleteUnreferencedFiles } from './drive-gc.js';
import { readCaptureTarget, writeCaptureTarget } from './capture-target.js';

export const TRASH_TITLE = '🗑 Trash';
export const TRASH_ID_KEY = 'owl:trash-id';
const ORIGIN_KEY = 'owl:trash-origins';

export async function ensureTrash(rootId) {
  const stored = (await chrome.storage.local.get(TRASH_ID_KEY))[TRASH_ID_KEY];
  if (stored) {
    try { const [n] = await chrome.bookmarks.get(stored); if (n && !n.url && n.parentId === rootId) return stored; } catch { /* recreate */ }
  }
  for (const c of await chrome.bookmarks.getChildren(rootId)) {
    if (!c.url && c.title === TRASH_TITLE) { await chrome.storage.local.set({ [TRASH_ID_KEY]: c.id }); return c.id; }
  }
  const id = await bm.createNotebook(rootId, TRASH_TITLE);
  await chrome.storage.local.set({ [TRASH_ID_KEY]: id });
  return id;
}

async function getOrigins() { return (await chrome.storage.local.get(ORIGIN_KEY))[ORIGIN_KEY] || {}; }
async function setOrigins(m) { await chrome.storage.local.set({ [ORIGIN_KEY]: m }); }

async function isUnderRoot(folderId, rootId, trashId) {
  if (!folderId || folderId === trashId) return false;
  if (folderId === rootId) return true;
  const seen = new Set([folderId]);
  let cur = folderId;
  while (cur) {
    try {
      const [node] = await chrome.bookmarks.get(cur);
      if (!node || node.url) return false;
      if (node.parentId === rootId) return true;
      if (!node.parentId || seen.has(node.parentId)) return false;
      seen.add(node.parentId);
      cur = node.parentId;
    } catch {
      return false;
    }
  }
  return false;
}

export async function trashNotes(notes, trashId) {
  const origins = await getOrigins();
  const trashedIds = new Set();
  for (const n of notes) {
    if (!n || n.draft) continue;
    origins[n.id] = n.folderId;
    trashedIds.add(n.id);
    if (n.bookmarkId) await bm.moveNote(n.bookmarkId, trashId);
    else await mirror.setFolder(n.id, trashId);
  }
  await setOrigins(origins);
  if (trashedIds.size) {
    const target = await readCaptureTarget();
    if (target && trashedIds.has(target.id)) await writeCaptureTarget(null);
  }
}

export async function restoreNotes(notes, rootId) {
  const origins = await getOrigins();
  const trashId = (await chrome.storage.local.get(TRASH_ID_KEY))[TRASH_ID_KEY] || null;
  for (const n of notes) {
    let dest = origins[n.id] || rootId;
    if (!(await isUnderRoot(dest, rootId, trashId))) dest = rootId;
    if (n.bookmarkId) await bm.moveNote(n.bookmarkId, dest);
    else await mirror.setFolder(n.id, dest);
    delete origins[n.id];
  }
  await setOrigins(origins);
}

export async function deleteForever(notes) {
  const deletedIds = new Set(notes.map((n) => n.id));
  // Collect the Drive files of the notes being removed, BEFORE we delete them.
  const candidates = new Set();
  const stubBodyFileIds = new Set();
  const collect = (note) => {
    for (const fileId of driveFileIdsOf(note)) candidates.add(fileId);
    // A real bookmark stub omits attachments entirely. A hydrated note can retain
    // _driveBody alongside a complete attachment array and needs no remote expansion.
    if (note?._driveBody && !Array.isArray(note.attachments)) stubBodyFileIds.add(note._driveBody);
  };
  for (const note of notes) {
    collect(note);
    try { collect((await mirror.getBackup(note.id))?.current); } catch { /* best-effort */ }
  }
  try {
    const root = await bm.ensureRoot();
    for (const r of await bm.allNotes(root)) {
      // Skipping is fail-SAFE here, unlike the same pattern in drive-gc: `collect` builds the
      // set of files to DELETE, so a note we cannot read simply leaves its files in Drive.
      // An undecryptable note therefore leaks storage, never loses it — no rethrow needed.
      let note; try { note = await decode(r.payload); } catch { continue; }
      if (deletedIds.has(note.id)) collect(note);
    }
  } catch { /* tree read failed — skip Drive cleanup, still delete the notes below */ }

  const origins = await getOrigins();
  for (const n of notes) {
    if (n.bookmarkId) await bm.deleteNote(n.bookmarkId);
    await mirror.removeBackup(n.id);
    delete origins[n.id];
  }
  await setOrigins(origins);

  // Now the notes (and their backups) are gone, delete their files that nothing else uses.
  await deleteUnreferencedFiles([...candidates], { stubBodyFileIds: [...stubBodyFileIds] });
}
