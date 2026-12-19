// src/lib/mirror.js
import { deflatedLength } from './codec.js';

const KEY = (id) => `note:${id}`;
const NOTE_PREFIX = 'note:';

// Metadata-only cache keyed by the active storage.local instance.
// Listing notes and resolving Drive-backed previews previously called
// chrome.storage.local.get(null) (or getBackup) on every click, deserializing
// tens of megabytes of full-page capture data URIs over IPC even though only
// text/timestamps/flags are needed to draw the list.
const metaCaches = new WeakMap();
const watchedChanges = new WeakSet();

function stripAttachmentData(attachments) {
  if (!Array.isArray(attachments)) return attachments;
  return attachments.map((a) => {
    if (!a || typeof a !== 'object') return a;
    const { dataUri: _omitted, ...rest } = a;
    return rest;
  });
}

function cloneMetaEntry(meta) {
  if (!meta || !meta.current) return null;
  const { current, ...rest } = meta;
  return {
    ...rest,
    current: {
      ...current,
      ...(Array.isArray(current.attachments)
        ? { attachments: current.attachments.map((a) => (a && typeof a === 'object' ? { ...a } : a)) }
        : {}),
    },
  };
}

function toMetaEntry(entry) {
  if (!entry || !entry.current) return null;
  return {
    current: { ...entry.current, attachments: stripAttachmentData(entry.current.attachments) },
    folderId: entry.folderId,
    localOnly: !!entry.localOnly,
  };
}

function applyMeta(state, id, meta) {
  if (meta) state.map.set(id, meta);
  else state.map.delete(id);
  if (state.loading) state.touched.set(id, meta);
}

function cacheForLocal() {
  const local = globalThis.chrome?.storage?.local;
  const onChanged = globalThis.chrome?.storage?.onChanged;
  if (!local || typeof onChanged?.addListener !== 'function') return null;
  let state = metaCaches.get(local);
  if (!state) {
    state = { map: new Map(), loading: null, ready: false, touched: new Map() };
    metaCaches.set(local, state);
  }
  if (!watchedChanges.has(onChanged)) {
    watchedChanges.add(onChanged);
    onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      const currentLocal = globalThis.chrome?.storage?.local;
      const currentState = currentLocal && metaCaches.get(currentLocal);
      if (!currentState || (!currentState.ready && !currentState.loading)) return;
      for (const [k, change] of Object.entries(changes || {})) {
        if (!k.startsWith(NOTE_PREFIX)) continue;
        const meta = change && 'newValue' in change ? toMetaEntry(change.newValue) : null;
        applyMeta(currentState, k.slice(NOTE_PREFIX.length), meta);
      }
    });
  }
  return state;
}

function updateMetaCache(id, entry) {
  const state = cacheForLocal();
  if (!state || (!state.ready && !state.loading)) return;
  applyMeta(state, id, toMetaEntry(entry));
}

async function ensureMetaCache() {
  const state = cacheForLocal();
  if (!state) return null;
  if (state.ready) return state.map;
  if (!state.loading) {
    state.touched.clear();
    state.loading = chrome.storage.local.get(null).then((all) => {
      state.map.clear();
      for (const [k, v] of Object.entries(all || {})) {
        if (!k.startsWith(NOTE_PREFIX)) continue;
        const meta = toMetaEntry(v);
        if (meta) state.map.set(k.slice(NOTE_PREFIX.length), meta);
      }
      // Replay any writes that raced with the initial snapshot read.
      for (const [id, meta] of state.touched) {
        if (meta) state.map.set(id, meta);
        else state.map.delete(id);
      }
      state.touched.clear();
      state.ready = true;
      state.loading = null;
      return state.map;
    }).catch((err) => {
      state.map.clear();
      state.touched.clear();
      state.loading = null;
      throw err;
    });
  }
  return state.loading;
}

export async function saveBackup(note, opts = {}) {
  const existing = (await chrome.storage.local.get(KEY(note.id)))[KEY(note.id)];
  const previous = existing ? existing.current : null;
  const folderId = opts.folderId ?? (existing ? existing.folderId : undefined);
  const localOnly = opts.localOnly ?? (existing ? !!existing.localOnly : false);
  const entry = { current: note, previous, folderId, localOnly };
  // Only a new note's first write sets this, and every later write rebuilds the entry
  // without it — so a marker still present long afterwards means the save never finished.
  if ('pendingFolderId' in opts) entry.pending = { folderId: opts.pendingFolderId, at: Date.now() };
  await chrome.storage.local.set({ [KEY(note.id)]: entry });
  updateMetaCache(note.id, entry);
}

export async function restoreBackupEntry(id, entry) {
  if (!entry) {
    await chrome.storage.local.remove(KEY(id));
    updateMetaCache(id, null);
    return;
  }
  await chrome.storage.local.set({ [KEY(id)]: entry });
  updateMetaCache(id, entry);
}

export async function getBackup(id) {
  return (await chrome.storage.local.get(KEY(id)))[KEY(id)] || null;
}

// Lightweight lookup without attachment data URIs, for list/search metadata.
export async function getBackupMeta(id) {
  const map = await ensureMetaCache();
  if (map) return cloneMetaEntry(map.get(id) || null);
  return toMetaEntry(await getBackup(id));
}

export async function removeBackup(id) {
  await chrome.storage.local.remove(KEY(id));
  updateMetaCache(id, null);
}

async function allEntries() {
  const all = await chrome.storage.local.get(null);
  return Object.entries(all).filter(([k]) => k.startsWith('note:')).map(([, v]) => v);
}

export async function allBackups() {
  return (await allEntries()).filter((e) => e && e.current).map((e) => e.current);
}

export async function healMissing(existingIds) {
  return (await allBackups()).filter((n) => !existingIds.has(n.id));
}

// exportAll/importAll used to live here and have been removed. exportAll collected
// notes from THIS object — the local mirror — which only holds what this device
// saved itself, so every note synced in from another device was silently absent
// from a file people reasonably treated as a complete backup. The Markdown export
// reads the bookmark tree instead and is complete; the keys ship separately as a
// recovery-key file. Nothing should reconstruct a note backup from the mirror.

// Device-local notes filed in `folderId` — or, given a Set, in any of those notebooks.
// Returns metadata only (attachment data URIs stripped); openLocalNote / togglePin read
// the full entry via getBackup when bytes are actually needed.
export async function localOnlyBackups(folderId) {
  const filedHere = folderId instanceof Set ? (id) => folderId.has(id) : (id) => id === folderId;
  const map = await ensureMetaCache();
  const entries = map ? [...map.values()] : (await allEntries()).map(toMetaEntry).filter(Boolean);
  return entries
    .filter((e) => e && e.localOnly && e.current && filedHere(e.folderId))
    .map((e) => {
      const cloned = cloneMetaEntry(e);
      return { ...cloned.current, bookmarkId: null, localOnly: true, folderId: cloned.folderId };
    });
}

// Every device-local note (with its folderId), for callers that must include
// non-bookmark notes — e.g. the Markdown export, so image notes aren't lost.
export async function allLocalOnly() {
  return (await allEntries())
    .filter((e) => e && e.localOnly && e.current)
    .map((e) => ({ ...e.current, folderId: e.folderId }));
}

// A save cut off before its bookmark existed — the service worker stopped mid-upload, a
// browser crash — leaves the new note's first copy complete, full-size, and listed nowhere.
//
// Saves mark that copy `pending` (see saveBackup). When the service worker knows the
// saving worker died, it files the note at once (fileAbandonedSave). Otherwise a pending
// copy counts as abandoned only once it is older than any live save can run: the slowest
// bounded save takes about 50 minutes and the worker's keep-alive gives up at 60, so 90
// is safely past both. Filing a copy whose save is still running would let the user
// edit it into a duplicate.
export const PENDING_GRACE_MS = 90 * 60_000;

// Copies stranded before the marker existed carry no record of intent, so they must
// prove they were made on this device. A note synced in from another device arrived
// through a bookmark, and no build ever wrote a bookmark payload over 64 KB (sync drops
// anything past about 8 KB), so a note that deflates to four times that cannot have come
// from another device. The length of a data URI proves nothing: a blank or half-painted
// page captures as a JPEG that deflates twentyfold and syncs as an ordinary bookmark.
export const LEGACY_MIN_DEFLATED_BYTES = 4 * 65536;
const INLINE_IMAGE = /^data:image\//i;

const withoutPending = ({ pending, ...rest }) => rest;

// The cheap test: 'pending', 'legacy', or null. A legacy match must still prove its size.
export function strandedKind(entry, { now = Date.now(), graceMs = PENDING_GRACE_MS } = {}) {
  if (!entry || entry.localOnly || !entry.current || !entry.current.id) return null;
  if (entry.pending) return now - (Number(entry.pending.at) || 0) > graceMs ? 'pending' : null;
  if (entry.folderId != null || entry.previous !== null) return null;
  const hasImage = (entry.current.attachments || []).some((a) => typeof a?.dataUri === 'string' && INLINE_IMAGE.test(a.dataUri));
  return hasImage ? 'legacy' : null;
}

async function madeOnThisDevice(note, minDeflatedBytes) {
  return (await deflatedLength(JSON.stringify(note))) > minDeflatedBytes;
}

// Recovery writes only after slow work (reading every bookmark), and anything that saved
// the entry in the meantime owns it now. Write only if it is still the copy judged.
function unchanged(fresh, judged) {
  if (!fresh || fresh.localOnly) return false;
  if (judged.pending) return fresh.pending?.at === judged.pending.at;
  return !fresh.pending && fresh.previous === null && fresh.folderId == null
    && fresh.current?.updated === judged.current.updated && fresh.current?.version === judged.current.version;
}

// File every stranded copy as a device-local note. `folderFor(pendingFolderId)` picks
// its notebook (the one it was being saved to, when that still exists). A copy whose
// bookmark DID get made lost only its last write: it is already listed, so it just
// sheds the marker. `bookmarkedIds` is only asked for when there is a candidate, since
// listing it means reading every bookmark. Legacy copies are only considered when
// `includeLegacy` is set: saves no longer create them, so one pass finds them all.
// Returns how many notes came back.
export async function recoverStrandedNotes({
  folderFor, bookmarkedIds, includeLegacy = false, minDeflatedBytes = LEGACY_MIN_DEFLATED_BYTES,
  now = Date.now(), graceMs = PENDING_GRACE_MS,
}) {
  const all = await chrome.storage.local.get(null);
  const candidates = [];
  for (const [k, e] of Object.entries(all)) {
    if (!k.startsWith('note:')) continue;
    const kind = strandedKind(e, { now, graceMs });
    if (kind === 'pending' || (kind === 'legacy' && includeLegacy && await madeOnThisDevice(e.current, minDeflatedBytes))) {
      candidates.push([k, e]);
    }
  }
  if (!candidates.length) return 0;
  const listed = await bookmarkedIds();
  let recovered = 0;
  for (const [k, e] of candidates) {
    const isListed = listed.has(e.current.id);
    if (isListed && !e.pending) continue;
    const next = isListed
      ? withoutPending(e)
      : { ...withoutPending(e), folderId: await folderFor(e.pending?.folderId), localOnly: true };
    const fresh = (await chrome.storage.local.get(k))[k];
    if (!unchanged(fresh, e)) continue;
    await chrome.storage.local.set({ [k]: next });
    updateMetaCache(k.slice(NOTE_PREFIX.length), next);
    if (!isListed) recovered += 1;
  }
  return recovered;
}

// The worker that was saving `id` is known to be gone (its capture marker outlived it),
// so this copy needs no grace period: nothing else is saving a note no list has shown.
// Returns true if the note was filed as device-local.
export async function fileAbandonedSave(id, { bookmarkedIds, folderFor }) {
  const k = KEY(id);
  const entry = (await chrome.storage.local.get(k))[k];
  if (!entry || !entry.pending) return false;
  const isListed = (await bookmarkedIds()).has(id);
  const next = isListed
    ? { ...withoutPending(entry), localOnly: false }
    : { ...withoutPending(entry), folderId: entry.folderId ?? await folderFor(entry.pending.folderId), localOnly: true };
  const fresh = (await chrome.storage.local.get(k))[k];
  if (!fresh || fresh.pending?.at !== entry.pending.at) return false;
  await chrome.storage.local.set({ [k]: next });
  updateMetaCache(id, next);
  return !isListed;
}

export async function isLocalOnly(id) {
  const e = (await chrome.storage.local.get(KEY(id)))[KEY(id)];
  return !!(e && e.localOnly);
}

export async function setFolder(id, folderId) {
  const e = (await chrome.storage.local.get(KEY(id)))[KEY(id)];
  if (!e || !e.current || !e.localOnly) return;
  const next = { ...e, folderId, localOnly: true };
  await chrome.storage.local.set({ [KEY(id)]: next });
  updateMetaCache(id, next);
}
