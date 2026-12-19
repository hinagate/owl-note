import * as auth from './auth.js';
import { DRIVE_FILES_URL, DRIVE_UPLOAD_URL, ATTACH_FOLDER_NAME, MAX_ATTACH_BYTES } from './config.js';
import { DRIVE_REQUEST_TIMEOUT_MS, uploadTimeoutMs, fetchWithDeadline, downloadWithStallDeadline } from './deadline.js';

const FOLDER_KEY = 'drive:folderId';
const FOLDER_MIME = 'application/vnd.google-apps.folder';

async function authedFetch(url, { timeoutMs = DRIVE_REQUEST_TIMEOUT_MS, ...opts } = {}) {
  let token = await auth.getAccessToken();
  const attempt = (bearer) => fetchWithDeadline(
    url,
    { ...opts, headers: { ...(opts.headers || {}), Authorization: `Bearer ${bearer}` } },
    timeoutMs,
  );
  let res = await attempt(token);
  if (res.status === 401 && typeof auth.invalidateToken === 'function') {
    await auth.invalidateToken(token);
    token = await auth.getAccessToken();
    res = await attempt(token);
  }
  if (!res.ok) {
    const err = new Error(`Drive API ${res.status} for ${url}`);
    err.status = res.status;
    // Why a 403 happened: a missing permission reads differently from a rate limit.
    try { err.detail = (await res.text()).slice(0, 500); } catch { err.detail = ''; }
    throw err;
  }
  return res;
}

// Drive's hidden app-data folder (drive.appdata): only OWL-Note can read what is in it.
// It is not shown in Drive, other Drive apps cannot open it, and Drive for desktop does
// not sync it to disk.
export async function listAppData(query) {
  const q = encodeURIComponent(query);
  const res = await (await authedFetch(`${DRIVE_FILES_URL}?spaces=appDataFolder&q=${q}&fields=files(id,appProperties)&pageSize=1000`)).json();
  return res.files || [];
}

// A metadata-only file: what it holds is in appProperties, which only this app can read.
export async function createAppData({ name, appProperties }) {
  const res = await (await authedFetch(DRIVE_FILES_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, parents: ['appDataFolder'], appProperties }),
  })).json();
  return res.id;
}

let folderInFlight = null;
export async function ensureFolder() {
  if (folderInFlight) return folderInFlight;
  folderInFlight = (async () => {
    // Always resolve the folder by NAME (never trust a stale cached id): this self-heals when
    // the user deletes, trashes, or renames the folder in Drive. A deleted/trashed folder is
    // excluded by `trashed=false`, so a fresh one is created in its place. (drive.file list is
    // auto-scoped to our own files.)
    const q = encodeURIComponent(`mimeType='${FOLDER_MIME}' and name='${ATTACH_FOLDER_NAME}' and trashed=false`);
    const found = await (await authedFetch(`${DRIVE_FILES_URL}?q=${q}&fields=files(id)`)).json();
    let id = found.files && found.files[0] && found.files[0].id;
    if (!id) {
      const created = await (await authedFetch(DRIVE_FILES_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: ATTACH_FOLDER_NAME, mimeType: FOLDER_MIME }),
      })).json();
      id = created.id;
    }
    await chrome.storage.local.set({ [FOLDER_KEY]: id });
    return id;
  })();
  try {
    return await folderInFlight;
  } finally {
    folderInFlight = null;
  }
}

export async function findByHash(hash) {
  const safe = String(hash ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const q = encodeURIComponent(`appProperties has { key='owlHash' and value='${safe}' } and trashed=false`);
  const res = await (await authedFetch(`${DRIVE_FILES_URL}?q=${q}&fields=files(id)`)).json();
  return (res.files && res.files[0] && res.files[0].id) || null;
}

export async function uploadFile({ name, mime, bytes, hash }) {
  if (bytes.length > MAX_ATTACH_BYTES) throw new Error(`Attachment too large (max ${MAX_ATTACH_BYTES} bytes)`);
  // ensureFolder re-resolves by name on every call, so the parent is always a live folder.
  const folderId = await ensureFolder();
  const enc = new TextEncoder();
  const hashStr = hash == null ? '' : String(hash);
  const meta = {
    name,
    mimeType: mime,
    parents: [folderId],
    ...(hashStr && enc.encode(`owlHash${hashStr}`).length <= 124 ? { appProperties: { owlHash: hashStr } } : {}),
  };
  const boundary = `owlnote-${globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`}`;
  const safeMime = String(mime || 'application/octet-stream').replace(/[\r\n]+/g, '').trim() || 'application/octet-stream';
  const head = enc.encode(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n` +
    `--${boundary}\r\nContent-Type: ${safeMime}\r\n\r\n`,
  );
  const tail = enc.encode(`\r\n--${boundary}--`);
  const body = new Uint8Array(head.length + bytes.length + tail.length);
  body.set(head, 0); body.set(bytes, head.length); body.set(tail, head.length + bytes.length);
  const res = await (await authedFetch(`${DRIVE_UPLOAD_URL}?uploadType=multipart&fields=id`, {
    method: 'POST',
    headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    body,
    timeoutMs: uploadTimeoutMs(body.length),
  })).json();
  return res.id;
}

export async function getMedia(fileId) {
  const url = `${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}?alt=media`;
  let token = await auth.getAccessToken();
  try {
    return await downloadWithStallDeadline(url, { headers: { Authorization: `Bearer ${token}` } });
  } catch (err) {
    if (err?.status === 401 && typeof auth.invalidateToken === 'function') {
      await auth.invalidateToken(token);
      token = await auth.getAccessToken();
      return downloadWithStallDeadline(url, { headers: { Authorization: `Bearer ${token}` } });
    }
    throw err;
  }
}

// Overwrite an existing file's bytes (simple media update). Returns the fileId.
export async function updateMedia(fileId, bytes) {
  await authedFetch(`${DRIVE_UPLOAD_URL}/${encodeURIComponent(fileId)}?uploadType=media`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: bytes,
    timeoutMs: uploadTimeoutMs(bytes.length),
  });
  return fileId;
}

export async function deleteFile(fileId) {
  await authedFetch(`${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}`, { method: 'DELETE' });
}

// Publish one app-created file as read-only and return its normal Drive viewer URL.
// `drive.file` is sufficient because OWL-Note created the file itself.
export async function createPublicShareLink(fileId) {
  const encodedId = encodeURIComponent(fileId);
  const meta = await (await authedFetch(
    `${DRIVE_FILES_URL}/${encodedId}?fields=webViewLink,permissions(id,type,role)`,
  )).json();
  const alreadyPublic = (meta.permissions || []).some((p) => p.type === 'anyone' && p.role === 'reader');
  if (!alreadyPublic) {
    await authedFetch(`${DRIVE_FILES_URL}/${encodedId}/permissions?sendNotificationEmail=false`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'anyone', role: 'reader' }),
    });
  }
  return meta.webViewLink || `https://drive.google.com/file/d/${encodedId}/view?usp=sharing`;
}

export { authedFetch };
