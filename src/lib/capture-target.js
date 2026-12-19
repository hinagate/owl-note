// src/lib/capture-target.js
// Tracks the active note that right-click "Append …" commands write into, and builds
// the Markdown section + merged attachment list for multi-page captures in one note.
import { withUpdatedContent } from './note.js';
import { buildQuickNote } from './quick-note.js';

export const CAPTURE_TARGET_KEY = 'owl:captureTarget';
export const FLUSH_OPEN_NOTE_MESSAGE = 'owl-flush-open-note';

export function shortTargetTitle(title, max = 36) {
  const clean = String(title ?? '').replace(/\s+/g, ' ').trim() || 'Untitled';
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1).trimEnd()}…`;
}

export function normalizeCaptureTarget(raw) {
  if (!raw || typeof raw.id !== 'string' || !raw.id.trim()) return null;
  return {
    id: raw.id,
    title: String(raw.title ?? '').replace(/\s+/g, ' ').trim() || 'Untitled',
    bookmarkId: raw.bookmarkId || null,
    localOnly: !!raw.localOnly,
    folderId: raw.folderId || null,
    updatedAt: Number(raw.updatedAt) || Date.now(),
  };
}

export async function readCaptureTarget(storage = globalThis.chrome?.storage?.local) {
  if (!storage?.get) return null;
  try {
    const res = await storage.get(CAPTURE_TARGET_KEY);
    return normalizeCaptureTarget(res?.[CAPTURE_TARGET_KEY]);
  } catch {
    return null;
  }
}

export async function writeCaptureTarget(target, storage = globalThis.chrome?.storage?.local) {
  if (!storage) return null;
  const normalized = normalizeCaptureTarget(target);
  try {
    if (!normalized) await storage.remove?.(CAPTURE_TARGET_KEY);
    else await storage.set?.({ [CAPTURE_TARGET_KEY]: normalized });
  } catch { /* best-effort */ }
  return normalized;
}

export function buildAppendedSection({ title = '', url = '', selection = '', selectionMarkdown = '' } = {}) {
  const { title: heading, body } = buildQuickNote({ title, url, selection, selectionMarkdown });
  if (!body) return '';
  return heading ? `### ${heading}\n\n${body}` : body;
}

export function mergeAttachments(existing = [], incoming = []) {
  const merged = [];
  const seen = new Set();
  for (const list of [existing, incoming]) {
    for (const att of Array.isArray(list) ? list : []) {
      if (!att || !att.id || seen.has(att.id)) continue;
      seen.add(att.id);
      merged.push(att);
    }
  }
  return merged;
}

export function appendSectionToNote(note, section, attachments = []) {
  const chunk = String(section ?? '').trim();
  const prev = String(note?.body ?? '').trimEnd();
  const body = prev && chunk ? `${prev}\n\n---\n\n${chunk}` : (prev || chunk);
  const merged = mergeAttachments(note?.attachments, attachments);
  // Keep the target note's title intact so appended pages accumulate under one heading.
  return withUpdatedContent(note, {
    title: note?.title,
    body,
    attachments: merged,
  });
}
