// src/app/editor.js
import { renderMarkdown } from '../lib/markdown.js';
import { imageFileToDataUri, blobToDataURL, shouldFitWidth } from '../lib/image-downscale.js';
import { extractImages, pruneAttachments, attachFile, listFileRefs, linkifyFileRefs, referencedAttachmentIds } from '../lib/note-images.js';
import { rememberCopiedAttachments, addCopiedBytes } from '../lib/copied-attachments.js';
import { getBytes } from '../lib/attachment-store.js';
import { relativeTime } from '../lib/relative-time.js';
import { blockRanges, locateSelection, locateRendered, blockIndexOf, keywordRange } from '../lib/source-map.js';
import { findKeyword } from '../lib/search.js';
import * as panes from './panes.js';
import { renderFormatBar, formatActions } from './format-bar.js';
import { nextTableRow, nextListItem, renumberOrderedList } from '../lib/format.js';
import { tableCellTarget, tableCellLineBreak, isTableCellSelection, alignTableAt } from '../lib/table.js';
import { showDrawPanel } from './draw-panel.js';
import { annotateRuby } from '../lib/ruby-annotate.js';
import { decorateMermaid, diagramImageUrl } from '../lib/mermaid-render.js';
import { officeClipboardMarkdown } from '../lib/office-clipboard.js';
import { createZoomBar } from './preview-zoom.js';
import { createPronounceBar } from './pronounce-bar.js';

// Re-exported: the viewer's fit rule lives with the other image sizing, where the photo
// editor shares it.
export { shouldFitWidth };

// Whether the reader's last press was on the note (the editor, or the note list) — kept
// across editors, because "+ New note" and a note card rebuild the editor and leave focus
// on the page itself, yet the keys typed next are meant for the note. See the reading-mode
// hint in renderEditor.
let lastPressAtNote = false;

const isMac = () => /mac/i.test(globalThis.navigator?.userAgentData?.platform || globalThis.navigator?.platform || '');

export function renderEditor(
  container,
  { title = '', body = '', attachments = [], created = null, updated = null, onChange = () => {}, onSave = () => {}, onDelete = null, focusTitle = false, measure = null, breadcrumb = [], onNavigate = () => {}, onSuggestTitle = null, shareActions = [], recoverAttachments = null, loadImageBytes = getBytes, phonetics = null, onOpenInTab = null, previewZoom = null, readOnly = false, readOnlyNotice = '' },
) {
  container.innerHTML = '';
  // Images live in `atts` (as data: URIs); the body only carries short owl-img refs.
  let atts = (attachments || []).slice();
  let destroyed = false;

  const bar = document.createElement('div');
  bar.className = 'editor-bar';

  const save = document.createElement('button');
  save.className = 'save primary';
  save.textContent = 'Save';

  const shareWrap = document.createElement('div');
  shareWrap.className = 'menu-wrap share-wrap';
  const shareBtn = document.createElement('button');
  shareBtn.type = 'button';
  shareBtn.className = 'share-button';
  shareBtn.textContent = 'Share ▾';
  shareBtn.setAttribute('aria-haspopup', 'menu');
  shareBtn.setAttribute('aria-expanded', 'false');
  const shareMenu = document.createElement('div');
  shareMenu.className = 'menu share-menu';
  shareMenu.setAttribute('role', 'menu');
  shareMenu.hidden = true;
  const shareItems = new Map();
  const shareSnapshot = () => ({
    title: titleInput.value,
    body: ta.value,
    attachments: pruneAttachments(ta.value, atts),
  });
  for (const action of shareActions) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'menu-item';
    item.textContent = action.label;
    item.hidden = !!action.hidden;
    item.disabled = !!action.disabled;
    item.setAttribute('role', 'menuitem');
    item.addEventListener('click', async () => {
      shareMenu.hidden = true;
      shareBtn.setAttribute('aria-expanded', 'false');
      shareBtn.disabled = true;
      try { await action.run(shareSnapshot()); }
      finally { shareBtn.disabled = false; }
    });
    shareItems.set(action.id, item);
    shareMenu.appendChild(item);
  }
  shareBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    shareMenu.hidden = !shareMenu.hidden;
    shareBtn.setAttribute('aria-expanded', String(!shareMenu.hidden));
  });
  const closeShareMenu = (event) => {
    if (shareWrap.contains(event.target)) return;
    shareMenu.hidden = true;
    shareBtn.setAttribute('aria-expanded', 'false');
  };
  document.addEventListener('click', closeShareMenu);
  shareWrap.append(shareBtn, shareMenu);

  // Shown when the open note changed on ANOTHER device while this editor holds
  // unsaved edits. Purely additive — it never touches the fields, so the in-progress
  // edit survives while the user decides which version to keep.
  const remoteBar = document.createElement('div');
  remoteBar.className = 'remote-change-bar';
  remoteBar.hidden = true;
  remoteBar.setAttribute('role', 'status');
  const remoteText = document.createElement('span');
  remoteText.className = 'remote-change-text';
  remoteText.textContent = 'This note changed on another device. Saving will overwrite that version.';
  const remoteReload = document.createElement('button');
  remoteReload.type = 'button';
  remoteReload.className = 'remote-reload';
  remoteReload.textContent = 'Reload';
  const remoteDismiss = document.createElement('button');
  remoteDismiss.type = 'button';
  remoteDismiss.className = 'remote-dismiss';
  remoteDismiss.textContent = 'Keep mine';
  let onRemoteReload = null;
  remoteReload.addEventListener('click', () => { remoteBar.hidden = true; onRemoteReload?.(); });
  remoteDismiss.addEventListener('click', () => { remoteBar.hidden = true; });
  // Pressing either must not move focus out of the note: that blur saves the local text,
  // and for Reload it would write over the very version the reader asked for.
  for (const button of [remoteReload, remoteDismiss]) button.addEventListener('mousedown', (e) => e.preventDefault());
  remoteBar.append(remoteText, remoteReload, remoteDismiss);

  const statusRow = document.createElement('div');
  statusRow.className = 'editor-status-row';
  const updatedLabel = document.createElement('span');
  updatedLabel.className = 'note-updated-time';
  const updatedTime = document.createElement('time');
  updatedLabel.append('Updated ', updatedTime);
  const status = document.createElement('span'); // subtle auto-save status: Unsaved… / Saving… / Saved ✓
  status.className = 'save-status';
  statusRow.append(updatedLabel, status);

  let createdValue = created;
  let updatedValue = updated;
  const asValidDate = (value) => {
    if (value == null) return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  };
  const formatCompactDate = (date) =>
    new Intl.DateTimeFormat(undefined, {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(date);
  const formatFullDate = (date) => date ? date.toLocaleString() : 'Not recorded';
  const setTimestamps = ({ created: nextCreated = createdValue, updated: nextUpdated = updatedValue } = {}) => {
    createdValue = nextCreated;
    updatedValue = nextUpdated;
    const createdDate = asValidDate(createdValue);
    const editedDate = asValidDate(updatedValue);
    const visibleDate = editedDate || createdDate; // legacy notes use their best known time
    updatedLabel.hidden = !visibleDate;
    if (visibleDate) {
      updatedTime.dateTime = visibleDate.toISOString();
      // Under a day, how long ago beats a wall-clock time; past that the date is
      // the clearer answer. The exact times stay on the hover title either way.
      updatedTime.textContent = relativeTime(visibleDate) ?? formatCompactDate(visibleDate);
      updatedLabel.title = [
        `Created: ${formatFullDate(createdDate)}`,
        `Updated: ${editedDate ? formatFullDate(editedDate) : 'Not recorded (showing created time)'}`,
      ].join('\n');
    } else {
      updatedTime.removeAttribute('datetime');
      updatedTime.textContent = '';
      updatedLabel.removeAttribute('title');
    }
    statusRow.hidden = !visibleDate && !status.textContent;
  };
  setTimestamps();
  // "5 minutes ago" goes stale where a wall-clock time would not. Refresh it when the
  // user comes back rather than on a timer: a note left open overnight is the case
  // that actually misleads, and a per-editor timeout leaks into every test that
  // renders an editor without tearing it down — this suite already runs serially in
  // release to avoid timer starvation, so adding more timers here is the wrong shape.
  const refreshRelative = () => { if (!destroyed && document.visibilityState !== 'hidden') setTimestamps(); };
  document.addEventListener('visibilitychange', refreshRelative);
  window.addEventListener('focus', refreshRelative);

  const codeBtn = document.createElement('button');
  codeBtn.className = 'code-block';
  codeBtn.textContent = '</> Code';

  const imgBtn = document.createElement('button');
  imgBtn.className = 'insert-image';
  imgBtn.textContent = '🖼 Image';
  const imgInput = document.createElement('input');
  imgInput.type = 'file';
  imgInput.accept = 'image/*';
  imgInput.style.display = 'none';

  // Sketchpad. The panel hands back a PNG File, which goes through the very same
  // pipeline as a picked photo — so a drawing is just an image attachment, and
  // Drive sync, export, and pruning need to know nothing about drawings.
  // (insertImageFile is a hoisted function declaration, defined further down.)
  const drawBtn = document.createElement('button');
  drawBtn.className = 'insert-drawing';
  drawBtn.textContent = '✏️ Draw';
  drawBtn.title = 'Draw a sketch and insert it as an image';
  drawBtn.addEventListener('click', () => showDrawPanel({ onSave: (file) => insertImageFile(file) }));

  const fileBtn = document.createElement('button');
  fileBtn.className = 'attach-file';
  const fileBtnIco = document.createElement('span');
  fileBtnIco.className = 'owl-file-ico';
  fileBtn.append(fileBtnIco, document.createTextNode('File'));
  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.style.display = 'none';

  const listBtn = document.createElement('button');
  listBtn.className = 'toggle-list';
  const setListLabel = () => { listBtn.textContent = panes.isNoteListHidden() ? '⬓ Show list' : '⬓ Hide list'; };
  setListLabel();
  listBtn.addEventListener('click', () => { panes.toggleNoteList(); setListLabel(); });
  // The tab on the hidden list's seam toggles it too; keep this label in step.
  document.addEventListener('owl:note-list-toggle', setListLabel);

  const viewBtn = document.createElement('button');
  viewBtn.className = 'toggle-edit';
  const setViewLabel = () => {
    viewBtn.textContent = panes.isEditCollapsed() ? '«' : '»';
    viewBtn.title = panes.isEditCollapsed() ? 'Show editor' : 'Preview only — hide editor';
  };
  setViewLabel();
  function toggleEditPane() { panes.toggleEditPane(); setViewLabel(); syncPreviewLock(); refresh(); }
  viewBtn.addEventListener('click', toggleEditPane);

  // "Reading mode" hint — sits to the RIGHT of the Hide-list button, shown only in preview-only.
  const readingHint = document.createElement('span');
  readingHint.className = 'reading-hint';
  readingHint.textContent = '📖 Reading mode';

  // viewBtn (« / ») sits to the LEFT of Save — a quick "preview only" reading toggle.
  // Phonetic readings (M10) — a reading aid for the PREVIEW, so it sits beside the
  // other preview control rather than among the text-editing buttons. Absent unless
  // the host wires it, which keeps every existing renderEditor caller untouched.
  const phoneticsBtn = document.createElement('button');
  if (phonetics) {
    phoneticsBtn.className = `phonetics-toggle${phonetics.enabled ? ' on' : ''}`;
    phoneticsBtn.textContent = 'ˈɑ';
    phoneticsBtn.disabled = !!phonetics.busy;
    // "Pronunciation", not "readings": a reading is the term of art for a
    // character's pronunciation, but it collides head-on with the "📖 Reading
    // mode" hint a few pixels away, which is the preview-only LAYOUT and has
    // nothing to do with this button.
    //
    // Says where it appears, then names the three languages AND says "only": the
    // button gives no feedback on a note written in anything else, so the tooltip
    // is the one place a reader can find out that silence is the feature working
    // as intended rather than failing.
    phoneticsBtn.title = phonetics.busy
      ? 'Loading the pronunciation dictionary…'
      : `${phonetics.enabled ? 'Hide' : 'Show'} pronunciation above each word in the preview`
        + ' — English (IPA), Japanese (hiragana) and Cantonese (Jyutping) only. Select a word to hear it.';
    phoneticsBtn.addEventListener('click', () => {
      Promise.resolve(phonetics.onToggle?.()).catch((err) => console.warn('phonetics toggle failed', err));
    });
  }

  // Sends the note to a tab of its own, for reading it beside another — a way of looking
  // at the note, so it sits next to the pronunciation toggle. Absent unless wired.
  const tabBtn = document.createElement('button');
  if (onOpenInTab) {
    tabBtn.className = 'open-tab';
    tabBtn.textContent = '⧉ Open in new tab';
    tabBtn.title = 'Open this note in a tab of its own, keeping this one as the main tab';
    tabBtn.addEventListener('click', () => {
      Promise.resolve(onOpenInTab()).catch((err) => console.warn('open in new tab failed', err));
    });
  }

  bar.append(viewBtn, save, shareWrap, codeBtn, imgBtn, imgInput, drawBtn, fileBtn, fileInput, listBtn, readingHint);
  if (phonetics) bar.insertBefore(phoneticsBtn, readingHint);
  if (onOpenInTab) bar.insertBefore(tabBtn, readingHint);

  if (onDelete) {
    const del = document.createElement('button');
    del.className = 'delete danger';
    del.textContent = '🗑 Delete';
    // onDelete is async and a click handler cannot await it, so guard the floating
    // promise the way sidebar.js does for notebook deletion: a bookmark read that
    // fails mid-delete should log, not surface as an unhandled rejection.
    del.addEventListener('click', () => {
      Promise.resolve(onDelete()).catch((err) => console.warn('delete note failed', err));
    });
    bar.appendChild(del);
  }

  const titleInput = document.createElement('textarea');
  titleInput.className = 'note-title';
  titleInput.rows = 1;
  titleInput.placeholder = 'Title';
  titleInput.value = title;
  // A title is one logical line that just wraps — block Enter, and grow to fit.
  titleInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') e.preventDefault(); });
  const growTitle = () => { titleInput.style.height = 'auto'; titleInput.style.height = `${titleInput.scrollHeight}px`; };

  // The title row holds the title field and, when the host wires it, the ✨
  // "Suggest a title" button — the first AI surface outside the Ask panel. The
  // model only PROPOSES: the button fills the title FIELD (via the same events a
  // manual edit fires), so autosave/onChange treat it exactly like the user typed
  // it. No callback -> no button (same optional-handler pattern as onDelete).
  const titleRow = document.createElement('div');
  titleRow.className = 'title-row';
  titleRow.appendChild(titleInput);
  let suggestingTitle = false; // the model is writing a title for this note (see isBusy)
  if (onSuggestTitle) {
    const suggestBtn = document.createElement('button');
    suggestBtn.type = 'button';
    suggestBtn.className = 'suggest-title';
    suggestBtn.textContent = '✨';
    suggestBtn.title = 'Suggest a title';
    suggestBtn.setAttribute('aria-label', 'Suggest a title');
    suggestBtn.addEventListener('click', async () => {
      // Busy affordance + guard against a second click while the model runs.
      suggestBtn.disabled = true;
      suggestBtn.classList.add('busy');
      suggestingTitle = true;
      try {
        // Keep the editor dumb: hand the host the raw body and let it decide
        // (empty-note / unavailable toasts live in app.js). A non-empty string
        // lands in the title field; null means "no change" (host already toasted).
        const suggested = await onSuggestTitle(ta.value);
        if (typeof suggested === 'string' && suggested.trim()) {
          titleInput.value = suggested;
          // Fire the SAME event a manual keystroke fires so growTitle + fireChange
          // (refresh + onChange + autosave) register the fill as a real edit.
          titleInput.dispatchEvent(new Event('input', { bubbles: true }));
        }
      } finally {
        suggestingTitle = false;
        suggestBtn.disabled = false; // always re-enable, even on failure
        suggestBtn.classList.remove('busy');
      }
    });
    titleRow.appendChild(suggestBtn);
  }

  const split = document.createElement('div');
  split.className = 'editor-split';
  const editPane = document.createElement('div'); // left column: [title] stacked above [body]
  editPane.className = 'edit-pane';
  const ta = document.createElement('textarea');
  ta.className = 'note-body';
  ta.value = body;
  // A highlight backdrop sits behind the (transparent) textarea and draws a grey box
  // behind each attachment reference, so they're easy to spot in the raw markdown.
  const backdrop = document.createElement('div');
  backdrop.className = 'note-body-highlights';
  backdrop.setAttribute('aria-hidden', 'true');
  const bodyWrap = document.createElement('div');
  bodyWrap.className = 'note-body-wrap';
  bodyWrap.append(backdrop, ta);
  // Formatting row between title and body. Actions are pure edits from
  // src/lib/format.js routed through insertText, so each click is ONE native
  // undo step and the input event it fires drives refresh + autosave with no
  // extra plumbing. (insertText is a function declaration — hoisted, so this
  // wiring can sit above it.)
  const formatBar = document.createElement('div');
  formatBar.className = 'format-bar';
  const fmtActions = formatActions();
  const applyFormat = (run) => {
    const start = ta.selectionStart ?? ta.value.length;
    const end = ta.selectionEnd ?? start;
    const edit = run(ta.value, start, end);
    if (!edit) return; // no-op (e.g. list button on a heading-only selection)
    insertText(edit.insert, edit.replaceStart, edit.replaceEnd);
    ta.setSelectionRange(edit.selStart, edit.selEnd);
  };
  const cleanupFormatBar = renderFormatBar(formatBar, { apply: applyFormat, actions: fmtActions });

  // Current-note search stays at the end of the first formatting row while there
  // is room, then wraps naturally to the left edge of the next row. It highlights
  // every body match without taking focus away while the user is typing;
  // Enter / Shift+Enter cycles forward / backward.
  const noteSearch = document.createElement('div');
  noteSearch.className = 'note-search';
  noteSearch.setAttribute('role', 'search');
  const noteSearchIcon = document.createElement('span');
  noteSearchIcon.className = 'note-search-icon';
  noteSearchIcon.textContent = '⌕';
  noteSearchIcon.setAttribute('aria-hidden', 'true');
  const noteSearchInput = document.createElement('input');
  noteSearchInput.type = 'search';
  noteSearchInput.className = 'note-search-input';
  noteSearchInput.placeholder = 'Find in note…';
  noteSearchInput.setAttribute('aria-label', 'Find in current note');
  noteSearchInput.title = 'Find in current note (Enter for next, Shift+Enter for previous)';
  const noteSearchCount = document.createElement('output');
  noteSearchCount.className = 'note-search-count';
  noteSearchCount.setAttribute('aria-live', 'polite');
  noteSearch.append(noteSearchIcon, noteSearchInput, noteSearchCount);
  formatBar.appendChild(noteSearch);

  let searchMatches = [];
  let activeSearchMatch = 0;

  function collectSearchMatches() {
    const query = noteSearchInput.value;
    searchMatches = [];
    if (!query) return;
    const haystack = ta.value.toLocaleLowerCase();
    const needle = query.toLocaleLowerCase();
    if (!needle) return;
    let from = 0;
    while (from <= haystack.length - needle.length) {
      const start = haystack.indexOf(needle, from);
      if (start < 0) break;
      searchMatches.push({ start, end: start + query.length });
      from = start + Math.max(needle.length, 1);
    }
  }

  // Select [start,end] and bring it into view. Counts hard newlines, so a long
  // soft-wrapped paragraph lands near rather than exactly on the target — good
  // enough to orient by, and the behaviour find-in-note has always had.
  // Scroll only. Kept separate from selecting because mirroring a preview selection
  // must not touch the textarea's own selection — that would need focus, which would
  // collapse the selection the reader is copying from.
  function scrollOffsetIntoView(start) {
    const line = ta.value.slice(0, start).split('\n').length - 1;
    const lineHeight = Number.parseFloat(getComputedStyle(ta).lineHeight) || 24;
    ta.scrollTop = Math.max(0, line * lineHeight - ta.clientHeight / 3);
    backdrop.scrollTop = ta.scrollTop;
  }

  // Scroll a rendered <mark> into view by MEASURING it.
  //
  // Counting hard newlines and multiplying by line-height is wrong whenever a source
  // line wraps, and in a table-heavy note every row is one enormous line: a mark 1876px
  // down was being scrolled to 836px, i.e. a whole screen short, so the highlight was
  // real but off-screen. The backdrop is a pixel-exact mirror of the textarea — same
  // text, same font, same wrapping — so the mark's own geometry is the true answer.
  function scrollMarkIntoView(selector) {
    const mark = backdrop.querySelector(selector);
    if (!mark) return false;
    const markRect = mark.getBoundingClientRect();
    const baseRect = backdrop.getBoundingClientRect();
    const top = (markRect.top - baseRect.top) + backdrop.scrollTop;
    ta.scrollTop = Math.max(0, top - ta.clientHeight / 3);
    backdrop.scrollTop = ta.scrollTop;
    return true;
  }

  function scrollToOffset(start, end = start) {
    ta.setSelectionRange(start, end);
    scrollOffsetIntoView(start);
  }

  function scrollToSearchMatch() {
    if (!searchMatches.length) return;
    const match = searchMatches[activeSearchMatch];
    ta.setSelectionRange(match.start, match.end);
    // Measure the rendered hit; fall back to line counting only if it is not
    // painted yet (callers render highlights first, so that is the rare path).
    if (!scrollMarkIntoView('mark.note-search-hit.active')) scrollOffsetIntoView(match.start);
  }

  function updateNoteSearch({ reset = false, scroll = false } = {}) {
    collectSearchMatches();
    if (reset || activeSearchMatch >= searchMatches.length) activeSearchMatch = 0;
    const hasQuery = !!noteSearchInput.value;
    noteSearchCount.hidden = !hasQuery;
    noteSearchCount.textContent = hasQuery
      ? (searchMatches.length ? `${activeSearchMatch + 1}/${searchMatches.length}` : '0/0')
      : '';
    noteSearch.classList.toggle('no-match', hasQuery && !searchMatches.length);
    renderHighlights();
    if (scroll) scrollToSearchMatch();
  }

  noteSearchInput.addEventListener('input', () => updateNoteSearch({ reset: true, scroll: true }));
  noteSearchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      noteSearchInput.value = '';
      updateNoteSearch({ reset: true });
      ta.focus();
      return;
    }
    if (e.key !== 'Enter' || !searchMatches.length) return;
    e.preventDefault();
    activeSearchMatch = (activeSearchMatch + (e.shiftKey ? -1 : 1) + searchMatches.length) % searchMatches.length;
    updateNoteSearch({ scroll: true });
  });
  editPane.append(titleRow, formatBar, bodyWrap);
  const attachBar = document.createElement('div');
  attachBar.className = 'attachments-bar';
  editPane.append(attachBar, statusRow); // chips under the body; metadata + save state share the footer
  const preview = document.createElement('div');
  preview.className = 'preview';

  // Shown when the reader types, pastes or drags a file into the reading view, where it
  // would otherwise go nowhere (a dropped file even opened in a new tab). It sits just
  // under the « button and offers the same thing: bring the editor back.
  const editHint = document.createElement('div');
  editHint.className = 'edit-hidden-hint';
  editHint.hidden = true;
  editHint.setAttribute('role', 'status');
  const editHintText = document.createElement('span');
  editHintText.textContent = 'Reading mode hides the editor.';
  const editHintShow = document.createElement('button');
  editHintShow.type = 'button';
  editHintShow.className = 'edit-hidden-hint-show';
  editHintShow.textContent = '« Show editor';
  editHint.append(editHintText, editHintShow);

  split.append(editPane, preview, editHint);
  panes.initEditSplitter(split); // draggable edit/preview divider — restores the saved ratio
  split.classList.toggle('edit-collapsed', panes.isEditCollapsed());

  // Preview-only is a reading mode: the edit pane (incl. the title field) is hidden by CSS
  // and the title shows via the preview heading — here we only toggle the reading hint.
  // (Hoisted so the viewBtn click handler above can call it; run once now for initial state.)
  function syncPreviewLock() {
    readingHint.hidden = !panes.isEditCollapsed();
    if (!panes.isEditCollapsed()) hideEditHint();
  }

  // --- The "editor is hidden" hint: when it shows, and what it reacts to. ---
  const EDIT_HINT_MS = 6000;
  let editHintTimer = null;
  let lastPulse = 0;
  let hintHovered = false;
  let hintFocused = false;
  const readingOnly = () => panes.isEditCollapsed() && !readOnly && !destroyed;

  // Point the arrow at « only when it sits right above the reading view: once the editor
  // bar wraps onto several rows, other buttons are in between and it would point at one.
  function placeEditHint() {
    const button = viewBtn.getBoundingClientRect();
    const area = split.getBoundingClientRect();
    const above = button.width > 0 && area.top - button.bottom < 24;
    editHint.classList.toggle('no-arrow', !above);
    editHint.style.left = above ? `${Math.max(8, Math.round(button.left + button.width / 2 - area.left - 18))}px` : '';
  }
  // The hint stays while the reader is reaching for its button.
  function armEditHintTimer() {
    clearTimeout(editHintTimer);
    editHintTimer = hintHovered || hintFocused ? null : setTimeout(hideEditHint, EDIT_HINT_MS);
  }
  function showEditHint() {
    if (!readingOnly()) return;
    editHint.hidden = false;
    placeEditHint();
    // Draw the eye to the « button too, but not on every key of a burst.
    const now = Date.now();
    if (now - lastPulse > 1500) {
      lastPulse = now;
      viewBtn.classList.remove('attention');
      void viewBtn.offsetWidth; // restart the animation
      viewBtn.classList.add('attention');
    }
    armEditHintTimer();
  }
  function hideEditHint() {
    clearTimeout(editHintTimer);
    editHintTimer = null;
    editHint.hidden = true;
    hintHovered = false;
    hintFocused = false;
    viewBtn.classList.remove('attention');
  }
  editHintShow.addEventListener('click', () => {
    if (panes.isEditCollapsed()) toggleEditPane();
    ta.focus();
  });
  // A resize, or the note list shown or hidden, can wrap the editor bar under it.
  const hintLayoutRO = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => { if (!editHint.hidden) placeEditHint(); })
    : null;
  hintLayoutRO?.observe(bar);
  hintLayoutRO?.observe(split);
  editHint.addEventListener('pointermove', () => { if (!hintHovered) { hintHovered = true; armEditHintTimer(); } });
  editHint.addEventListener('pointerleave', () => { hintHovered = false; if (!editHint.hidden) armEditHintTimer(); });
  editHint.addEventListener('focusin', () => { hintFocused = true; armEditHintTimer(); });
  editHint.addEventListener('focusout', (e) => {
    if (editHint.contains(e.relatedTarget)) return;
    hintFocused = false;
    if (!editHint.hidden) armEditHintTimer();
  });

  // Where a typed character or a paste would have been meant for the note: anywhere in the
  // editor or the note list except a field that takes text itself. After a click into the
  // reading view — or on "+ New note", which rebuilds the editor — focus is left on the
  // page itself, so there it is the last press that tells.
  const TEXT_ENTRY = 'input, textarea, select, [contenteditable=""], [contenteditable="true"]';
  // Enter, Backspace and Delete already do something on these (open, activate, delete notes).
  const OWN_KEYS = 'button, a[href], summary, [role="button"], [tabindex], #note-list';
  function aimedAtNote(target, { character }) {
    if (!(target instanceof Element) || !lightbox.hidden) return false;
    if (target === document.body || target === document.documentElement) return lastPressAtNote;
    if (target.closest(TEXT_ENTRY)) return false;
    if (!container.contains(target) && !target.closest('#note-list')) return false;
    return character || !target.closest(OWN_KEYS);
  }
  const onNote = (target) => container.contains(target) || !!target?.closest?.('#note-list');
  const onHintPointerDown = (e) => { lastPressAtNote = onNote(e.target); };
  const onHintFocusIn = (e) => { if (!onNote(e.target)) lastPressAtNote = false; };
  const onHintKeydown = (e) => {
    if (!readingOnly() || e.defaultPrevented || typeof e.key !== 'string') return;
    if (e.key === 'Escape') { if (!editHint.hidden) hideEditHint(); return; }
    // Shortcuts are left alone (a paste arrives as its own event), but AltGr — Ctrl+Alt on
    // Windows — and Option on a Mac are how many keyboards type @, € or {.
    const optionOnMac = e.altKey && !e.ctrlKey && !e.metaKey && isMac();
    if ((e.ctrlKey || e.metaKey || e.altKey) && !e.getModifierState?.('AltGraph') && !optionOnMac) return;
    const character = (e.key.length === 1 && e.key !== ' ') || e.key === 'Process' || e.isComposing;
    const editing = e.key === 'Enter' || e.key === 'Backspace' || e.key === 'Delete';
    if ((character || editing) && aimedAtNote(e.target, { character })) showEditHint();
  };
  const onHintPaste = (e) => {
    if (readingOnly() && aimedAtNote(e.target, { character: true })) showEditHint();
  };
  document.addEventListener('pointerdown', onHintPointerDown, true);
  document.addEventListener('focusin', onHintFocusIn, true);
  document.addEventListener('keydown', onHintKeydown);
  document.addEventListener('paste', onHintPaste);
  // A file dragged over the reading view: refuse it, which also keeps Chrome from opening
  // it in a new tab, and say why. With the drop refused Chrome never delivers it, so the
  // hint shows while the file is dragged over.
  // A photo dragged within the page also lists 'Files'; only a drag from outside is a file
  // the reader meant to add.
  let dragFromPage = false;
  const onHintDragStart = () => { dragFromPage = true; };
  const onHintDragEnd = () => { dragFromPage = false; };
  document.addEventListener('dragstart', onHintDragStart, true);
  document.addEventListener('dragend', onHintDragEnd, true);
  const carriesFiles = (e) => !dragFromPage && [...(e.dataTransfer?.types || [])].includes('Files');
  split.addEventListener('dragover', (e) => {
    if (!readingOnly() || !carriesFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'none';
    showEditHint();
  });
  split.addEventListener('drop', (e) => {
    if (readingOnly() && carriesFiles(e)) e.preventDefault();
  });
  syncPreviewLock();

  // Live size meter — a note is stored inside a bookmark URL, so it must stay
  // under the sync byte cap. Shown only when the caller supplies a `measure` fn.
  // It lives outside the refresh-managed content so a re-render never wipes it.
  let sizeBadge = null;
  if (measure) {
    sizeBadge = document.createElement('div');
    sizeBadge.className = 'preview-size';
    sizeBadge.title = "This note's compressed size inside its bookmark URL. Over the cap it won't sync across devices.";
    preview.appendChild(sizeBadge);
  }
  const content = document.createElement('div');
  content.className = 'preview-content';
  // Selecting a word in the preview offers to read it aloud, even with readings off.
  const pronounce = createPronounceBar({
    root: content,
    isActive: () => true,
    // For saying a selection back: the same dictionary and word-cutting the readings use,
    // loaded on demand when practising even if ruby annotations are turned off.
    readingOf: (word) => phonetics?.readingOf?.(word) || null,
    segmenter: () => phonetics?.practiceSegmenter?.() || phonetics?.segmenter?.() || null,
    ensurePracticeLanguage: (lang) => phonetics?.ensurePracticeLanguage?.(lang),
  });
  preview.appendChild(content);

  // Zoom bar, pinned to the foot of the preview. Appended after the content so it is the
  // last flex item, which is what puts it at the bottom when a note is shorter than the
  // pane. The level is the READER's preference, so it is handed back to the host to persist
  // rather than kept here — this editor is rebuilt on every note switch.
  const zoomBar = createZoomBar(preview, content, {
    value: previewZoom?.value,
    onChange: (zoom) => {
      previewZoom?.onChange?.(zoom);
      refitAutoTables();
    },
  });

  // Preview image lightbox. Event delegation on `content` survives every Markdown
  // refresh (including the later Drive-image replacement).
  const lightbox = document.createElement('div');
  lightbox.className = 'image-lightbox';
  lightbox.hidden = true;
  lightbox.setAttribute('role', 'dialog');
  lightbox.setAttribute('aria-modal', 'true');
  lightbox.setAttribute('aria-label', 'Enlarged note image');
  const lightboxButton = (className, text, label) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = className;
    button.textContent = text;
    button.setAttribute('aria-label', label);
    return button;
  };
  // − 100% + at the top, previous/next at the sides: the controls of a photo viewer.
  const lightboxBar = document.createElement('div');
  lightboxBar.className = 'image-lightbox-bar';
  const lightboxZoomOut = lightboxButton('image-lightbox-zoom-out', '−', 'Zoom out');
  const lightboxZoom = document.createElement('output');
  lightboxZoom.className = 'image-lightbox-zoom';
  lightboxZoom.setAttribute('aria-live', 'polite');
  const lightboxZoomIn = lightboxButton('image-lightbox-zoom-in', '+', 'Zoom in');
  // Draw on the photo. Only for a note's own photos in an editable note: a diagram is
  // drawn from its code, and a remote image has no attachment to replace.
  const lightboxEdit = lightboxButton('image-lightbox-edit', '✏️ Edit', 'Edit this photo — draw, highlight or add text on it');
  lightboxEdit.hidden = true;
  lightboxBar.append(lightboxZoomOut, lightboxZoom, lightboxZoomIn, lightboxEdit);
  const lightboxClose = lightboxButton('image-lightbox-close', '×', 'Close enlarged image');
  const lightboxPrev = lightboxButton('image-lightbox-nav prev', '‹', 'Previous image');
  const lightboxNext = lightboxButton('image-lightbox-nav next', '›', 'Next image');
  const lightboxCount = document.createElement('div');
  lightboxCount.className = 'image-lightbox-count';
  const lightboxImage = document.createElement('img');
  lightboxImage.className = 'image-lightbox-image';
  lightbox.append(lightboxBar, lightboxClose, lightboxPrev, lightboxNext, lightboxCount, lightboxImage);
  let lightboxOpener = null;
  let lightboxIndex = -1;
  let lightboxScale = 1;
  let lightboxPanX = 0;
  let lightboxPanY = 0;
  let lightboxDrag = null;

  function applyLightboxTransform() {
    const pan = lightboxPanX || lightboxPanY
      ? `translate3d(${Math.round(lightboxPanX)}px, ${Math.round(lightboxPanY)}px, 0) `
      : '';
    lightboxImage.style.transform = `${pan}scale(${lightboxScale})`;
  }

  // The image's fitted size, before any zoom. offsetWidth/Height are layout sizes, which
  // a transform never changes. The transformed box (getBoundingClientRect) is no good
  // here: the transform transition is still at its START when a wheel step measures it,
  // so dividing that box by the new scale gave a size one step stale — the pan clamp
  // then yanked the image back toward the middle and every zoom step lurched.
  function lightboxBaseSize() {
    return { width: lightboxImage.offsetWidth, height: lightboxImage.offsetHeight };
  }

  function clampLightboxPan() {
    // jsdom reports zeroes, so tests retain the raw drag delta while real browser
    // views stay bounded to the image edges.
    const { width: baseWidth, height: baseHeight } = lightboxBaseSize();
    const viewportWidth = lightbox.clientWidth || window.innerWidth;
    const viewportHeight = lightbox.clientHeight || window.innerHeight;
    if (!baseWidth || !baseHeight || !viewportWidth || !viewportHeight) return;
    const maxX = Math.max(0, (baseWidth * lightboxScale - viewportWidth) / 2);
    const maxY = Math.max(0, (baseHeight * lightboxScale - viewportHeight) / 2);
    lightboxPanX = Math.min(maxX, Math.max(-maxX, lightboxPanX));
    lightboxPanY = Math.min(maxY, Math.max(-maxY, lightboxPanY));
  }

  function endLightboxDrag(event) {
    if (!lightboxDrag || (event?.pointerId != null && event.pointerId !== lightboxDrag.pointerId)) return;
    if (event?.pointerId != null && lightboxImage.hasPointerCapture?.(event.pointerId)) {
      lightboxImage.releasePointerCapture(event.pointerId);
    }
    lightboxDrag = null;
    lightboxImage.classList.remove('dragging');
  }

  // Choose between containing the image and fitting it to the width. Contain scales by
  // whichever axis binds first, which for a full-page capture (1:6.4 and taller) is
  // always the height — leaving a sliver of unreadable text. Decided by measurement
  // rather than a fixed aspect threshold, because "too narrow to read" depends on the
  // viewport: the same image is fine on a tall thin window and useless on a short wide one.
  function updateLightboxFit() {
    const decision = shouldFitWidth(
      lightboxImage.naturalWidth,
      lightboxImage.naturalHeight,
      (lightbox.clientWidth || window.innerWidth) * 0.94,
      (lightbox.clientHeight || window.innerHeight) * 0.9,
    );
    if (decision === null) return; // not measurable yet; keep whatever is applied
    lightboxImage.classList.toggle('fit-width', decision);
  }

  // Whether the image currently extends past the viewport, per axis. Panning keys off
  // this rather than off the zoom level: a width-fitted capture overflows vertically at
  // scale 1, where a scale>1 test would refuse to move.
  function lightboxOverflow() {
    const { width, height } = lightboxBaseSize();
    const viewportWidth = lightbox.clientWidth || window.innerWidth;
    const viewportHeight = lightbox.clientHeight || window.innerHeight;
    // jsdom reports zeroes for every box, and an unmeasurable image must not silently
    // become unpannable. Fall back to the zoom level, which is what this used to test
    // and is still true in a real browser: magnifying past the fitted size overflows.
    if (!width || !height || !viewportWidth || !viewportHeight) {
      const zoomed = lightboxScale > 1;
      return { x: zoomed, y: zoomed, any: zoomed };
    }
    const x = width * lightboxScale > viewportWidth + 1;
    const y = height * lightboxScale > viewportHeight + 1;
    return { x, y, any: x || y };
  }

  // How far this image can usefully be magnified. Scale 1 is the FITTED size, not
  // actual pixels: the lightbox shrinks a large photo to 94vw/90vh, so a detailed
  // image is already being displayed below its own resolution at 1. A flat ceiling
  // put real detail out of reach on exactly those images. This raises the ceiling to
  // twice 1:1 for them, and never lowers it — a small diagram keeps the full 5x it
  // has always had, since magnifying past 1:1 is still what a reader wants there.
  const LIGHTBOX_MIN_MAX_SCALE = 5;
  const LIGHTBOX_MAX_SCALE = 8;
  function maxLightboxScale() {
    const natural = lightboxImage.naturalWidth;
    const fitted = lightboxBaseSize().width;
    if (!natural || !fitted) return LIGHTBOX_MIN_MAX_SCALE; // jsdom / not yet laid out
    return Math.min(LIGHTBOX_MAX_SCALE, Math.max(LIGHTBOX_MIN_MAX_SCALE, (natural / fitted) * 2));
  }

  // Zooming out stops at half the fitted size — or, for a capture far taller than the
  // window, at the size that shows all of it, so the wheel can take in the whole page
  // and then zoom back in on the part under the pointer.
  const LIGHTBOX_MIN_SCALE = 0.5;
  function minLightboxScale() {
    const { width, height } = lightboxBaseSize();
    const viewportWidth = lightbox.clientWidth || window.innerWidth;
    const viewportHeight = lightbox.clientHeight || window.innerHeight;
    if (!width || !height || !viewportWidth || !viewportHeight) return LIGHTBOX_MIN_SCALE;
    return Math.min(LIGHTBOX_MIN_SCALE, viewportWidth / width, viewportHeight / height);
  }

  // `anchor` is a point in client coordinates to hold still — the pointer, for a wheel
  // zoom — so the part being looked at grows in place instead of sliding away toward
  // the edge, as zooming about the image's centre made it do. Not rounded: a touchpad's
  // small steps rounded back to the same 1% and the zoom stuck.
  function setLightboxScale(value, anchor) {
    const previous = lightboxScale;
    lightboxScale = Math.min(maxLightboxScale(), Math.max(minLightboxScale(), value));
    const box = anchor && previous ? lightbox.getBoundingClientRect() : null;
    if (box && box.width && box.height) {
      // The image is centred in the lightbox, so its unpanned centre is the box's.
      const dx = anchor.x - (box.left + box.width / 2);
      const dy = anchor.y - (box.top + box.height / 2);
      const ratio = lightboxScale / previous;
      lightboxPanX = dx - (dx - lightboxPanX) * ratio;
      lightboxPanY = dy - (dy - lightboxPanY) * ratio;
    }
    applyLightboxTransform();
    const overflow = lightboxOverflow();
    if (!overflow.any) {
      lightboxPanX = 0;
      lightboxPanY = 0;
      endLightboxDrag();
    }
    lightboxImage.classList.toggle('pannable', overflow.any);
    applyLightboxTransform();
    clampLightboxPan();
    applyLightboxTransform();
    lightboxZoom.value = `${Math.round(lightboxScale * 100)}%`;
    lightboxZoom.textContent = lightboxZoom.value;
  }

  // One wheel notch, or one press of − / +.
  const LIGHTBOX_ZOOM_STEP = 1.15;
  // The buttons and keys zoom about the middle of the window, which they leave in place.
  function zoomLightboxBy(steps) {
    const box = lightbox.getBoundingClientRect();
    setLightboxScale(lightboxScale * LIGHTBOX_ZOOM_STEP ** steps, { x: box.left + box.width / 2, y: box.top + box.height / 2 });
  }

  function closeLightbox() {
    if (lightbox.hidden) return;
    endLightboxDrag();
    lightbox.hidden = true;
    lightboxImage.removeAttribute('src');
    lightboxPanX = 0;
    lightboxPanY = 0;
    setLightboxScale(1);
    lightboxOpener?.focus?.();
    lightboxOpener = null;
    lightboxIndex = -1;
  }

  function openLightbox(img, options) {
    showInLightbox(img.currentSrc || img.src, img.alt || 'Enlarged note image', img, options);
  }

  // A diagram opens in the same viewer as a photo, as an image of itself sized to the
  // window: the viewer's fit, zoom, pan and keyboard handling then all apply unchanged.
  function openDiagramLightbox(box, options) {
    const svg = box.querySelector('svg');
    const src = svg && diagramImageUrl(svg, window.innerWidth * 0.94, window.innerHeight * 0.9);
    if (src) showInLightbox(src, 'Enlarged diagram', box, { ...options, diagram: true });
  }

  // Every photo and diagram in the preview, in reading order: what previous/next step
  // through. Looked up afresh each step, since the preview re-renders as the note does.
  const enlargeables = () => [...content.querySelectorAll(ENLARGEABLE)];
  function updateLightboxNav() {
    const count = enlargeables().length;
    const many = count > 1 && lightboxIndex !== -1;
    lightboxPrev.hidden = !many || lightboxIndex === 0;
    lightboxNext.hidden = !many || lightboxIndex >= count - 1;
    lightboxCount.hidden = !many;
    lightboxCount.textContent = many ? `${lightboxIndex + 1} / ${count}` : '';
  }
  function stepLightbox(direction) {
    const items = enlargeables();
    // The image opened, if the preview still has it; where it was, if it re-rendered.
    const at = items.indexOf(lightboxOpener);
    const target = items[(at !== -1 ? at : lightboxIndex) + direction];
    if (lightboxIndex !== -1 && target) openEnlargeable(target, { refocus: false });
  }

  function showInLightbox(src, alt, opener, { diagram = false, refocus = true } = {}) {
    lightboxOpener = opener;
    lightboxIndex = enlargeables().indexOf(opener);
    updateLightboxNav();
    lightboxImage.src = src;
    lightboxImage.alt = alt;
    // Diagrams are drawn on a transparent background, which the dark backdrop would swallow.
    lightboxImage.classList.toggle('diagram', diagram);
    lightboxEdit.hidden = readOnly || diagram || !opener?.dataset?.owlImg;
    lightbox.setAttribute('aria-label', diagram ? 'Enlarged diagram' : 'Enlarged note image');
    lightboxImage.draggable = false;
    lightbox.hidden = false;
    lightboxPanX = 0;
    lightboxPanY = 0;
    // naturalWidth is only known once decoded. A cached image is already complete and
    // fires no load event, so fit now AND on load rather than relying on either alone.
    updateLightboxFit();
    setLightboxScale(1);
    if (!lightboxImage.complete) {
      lightboxImage.addEventListener('load', () => {
        if (lightbox.hidden) return;
        updateLightboxFit();
        setLightboxScale(lightboxScale);
      }, { once: true });
    }
    // Stepping keeps focus on the arrow pressed, so it can be pressed again.
    if (refocus) lightboxClose.focus();
  }

  const OWL_ATT_SRC_RE = /^data:image\/gif;base64,owlAtt([A-Za-z0-9]+)x$/;

  function decoratePreviewImages(root) {
    // Hydrate owl-img stand-ins directly onto rendered <img> elements so multi-MB data
    // URIs never pass through placeholder regexes, linkify, marked, DOMPurify, HTML
    // parsing, or Map hashing.
    let idBySrc = null;
    const seen = new Map();
    for (const img of root.querySelectorAll('img')) {
      img.decoding = 'async';
      img.tabIndex = 0;
      img.title = img.title || 'Click to enlarge';
      img.setAttribute('role', 'button');
      img.setAttribute('aria-label', `Enlarge ${img.alt || 'note image'}`);
      const rawSrc = img.getAttribute('src') || '';
      const standIn = OWL_ATT_SRC_RE.exec(rawSrc);
      let id = null;
      if (standIn) {
        id = standIn[1];
        const att = attById(id);
        const src = loadedImageData.get(id) || att?.dataUri;
        if (src) img.setAttribute('src', src);
      } else {
        if (!idBySrc) {
          idBySrc = new Map();
          for (const att of atts) {
            const src = loadedImageData.get(att.id) || att.dataUri;
            if (src) idBySrc.set(src, att.id);
          }
        }
        id = idBySrc.get(rawSrc) || null;
      }
      if (!id) continue;
      img.dataset.owlImg = id;
      img.dataset.owlImgNth = String(seen.get(id) || 0);
      seen.set(id, (seen.get(id) || 0) + 1);
    }
  }

  const ENLARGEABLE = 'img, .mermaid-diagram[role="button"]';
  function openEnlargeable(target, options) {
    if (target.matches('img')) openLightbox(target, options);
    else openDiagramLightbox(target, options);
  }

  content.addEventListener('click', (e) => {
    const target = e.target.closest?.(ENLARGEABLE);
    if (!target || !content.contains(target)) return;
    // A diagram's labels are selectable text; finishing a drag-select over one is not
    // a request to enlarge it.
    if (!target.matches('img') && window.getSelection?.()?.isCollapsed === false) return;
    e.preventDefault();
    e.stopPropagation();
    openEnlargeable(target);
  });
  content.addEventListener('keydown', (e) => {
    const target = e.target.closest?.(ENLARGEABLE);
    if (!target || !content.contains(target) || (e.key !== 'Enter' && e.key !== ' ')) return;
    e.preventDefault();
    openEnlargeable(target);
  });

  // The source range currently mirrored from a preview selection, or null.
  let linkedRange = null;
  const clearLinked = () => { if (linkedRange) { linkedRange = null; renderHighlights(); } };

  // Selecting in the preview mirrors that text in the source, side by side. The
  // textarea is deliberately NOT focused: the reader is usually selecting in order
  // to copy, and taking focus would collapse their selection and make Ctrl+C copy
  // the wrong pane. The mirrored range is painted into the highlight backdrop
  // instead, which is visible whether or not the textarea has focus.
  // Bound to the preview element, not to document's `selectionchange`: a document
  // listener outlives the editor that added it, and the app renders a new editor per
  // note, so every selection anywhere would re-lex the note once per editor ever
  // created. mouseup is where a drag-select finishes anyway.
  content.addEventListener('mouseup', () => {
    if (destroyed) return;
    clearRevealed();
    if (readOnly) return;
    const sel = window.getSelection?.();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) { clearLinked(); return; }
    const bodyEl = content.querySelector('.preview-body');
    const domRange = sel.getRangeAt(0);
    if (!bodyEl || !bodyEl.contains(domRange.commonAncestorContainer)) { clearLinked(); return; }
    const anchor = domRange.startContainer.nodeType === 3
      ? domRange.startContainer.parentElement : domRange.startContainer;
    const index = blockIndexOf(bodyEl, anchor);
    const block = index < 0 ? null : blockRanges(ta.value)[index];
    if (!block) { clearLinked(); return; }
    // Exact or nothing. A highlight on merely similar text cannot be told apart
    // from a correct one by looking, so a miss must stay silent.
    const spot = locateSelection(ta.value, block, sel.toString());
    if (!spot) { clearLinked(); return; }
    linkedRange = spot;
    renderHighlights();
    if (!scrollMarkIntoView('mark.note-linked-hit')) scrollOffsetIntoView(spot.start);
  });

  // And the other way round: a selection in the source lights up the same text in the
  // preview and brings it into view. Painted by the CSS Highlight API, so the preview's
  // DOM and the textarea's own selection are both left alone. Exact or nothing here too:
  // a part of the selection that cannot be placed stays unlit.
  const MIRROR_HIGHLIGHT = 'owl-note-mirror';
  let mirrored = null; // { start, end }: the source selection now shown in the preview

  function clearMirror() {
    if (!mirrored) return;
    mirrored = null;
    globalThis.CSS?.highlights?.delete(MIRROR_HIGHLIGHT);
  }

  // Left where it is when the text is already in view, so that selecting in order to
  // edit does not make the preview jump.
  function bringIntoPreview(range) {
    const box = range.getBoundingClientRect?.();
    if (!box || !(box.width || box.height)) return; // inside a collapsed section
    const pane = preview.getBoundingClientRect();
    if (box.top < pane.top || box.bottom > pane.bottom) {
      preview.scrollTop += box.top - pane.top - preview.clientHeight / 3;
    }
    // A wide table or a long code line scrolls within itself.
    for (let el = range.startContainer.parentElement; el && el !== preview; el = el.parentElement) {
      if (el.scrollWidth <= el.clientWidth) continue;
      const inner = el.getBoundingClientRect();
      if (box.left < inner.left || box.right > inner.right) el.scrollLeft += box.left - inner.left - el.clientWidth / 3;
    }
  }

  function paintMirror({ scroll }) {
    if (!mirrored) return;
    const registry = globalThis.CSS?.highlights;
    if (!registry || typeof Highlight !== 'function') return;
    const bodyEl = content.querySelector('.preview-body');
    const ranges = [];
    blockRanges(ta.value).forEach((block, index) => {
      if (block.end <= mirrored.start || block.start >= mirrored.end) return;
      for (const range of locateRendered(bodyEl?.children[index], ta.value, block, mirrored) || []) ranges.push(range);
    });
    if (!ranges.length) { registry.delete(MIRROR_HIGHLIGHT); return; }
    const mark = new Highlight();
    for (const range of ranges) mark.add(range);
    registry.set(MIRROR_HIGHLIGHT, mark);
    if (scroll) bringIntoPreview(ranges[0]);
  }

  function mirrorSelection() {
    if (destroyed) return;
    const start = ta.selectionStart;
    const end = ta.selectionEnd;
    // Nothing to place: no selection, one the reader cannot see, or the whole note.
    if (readOnly || document.activeElement !== ta || !(end > start)
      || (!ta.value.slice(0, start).trim() && !ta.value.slice(end).trim())) { clearMirror(); return; }
    if (mirrored && mirrored.start === start && mirrored.end === end) return; // the same one: a key let go
    clearRevealed();
    clearLinked(); // the preview's own selection ended when this one began
    mirrored = { start, end };
    paintMirror({ scroll: true });
  }

  // A drag can end outside the textarea, and a click inside an old selection collapses
  // it only after mouseup: so the mouse is read wherever it is let go, a moment later.
  ta.addEventListener('mousedown', () => {
    document.addEventListener('mouseup', () => setTimeout(mirrorSelection, 0), { once: true });
  });
  ta.addEventListener('keyup', mirrorSelection);
  // An unfocused textarea shows no selection, so the preview shows none for it either.
  // Another window taking over is not that: the textarea is still the active element
  // and still shows its selection, greyed.
  ta.addEventListener('blur', () => { if (document.activeElement !== ta) clearMirror(); });

  // A note opened from a search result lands on the keyword, the same way a preview
  // selection is mirrored into the source: painted and scrolled to in both panes, with
  // keyboard focus left alone. Focusing the textarea with the word selected would let
  // the next key typed replace it.
  //
  // Remembered rather than done once, because the note keeps moving after it opens.
  // Images and diagrams arrive late and push the keyword down, and a Drive image rebuilds
  // the preview outright. Until the reader touches the panes (`follow`), each of those
  // brings the keyword back.
  const KEYWORD_HIGHLIGHT = 'owl-note-keyword';
  let revealed = null; // { query, block, follow }

  function revealKeyword(query) {
    clearRevealed();
    const spot = findKeyword(ta.value, query);
    if (!spot) return; // matched on the title alone: nothing in the body to jump to
    const block = blockRanges(ta.value).findIndex((b) => spot.start >= b.start && spot.start < b.end);
    revealed = { query, block, follow: true };
    linkedRange = spot;
    ta.setSelectionRange(spot.start, spot.start); // Tab into the editor lands here too
    renderHighlights();
    showRevealed();
  }

  function clearRevealed() {
    if (!revealed) return;
    revealed = null;
    globalThis.CSS?.highlights?.delete(KEYWORD_HIGHLIGHT);
    clearLinked();
  }

  function showRevealed() {
    if (!revealed) return;
    const bodyEl = content.querySelector('.preview-body');
    const blockEl = bodyEl?.children[revealed.block];
    // Its own block first, so both panes show the same occurrence. The first match in the
    // source may not be visible at all (a link's URL), so then any place it does read.
    const range = keywordRange(blockEl, revealed.query) || keywordRange(bodyEl, revealed.query);
    if (range && typeof Highlight === 'function') globalThis.CSS?.highlights?.set(KEYWORD_HIGHLIGHT, new Highlight(range));
    else globalThis.CSS?.highlights?.delete(KEYWORD_HIGHLIGHT);
    if (!revealed.follow) return;
    if (!scrollMarkIntoView('mark.note-linked-hit')) scrollOffsetIntoView(linkedRange.start);
    // A range with no box is text hidden in a collapsed section: its block is the nearest
    // thing to show. So is a keyword that only exists in the source, like an image's alt.
    const box = [range, blockEl].map((t) => t?.getBoundingClientRect?.()).find((r) => r && (r.width || r.height));
    if (!box) return;
    preview.scrollTop += box.top - preview.getBoundingClientRect().top - preview.clientHeight / 3;
    // A wide table or a long code line scrolls within itself; the word can be off to the side.
    for (let el = range?.startContainer.parentElement; el && el !== preview; el = el.parentElement) {
      if (el.scrollWidth > el.clientWidth) el.scrollLeft += box.left - el.getBoundingClientRect().left - el.clientWidth / 3;
    }
  }

  for (const type of ['wheel', 'pointerdown', 'keydown']) {
    split.addEventListener(type, () => { if (revealed) revealed.follow = false; }, { passive: true });
  }
  const revealRO = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => { if (revealed?.follow) showRevealed(); })
    : null;
  revealRO?.observe(content);

  lightboxClose.addEventListener('click', closeLightbox);
  lightbox.addEventListener('click', (e) => { if (e.target === lightbox) closeLightbox(); });
  // The wheel always zooms, toward the pointer, by as much as it turned: a mouse notch
  // (100px) is one 15% step and a touchpad's small deltas make small steps, so both
  // glide. Scrolling instead whenever the image overflowed meant that, once zoomed in,
  // only ctrl+wheel zoomed any further. Moving around is a drag (pointerdown below); a
  // tall capture can also be zoomed out whole and back in on the part wanted.
  lightbox.addEventListener('wheel', (e) => {
    if (lightbox.hidden) return;
    e.preventDefault(); // ctrl+wheel and a touchpad pinch included: never the page's own zoom
    // Capped at one notch, so a wheel set to scroll many lines at a time still steps.
    const delta = Math.max(-100, Math.min(100, e.deltaY));
    if (!delta) return;
    setLightboxScale(lightboxScale * LIGHTBOX_ZOOM_STEP ** (-delta / 100), { x: e.clientX, y: e.clientY });
  }, { passive: false });
  lightboxEdit.addEventListener('click', () => {
    const img = lightboxOpener;
    if (!img?.dataset?.owlImg) return;
    const { owlImg: id, owlImgNth: nth } = img.dataset;
    const src = img.getAttribute('src');
    closeLightbox();
    editImage(id, { nth: Number(nth) || 0, src });
  });
  lightboxZoomOut.addEventListener('click', () => zoomLightboxBy(-1));
  lightboxZoomIn.addEventListener('click', () => zoomLightboxBy(1));
  lightboxPrev.addEventListener('click', () => stepLightbox(-1));
  lightboxNext.addEventListener('click', () => stepLightbox(1));
  lightboxImage.addEventListener('dragstart', (e) => e.preventDefault());
  lightboxImage.addEventListener('pointerdown', (e) => {
    if (!lightboxOverflow().any || e.button !== 0) return;
    e.preventDefault();
    lightboxDrag = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      panX: lightboxPanX,
      panY: lightboxPanY,
    };
    lightboxImage.setPointerCapture?.(e.pointerId);
    lightboxImage.classList.add('dragging');
  });
  lightboxImage.addEventListener('pointermove', (e) => {
    if (!lightboxDrag || (e.pointerId != null && e.pointerId !== lightboxDrag.pointerId)) return;
    e.preventDefault();
    lightboxPanX = lightboxDrag.panX + e.clientX - lightboxDrag.startX;
    lightboxPanY = lightboxDrag.panY + e.clientY - lightboxDrag.startY;
    clampLightboxPan();
    applyLightboxTransform();
  });
  lightboxImage.addEventListener('pointerup', endLightboxDrag);
  lightboxImage.addEventListener('pointercancel', endLightboxDrag);
  const onLightboxResize = () => {
    if (lightbox.hidden) return;
    updateLightboxFit();
    clampLightboxPan();
    applyLightboxTransform();
  };
  window.addEventListener('resize', onLightboxResize);
  const LIGHTBOX_KEYS = new Map([
    ['Escape', () => closeLightbox()],
    ['ArrowLeft', () => stepLightbox(-1)],
    ['ArrowRight', () => stepLightbox(1)],
    ['+', () => zoomLightboxBy(1)],
    ['=', () => zoomLightboxBy(1)], // + without Shift
    ['-', () => zoomLightboxBy(-1)],
  ]);
  const onLightboxKeydown = (e) => {
    const action = !lightbox.hidden && !e.ctrlKey && !e.metaKey && !e.altKey && LIGHTBOX_KEYS.get(e.key);
    if (!action) return;
    e.preventDefault();
    action();
  };
  document.addEventListener('keydown', onLightboxKeydown);

  // Clickable notebook path for the open note (📓 All notes › Work › Research). Empty
  // when no note is open — CSS hides the row via :empty.
  const crumbs = document.createElement('nav');
  crumbs.className = 'editor-breadcrumb';
  breadcrumb.forEach((c, i) => {
    if (i) { const sep = document.createElement('span'); sep.className = 'sep'; sep.textContent = '›'; crumbs.appendChild(sep); }
    const cb = document.createElement('button');
    cb.type = 'button';
    cb.className = 'crumb';
    cb.textContent = c.title;
    cb.addEventListener('click', () => onNavigate(c.id));
    crumbs.appendChild(cb);
  });

  container.append(crumbs, bar, remoteBar, split, lightbox);

  // Read-only view (a note in Trash). Strip the editing affordances rather than
  // disabling them one by one: whatever the toolbar grows later, none of it can
  // apply here. doSave() is guarded independently, so nothing can be written back
  // even through a keyboard shortcut or the autosave timer.
  // toggle, never add: `container` is the persistent #editor element and renderEditor
  // only clears its CHILDREN (innerHTML = ''), so a class added here outlives the
  // render. Leaving it set kept the editor stuck in the collapsed reading layout for
  // every note opened after one was viewed in Trash.
  container.classList.toggle('editor-readonly', !!readOnly);
  if (readOnly) {
    bar.replaceChildren(); // no Save, Share, Delete, or insert controls
    if (readOnlyNotice) {
      const notice = document.createElement('div');
      notice.className = 'readonly-notice';
      notice.textContent = readOnlyNotice;
      bar.appendChild(notice);
    }
    titleInput.readOnly = true;
    ta.readOnly = true;
    ta.hidden = true; // preview takes the full pane — this is a reading view
  }

  growTitle(); // size the title to its content now that it's in the DOM
  // Recompute the auto-grown title height when the edit pane's width changes (pane drag /
  // window resize): a title that now wraps to more lines would otherwise clip (UI audit).
  // Guarded — jsdom has no ResizeObserver; self-limiting since growTitle is idempotent.
  let titleRO = null;
  if (typeof ResizeObserver !== 'undefined') {
    titleRO = new ResizeObserver(() => growTitle());
    titleRO.observe(titleInput);
  }

  let sizeSeq = 0; // guards against an older keystroke's measurement landing last
  const updateSize = () => {
    if (!measure || !sizeBadge) return;
    const seq = ++sizeSeq;
    // Measure what would actually be saved — prune attachments whose owl-img ref is no
    // longer in the body, so the meter drops when an image is removed (matches onSave).
    Promise.resolve(measure({ title: titleInput.value, body: ta.value, attachments: pruneAttachments(ta.value, atts) }))
      .then(({ bytes, warn, max, usesDrive = false, approx = false }) => {
        if (seq !== sizeSeq) return;
        // A note that keeps anything in Drive — its body, its attachments, or both —
        // has no meaningful bookmark size to report, because the parts that make it big
        // are not in the bookmark. Say where it lives. Same condition as the note list's
        // Drive chip, so a note showing the chip always shows this too.
        if (usesDrive) {
          sizeBadge.textContent = 'Syncs with Drive';
          sizeBadge.title = 'This note keeps its contents in your Google Drive, so the bookmark size limit does not apply.';
          sizeBadge.classList.remove('over', 'warn');
          return;
        }
        // Everything else lives entirely in its bookmark URL, so the cap is real.
        sizeBadge.textContent = approx
          ? `>${Math.round(max / 1024)} KB`
          : `${(bytes / 1024).toFixed(1)} / ${Math.round(max / 1024)} KB`;
        sizeBadge.title = "This note's compressed size inside its bookmark URL. Over the cap it won't sync across devices.";
        sizeBadge.classList.toggle('over', approx || bytes > max);
        sizeBadge.classList.toggle('warn', !approx && bytes > warn && bytes <= max);
      })
      .catch(() => { /* sizing is best-effort; never block editing */ });
  };

  const attById = (id) => atts.find((a) => a.id === id);
  const PREVIEW_IMG_REF_RE = /!\[([^\]]*)\]\(owl-img:([A-Za-z0-9]+)\)/g;
  const loadingImageIds = new Set();
  const recoveringImageIds = new Set();
  const failedImageIds = new Set();
  const loadedImageData = new Map();

  const imageRefIds = (text) => [...String(text ?? '').matchAll(PREVIEW_IMG_REF_RE)].map((m) => m[2]);

  // Insert text over [start,end] while PRESERVING the textarea's native undo stack — assigning
  // ta.value directly wipes Ctrl+Z. Uses execCommand('insertText') where available (all
  // Chromium browsers); falls back to a manual splice (loses undo) e.g. under jsdom.
  let insertingText = false;
  function insertText(text, start, end) {
    const wasInsertingText = insertingText;
    insertingText = true;
    try {
      ta.focus();
      ta.setSelectionRange(start, end);
      if (!ownsFocus() || !execInsertAsOneEdit(text)) {
        ta.value = ta.value.slice(0, start) + text + ta.value.slice(end);
        ta.selectionStart = ta.selectionEnd = start + text.length;
        ta.dispatchEvent(new Event('input', { bubbles: true }));
      }
    } finally {
      insertingText = wasInsertingText;
    }
  }

  // execCommand('insertText') with multi-line text can fire one nested `input` event per
  // inserted line, and each one rebuilt the whole preview: pasting a 600-line Excel
  // range or tidying a long note froze the page for half a minute (measured), where a
  // native Ctrl+V of the same text takes milliseconds. The nested events are collected
  // and handled once, as the single edit they are. Returns false when execCommand is
  // unavailable (jsdom), leaving the caller to splice the text itself.
  let batchingInput = false;
  let batchedInput = null;

  // execCommand edits whatever has focus. An insertion that finishes after this editor
  // was replaced — an image still being read when the reader clicked "New note" — would
  // otherwise land in the next note's title, and never reach this note at all.
  const ownsFocus = () => !destroyed && document.activeElement === ta;

  function execInsertAsOneEdit(text) {
    if (batchingInput) return !!document.execCommand?.('insertText', false, text);
    batchingInput = true;
    batchedInput = null;
    let ok = false;
    try {
      ok = !!(document.execCommand && document.execCommand('insertText', false, text));
    } catch {
      ok = false;
    } finally {
      batchingInput = false;
    }
    if (ok && batchedInput) fireChange(batchedInput);
    return ok;
  }

  // [Task E10] Replace the ENTIRE body with `text`, preserving the textarea's native
  // undo stack so a single Ctrl+Z reverts the whole reformat. This is the repo's
  // Arc-1 lesson: assigning `ta.value` wipes the browser's undo history, so we
  // instead select all and let execCommand('insertText') perform the replacement as
  // a real edit the browser can undo (it also fires a native `input` event, so
  // fireChange → onChange + autosave run). jsdom has no execCommand, so we fall back
  // to a value assignment plus the SAME input event a keystroke fires — the change
  // path must run either way so the new body is observed and persisted.
  function replaceBody(text) {
    const value = String(text ?? '');
    ta.focus();
    ta.setSelectionRange(0, ta.value.length);
    const ok = ownsFocus() && execInsertAsOneEdit(value);
    if (!ok) {
      ta.value = value;
      ta.selectionStart = ta.selectionEnd = value.length;
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }

  // Open an attachment's bytes in a new tab. window.open() runs synchronously to keep
  // the click's user gesture (popup blocker), and we navigate via a blob: URL because
  // Chrome blocks top-level navigation to data: URIs.
  async function openAttachment(att, markUnavailable) {
    const win = window.open();
    try {
      const uri = att && (await getBytes(att));
      if (!uri) { try { win?.close?.(); } catch { /* ignore */ } markUnavailable?.(); return; }
      const blob = await (await fetch(uri)).blob();
      if (win) win.location = URL.createObjectURL(blob);
    } catch {
      try { win?.close?.(); } catch { /* ignore */ }
      markUnavailable?.();
    }
  }

  // Wire the clickable file links rendered into the preview by linkifyFileRefs
  // (`<a data-owl-file="id">`): the owl-file: scheme can't be a real href, so open via JS.
  function wireFileLinks(root) {
    for (const el of root.querySelectorAll('a[data-owl-file]')) {
      el.addEventListener('click', (e) => {
        e.preventDefault();
        openAttachment(attById(el.dataset.owlFile), () => el.classList.add('unavailable'));
      });
    }
  }

  // One chip per file REFERENCE in the body (not per unique attachment), so two refs —
  // even to the same underlying file — show two chips, matching the two preview links.
  function renderChips() {
    attachBar.innerHTML = '';
    for (const { id, name } of listFileRefs(ta.value)) {
      const att = attById(id);
      if (!att) continue; // referenced file has no attachment bytes
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'attach-chip';
      const ico = document.createElement('span');
      ico.className = 'owl-file-ico';
      const nameEl = document.createElement('span');
      nameEl.className = 'attach-chip-name'; // truncates a long filename instead of overflowing
      nameEl.textContent = name;
      chip.append(ico, nameEl);
      chip.addEventListener('click', () => openAttachment(att, () => chip.classList.add('unavailable')));
      attachBar.appendChild(chip);
    }
  }

  // Drive-backed images have no inline dataUri on this device — fetch + cache them,
  // then re-render so they appear. Sync stand-ins (in refresh) show what's local first.
  function resolveDriveImages() {
    const referenced = new Set(imageRefIds(ta.value));
    const pending = atts.filter((a) => referenced.has(a.id) && a.driveFileId && !a.dataUri && !loadedImageData.has(a.id)
      && !loadingImageIds.has(a.id) && !failedImageIds.has(a.id));
    for (const att of pending) {
      loadingImageIds.add(att.id);
      Promise.resolve()
        .then(() => loadImageBytes(att))
        .then((uri) => {
          if (destroyed) return;
          loadingImageIds.delete(att.id);
          if (uri) {
            // Keep downloaded bytes for this editor session. The saved attachment
            // remains a compact Drive pointer; getBytes has also cached the URI so a
            // later editor can recover it without another network request.
            loadedImageData.set(att.id, uri);
            failedImageIds.delete(att.id);
          } else {
            failedImageIds.add(att.id);
          }
          refresh(); // replace the progress box with the image (or unavailable state)
        })
        .catch(() => {
          if (destroyed) return;
          loadingImageIds.delete(att.id);
          failedImageIds.add(att.id);
          refresh();
        });
    }
  }

  // Draw a grey box behind each owl-img / owl-file reference so attachments stand out in
  // the raw markdown. The backdrop mirrors the textarea text and aligns 1:1 (monospace).
  const HL_RE = /!\[[^\]]*\]\(owl-img:[A-Za-z0-9]+\)|\[[^\]]*\]\(owl-file:[A-Za-z0-9]+\)/g;
  const escHtml = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  function withPreviewImages(body) {
    return String(body ?? '').replace(PREVIEW_IMG_REF_RE, (whole, alt, id) => {
      const att = attById(id);
      if (att && (loadedImageData.has(id) || att.dataUri)) {
        return `![${alt}](data:image/gif;base64,owlAtt${id}x)`;
      }
      const failed = failedImageIds.has(id) || (!att && !recoveringImageIds.has(id));
      const state = failed ? 'failed' : 'loading';
      const label = failed ? 'Image unavailable' : 'Loading image…';
      const name = alt || (att && att.name) || 'image';
      return `<span class="owl-image-placeholder ${state}" data-owl-img="${id}" role="status" aria-live="polite">`
        + `<span class="owl-image-spinner" aria-hidden="true"></span>`
        + `<span class="owl-image-state">${label}</span><small>${escHtml(name)}</small></span>`;
    });
  }
  function renderHighlights() {
    const text = ta.value;
    const ranges = [];
    for (const m of text.matchAll(HL_RE)) ranges.push({ start: m.index, end: m.index + m[0].length, kind: 'attachment' });
    searchMatches.forEach((m, index) => ranges.push({ ...m, kind: index === activeSearchMatch ? 'search-active' : 'search' }));
    // The source behind whatever is selected in the preview. Painted here rather
    // than selected in the textarea because the textarea would have to be focused
    // for its own selection to show — and focusing it would drop the preview
    // selection the reader is about to copy. This shows both at once.
    if (linkedRange) ranges.push({ ...linkedRange, kind: 'linked' });
    ranges.sort((a, b) => a.start - b.start || (a.kind.startsWith('search') ? -1 : 1));
    let html = '';
    let last = 0;
    for (const range of ranges) {
      if (range.start < last) continue;
      const cls = range.kind === 'attachment' ? 'attachment-ref'
        : range.kind === 'linked' ? 'note-linked-hit'
        : (range.kind === 'search-active' ? 'note-search-hit active' : 'note-search-hit');
      html += escHtml(text.slice(last, range.start)) + `<mark class="${cls}">` + escHtml(text.slice(range.start, range.end)) + '</mark>';
      last = range.end;
    }
    backdrop.innerHTML = html + escHtml(text.slice(last)) + '\n'; // trailing \n keeps the last line aligned
    backdrop.scrollTop = ta.scrollTop;
    backdrop.scrollLeft = ta.scrollLeft;
  }

  // Remember dragged and auto-fitted preview table state across live refreshes of this note.
  const tableWidths = new Map();
  const tableColWidths = new Map();
  const tableZooms = new Map();
  const tableMargins = new Map();
  const tableAutoFit = new Set();
  const autoFitRunners = new Map();
  const MIN_TABLE_WIDTH = 240;
  const MIN_COL_WIDTH = 48;
  const AUTO_COL_MIN = 64;
  const AUTO_COL_CAP = 320;
  const MIN_AUTO_ZOOM = 0.55;
  const AUTO_EDGE_MARGIN = 10;
  const SCROLL_PAD_RIGHT = 2;
  const HEADER_PEEK_HOLD_MS = 180;
  const HEADER_PEEK_MOVE_PX = 6;
  let dismissHeaderPeek = null;

  function refitAutoTables() {
    if (destroyed || !tableAutoFit.size) return;
    for (const idx of tableAutoFit) autoFitRunners.get(idx)?.();
  }

  let lastPreviewWidth = 0;
  const tableFitRO = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => {
      const w = preview.clientWidth || 0;
      if (w > 0 && w !== lastPreviewWidth) {
        lastPreviewWidth = w;
        refitAutoTables();
      }
    })
    : null;
  tableFitRO?.observe(preview);

  function applyPreviewColWidths(table, colWidths) {
    let colgroup = table.querySelector(':scope > colgroup.preview-table-cols');
    if (!colWidths || !colWidths.length) {
      colgroup?.remove();
      table.style.tableLayout = '';
      table.style.width = '';
      return;
    }
    if (!colgroup) {
      colgroup = document.createElement('colgroup');
      colgroup.className = 'preview-table-cols';
      table.insertBefore(colgroup, table.firstChild);
    }
    while (colgroup.children.length < colWidths.length) colgroup.appendChild(document.createElement('col'));
    while (colgroup.children.length > colWidths.length) colgroup.lastChild.remove();
    let total = 0;
    colWidths.forEach((w, i) => {
      const clamped = Math.round(Math.max(MIN_COL_WIDTH, w));
      colgroup.children[i].style.width = `${clamped}px`;
      total += clamped;
    });
    table.style.tableLayout = 'fixed';
    table.style.width = `${total}px`;
  }

  function decoratePreviewTables(rootEl) {
    dismissHeaderPeek?.();
    autoFitRunners.clear();
    const tables = [...rootEl.querySelectorAll('table')];
    tables.forEach((table, index) => {
      if (table.closest('.preview-table-frame')) return;
      const frame = document.createElement('div');
      frame.className = 'preview-table-frame';
      const scroll = document.createElement('div');
      scroll.className = 'preview-table-scroll';
      table.parentNode.insertBefore(frame, table);
      scroll.appendChild(table);
      frame.appendChild(scroll);

      // Top-left Auto-fit button: reclaims side margins, balances column widths, and
      // applies table-only zoom if needed so wide tables fit the preview panel cleanly.
      const fitBtn = document.createElement('button');
      fitBtn.type = 'button';
      fitBtn.className = 'preview-table-fit';
      fitBtn.setAttribute('aria-pressed', 'false');
      fitBtn.setAttribute('aria-label', 'Auto-fit table to panel');
      fitBtn.title = 'Auto-fit table to panel';
      fitBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 3v10M14 3v10M5 8h6M7 6L5 8l2 2M9 6l2 2-2 2"/></svg>';
      frame.appendChild(fitBtn);

      const handle = document.createElement('div');
      handle.className = 'preview-table-resize';
      handle.setAttribute('role', 'separator');
      handle.setAttribute('aria-orientation', 'vertical');
      handle.setAttribute('aria-label', 'Drag to resize table width');
      handle.title = 'Drag to resize table width (double-click to reset)';
      frame.appendChild(handle);

      // .preview-content scales with CSS `zoom` (e.g. 75%), so getBoundingClientRect()
      // and pointer clientX are in viewport pixels while style.width/left are in local
      // pre-zoom CSS pixels. Measuring rect/offsetWidth handles Chromium's zoom scaling
      // exactly and falls back to zoomBar.getZoom() in jsdom where offsetWidth is 0.
      const getFrameScale = () => {
        if (frame.offsetWidth > 0) {
          const rectW = frame.getBoundingClientRect().width;
          if (rectW > 0) return rectW / frame.offsetWidth;
        }
        return zoomBar.getZoom() || 1;
      };
      const getTableScale = () => {
        const frameScale = getFrameScale();
        const tz = tableZooms.get(index) || 1;
        if (table.offsetWidth > 0) {
          const rectW = table.getBoundingClientRect().width;
          if (rectW > 0) return rectW / table.offsetWidth;
        }
        return frameScale * tz;
      };

      // Full-height column guide line rendered on the frame so it spans every row,
      // not just the header cell, and is never clipped by overflow-x scrolling.
      const colGuide = document.createElement('div');
      colGuide.className = 'preview-col-guide';
      colGuide.setAttribute('aria-hidden', 'true');
      frame.appendChild(colGuide);
      let activeColDrag = null;
      const showColGuide = (colHandle) => {
        const scale = getFrameScale();
        const frameRect = frame.getBoundingClientRect();
        const handleRect = colHandle.getBoundingClientRect();
        const x = Math.round(((handleRect.left + (handleRect.width / 2)) - frameRect.left) / scale - 1);
        const frameLocalW = frameRect.width / scale;
        if (frameLocalW > 0 && (x < 0 || x > frameLocalW)) {
          colGuide.classList.remove('is-visible');
          return;
        }
        colGuide.style.left = `${x}px`;
        colGuide.classList.add('is-visible');
      };
      const hideColGuide = () => {
        if (!activeColDrag) colGuide.classList.remove('is-visible');
      };
      scroll.addEventListener('scroll', () => {
        if (activeColDrag) showColGuide(activeColDrag);
        else hideColGuide();
      }, { passive: true });

      const headerRow = table.querySelector('thead tr') || table.querySelector('tr');
      const headerCells = headerRow ? [...headerRow.children].filter((el) => el.tagName === 'TH' || el.tagName === 'TD') : [];

      const applyFrameWidth = (w) => {
        frame.style.width = `${w}px`;
        frame.style.maxWidth = 'none';
        frame.classList.add('is-resized');
      };

      const syncFitButton = () => {
        const active = tableAutoFit.has(index);
        frame.classList.toggle('is-auto-fit', active);
        fitBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
        fitBtn.title = active ? 'Reset table auto-fit' : 'Auto-fit table to panel';
        fitBtn.setAttribute('aria-label', fitBtn.title);
      };

      const resetTableLayout = () => {
        tableAutoFit.delete(index);
        tableWidths.delete(index);
        tableColWidths.delete(index);
        tableZooms.delete(index);
        tableMargins.delete(index);
        applyPreviewColWidths(table, null);
        table.style.zoom = '';
        frame.style.width = '';
        frame.style.maxWidth = '';
        frame.style.marginLeft = '';
        frame.classList.remove('is-resized', 'is-auto-fit');
        syncFitButton();
      };

      const applyAutoFit = () => {
        const pageScale = getFrameScale();
        const paneStyle = getComputedStyle(preview);
        const padLeft = parseFloat(paneStyle.paddingLeft) || 0;
        const paneWidth = preview.clientWidth || 0;
        const isTopLevel = frame.parentElement === rootEl;
        const reclaimLeft = isTopLevel ? Math.max(0, padLeft - AUTO_EDGE_MARGIN) : 0;
        const marginLeft = reclaimLeft > 0 ? `-${Math.round(reclaimLeft / pageScale)}px` : '';
        const targetViewportW = paneWidth > 0
          ? Math.max(MIN_TABLE_WIDTH, paneWidth - (AUTO_EDGE_MARGIN * 2))
          : Math.max(MIN_TABLE_WIDTH, frame.getBoundingClientRect().width || 740);
        const targetFrameLocal = Math.round(targetViewportW / pageScale);
        const innerAvail = Math.max(MIN_TABLE_WIDTH, targetFrameLocal - SCROLL_PAD_RIGHT);

        frame.classList.add('is-auto-fit', 'is-resized');
        frame.style.marginLeft = marginLeft;
        frame.style.width = `${targetFrameLocal}px`;
        frame.style.maxWidth = 'none';
        tableMargins.set(index, marginLeft);
        tableWidths.set(index, targetFrameLocal);

        // Measure natural single-line column widths in one layout pass, cap wide prose
        // columns so narrow label/time columns stay readable, then fit to the panel.
        applyPreviewColWidths(table, null);
        table.style.zoom = '';
        frame.classList.add('is-measuring-fit');
        const rawCols = headerCells.map((hc) => hc.getBoundingClientRect().width / pageScale);
        frame.classList.remove('is-measuring-fit');

        if (rawCols.length && rawCols.some((w) => w > 0)) {
          const cols = rawCols.map((w) => Math.round(Math.min(AUTO_COL_CAP, Math.max(AUTO_COL_MIN, w))));
          const sum = cols.reduce((a, b) => a + b, 0);
          let fitZoom = 1;

          if (sum < innerAvail) {
            let extra = innerAvail - sum;
            const needs = rawCols.map((raw, i) => Math.max(0, Math.round(raw) - cols[i]));
            const totalNeed = needs.reduce((a, b) => a + b, 0);
            if (totalNeed > 0) {
              const give = Math.min(extra, totalNeed);
              needs.forEach((n, i) => {
                if (n > 0) cols[i] += Math.round((n / totalNeed) * give);
              });
              extra = innerAvail - cols.reduce((a, b) => a + b, 0);
            }
            if (extra > 0) {
              const curSum = cols.reduce((a, b) => a + b, 0) || 1;
              cols.forEach((w, i) => {
                cols[i] += Math.floor((w / curSum) * extra);
              });
              const rem = innerAvail - cols.reduce((a, b) => a + b, 0);
              if (rem > 0) cols[cols.length - 1] += rem;
            }
          } else if (sum > innerAvail) {
            fitZoom = Math.max(MIN_AUTO_ZOOM, Math.floor((innerAvail / sum) * 1000) / 1000);
          }

          tableColWidths.set(index, cols);
          applyPreviewColWidths(table, cols);
          if (fitZoom < 0.999) {
            table.style.zoom = String(fitZoom);
            tableZooms.set(index, fitZoom);
          } else {
            table.style.zoom = '';
            tableZooms.delete(index);
          }
        } else {
          tableColWidths.delete(index);
          tableZooms.delete(index);
        }
        syncFitButton();
      };

      autoFitRunners.set(index, applyAutoFit);

      fitBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
      fitBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (tableAutoFit.has(index)) {
          resetTableLayout();
        } else {
          tableAutoFit.add(index);
          applyAutoFit();
        }
      });

      const computeMaxWidth = (scale) => {
        const paneStyle = getComputedStyle(preview);
        const padX = (parseFloat(paneStyle.paddingLeft) || 0) + (parseFloat(paneStyle.paddingRight) || 0);
        const reclaimed = Math.abs(parseFloat(frame.style.marginLeft) || 0);
        const paneInner = (((preview.clientWidth || 0) - padX - 4) / scale) + reclaimed;
        return paneInner >= MIN_TABLE_WIDTH ? paneInner : 2400;
      };

      if (tableAutoFit.has(index)) {
        applyAutoFit();
      } else {
        const savedMargin = tableMargins.get(index);
        if (savedMargin) frame.style.marginLeft = savedMargin;
        const savedZoom = tableZooms.get(index);
        if (Number.isFinite(savedZoom) && savedZoom > 0 && savedZoom < 1) {
          table.style.zoom = String(savedZoom);
        }
        const savedCols = tableColWidths.get(index);
        if (Array.isArray(savedCols) && savedCols.length === headerCells.length) {
          applyPreviewColWidths(table, savedCols);
        }
        const savedWidth = tableWidths.get(index);
        if (Number.isFinite(savedWidth) && savedWidth >= MIN_TABLE_WIDTH) {
          applyFrameWidth(savedWidth);
        }
        syncFitButton();
      }

      // Column-border resize handles on every column except the last (whose right edge
      // is the table-width handle).
      for (let colIndex = 0; colIndex < headerCells.length - 1; colIndex++) {
        const cell = headerCells[colIndex];
        cell.classList.add('preview-table-col-host');
        const colHandle = document.createElement('div');
        colHandle.className = 'preview-col-resize';
        colHandle.setAttribute('role', 'separator');
        colHandle.setAttribute('aria-orientation', 'vertical');
        colHandle.setAttribute('aria-label', 'Drag to resize column width');
        colHandle.title = 'Drag to resize column width (double-click to reset)';
        cell.appendChild(colHandle);

        colHandle.addEventListener('pointerenter', () => showColGuide(colHandle));
        colHandle.addEventListener('pointerleave', () => hideColGuide());

        colHandle.addEventListener('pointerdown', (e) => {
          if (e.button !== 0) return;
          e.preventDefault();
          e.stopPropagation();
          const frameScale = getFrameScale();
          const tableScale = getTableScale();
          const tableZoom = tableScale / frameScale;
          const startX = e.clientX;
          const startCols = headerCells.map((hc) => {
            const rawW = hc.getBoundingClientRect().width / tableScale;
            return Math.max(MIN_COL_WIDTH, Math.round(rawW) || hc.offsetWidth || 120);
          });
          const maxWidth = computeMaxWidth(frameScale);
          tableAutoFit.delete(index);
          syncFitButton();
          activeColDrag = colHandle;
          frame.classList.add('is-resizing');
          cell.classList.add('is-col-resizing');
          showColGuide(colHandle);

          const onMove = (ev) => {
            const nextCols = [...startCols];
            nextCols[colIndex] = Math.round(Math.max(MIN_COL_WIDTH, startCols[colIndex] + ((ev.clientX - startX) / tableScale)));
            tableColWidths.set(index, nextCols);
            applyPreviewColWidths(table, nextCols);
            const totalInFrame = nextCols.reduce((sum, w) => sum + w, 0) * tableZoom;
            const nextFrameWidth = Math.round(Math.min(maxWidth, Math.max(MIN_TABLE_WIDTH, totalInFrame + SCROLL_PAD_RIGHT)));
            tableWidths.set(index, nextFrameWidth);
            applyFrameWidth(nextFrameWidth);
            showColGuide(colHandle);
          };
          const onUp = () => {
            activeColDrag = null;
            frame.classList.remove('is-resizing');
            cell.classList.remove('is-col-resizing');
            hideColGuide();
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onUp);
            window.removeEventListener('pointercancel', onUp);
          };
          window.addEventListener('pointermove', onMove);
          window.addEventListener('pointerup', onUp);
          window.addEventListener('pointercancel', onUp);
        });

        colHandle.addEventListener('dblclick', (e) => {
          e.preventDefault();
          e.stopPropagation();
          tableAutoFit.delete(index);
          tableColWidths.delete(index);
          tableZooms.delete(index);
          table.style.zoom = '';
          applyPreviewColWidths(table, null);
          syncFitButton();
        });
      }

      handle.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        const frameScale = getFrameScale();
        const tableScale = getTableScale();
        const tableZoom = tableScale / frameScale;
        const startX = e.clientX;
        const rawW = (frame.getBoundingClientRect().width || table.getBoundingClientRect().width) / frameScale;
        const startWidth = Math.round(rawW) || frame.offsetWidth || MIN_TABLE_WIDTH;
        const startCols = tableColWidths.get(index)?.slice() || null;
        const startColsSum = startCols ? startCols.reduce((sum, w) => sum + w, 0) : 0;
        const maxWidth = computeMaxWidth(frameScale);
        tableAutoFit.delete(index);
        syncFitButton();
        frame.classList.add('is-resizing', 'is-table-resizing');

        const onMove = (ev) => {
          const nextWidth = Math.round(Math.min(maxWidth, Math.max(MIN_TABLE_WIDTH, startWidth + ((ev.clientX - startX) / frameScale))));
          applyFrameWidth(nextWidth);
          tableWidths.set(index, nextWidth);
          if (startCols && startColsSum > 0) {
            const targetColsSum = Math.max(MIN_COL_WIDTH * startCols.length, (nextWidth - SCROLL_PAD_RIGHT) / tableZoom);
            const ratio = targetColsSum / startColsSum;
            const scaled = startCols.map((w) => Math.max(MIN_COL_WIDTH, Math.round(w * ratio)));
            tableColWidths.set(index, scaled);
            applyPreviewColWidths(table, scaled);
          }
        };
        const onUp = () => {
          frame.classList.remove('is-resizing', 'is-table-resizing');
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          window.removeEventListener('pointercancel', onUp);
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onUp);
      });

      handle.addEventListener('dblclick', (e) => {
        e.preventDefault();
        e.stopPropagation();
        resetTableLayout();
      });

      // Press and hold left mouse button inside a scrolled long table to peek at its
      // header columns aligned directly above the current rows. Moving past 6px before
      // the hold fires cancels it so normal drag text-selection works untouched.
      const thead = table.querySelector('thead');
      const tbody = table.querySelector('tbody');
      if (thead && tbody) {
        tbody.addEventListener('pointerdown', (e) => {
          if (e.button !== 0) return;
          if (e.target.closest('a, button, img, input, textarea, select, .preview-col-resize, .preview-table-resize, .preview-table-fit')) return;
          const previewRect = preview.getBoundingClientRect();
          const theadRect = thead.getBoundingClientRect();
          // Only needed when the real header has scrolled (partially or fully) off the top.
          if (theadRect.top >= previewRect.top - 4) return;

          const startX = e.clientX;
          const startY = e.clientY;
          const activeCell = e.target.closest('td, th');
          const activeColIndex = activeCell ? activeCell.cellIndex : -1;
          let peekEl = null;
          let peekTable = null;
          let peekScale = 1;
          let holdTimer = null;

          const positionPeek = () => {
            if (!peekEl || !peekTable) return;
            const pRect = preview.getBoundingClientRect();
            const hRect = thead.getBoundingClientRect();
            const tRect = table.getBoundingClientRect();
            const sRect = scroll.getBoundingClientRect();
            if (hRect.top >= pRect.top - 4 || tRect.bottom <= pRect.top) {
              peekEl.classList.remove('is-visible');
              return;
            }
            const clipLeft = Math.max(pRect.left, sRect.left);
            const clipRight = Math.min(pRect.right, sRect.right);
            const clipWidth = Math.max(0, clipRight - clipLeft);
            peekEl.style.left = `${Math.round(clipLeft)}px`;
            peekEl.style.top = `${Math.round(pRect.top + 4)}px`;
            peekEl.style.width = `${Math.round(clipWidth)}px`;
            peekTable.style.transform = `translateX(${Math.round((tRect.left - clipLeft) / peekScale)}px)`;
            peekEl.classList.add('is-visible');
          };

          const cleanup = () => {
            clearTimeout(holdTimer);
            holdTimer = null;
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', cleanup);
            window.removeEventListener('pointercancel', cleanup);
            window.removeEventListener('blur', cleanup);
            preview.removeEventListener('scroll', positionPeek);
            scroll.removeEventListener('scroll', positionPeek);
            if (peekEl) {
              peekEl.remove();
              peekEl = null;
              peekTable = null;
            }
            if (dismissHeaderPeek === cleanup) dismissHeaderPeek = null;
          };

          const showPeek = () => {
            if (destroyed) return;
            dismissHeaderPeek?.();
            dismissHeaderPeek = cleanup;

            const scale = getTableScale();
            peekScale = scale || 1;
            const liveHeads = [...thead.querySelectorAll('tr:first-child > th, tr:first-child > td')];
            const colWidths = liveHeads.map((hc) => Math.max(MIN_COL_WIDTH, Math.round(hc.getBoundingClientRect().width / scale) || hc.offsetWidth || 100));
            const totalLocal = colWidths.reduce((a, b) => a + b, 0);

            peekEl = document.createElement('div');
            peekEl.className = 'preview-table-header-peek';
            if (frame.classList.contains('is-auto-fit')) peekEl.classList.add('is-auto-fit');
            peekEl.setAttribute('aria-hidden', 'true');

            peekTable = document.createElement('table');
            peekTable.style.tableLayout = 'fixed';
            peekTable.style.width = `${totalLocal}px`;
            if (Math.abs(scale - 1) > 0.001) peekTable.style.zoom = String(Number(scale.toFixed(3)));

            const cg = document.createElement('colgroup');
            colWidths.forEach((w) => {
              const col = document.createElement('col');
              col.style.width = `${w}px`;
              cg.appendChild(col);
            });
            peekTable.appendChild(cg);

            const clonedHead = thead.cloneNode(true);
            clonedHead.querySelectorAll('.preview-col-resize').forEach((el) => el.remove());
            if (activeColIndex >= 0) {
              const targetTh = clonedHead.querySelectorAll('tr:first-child > th, tr:first-child > td')[activeColIndex];
              targetTh?.classList.add('is-peek-active');
            }
            peekTable.appendChild(clonedHead);
            peekEl.appendChild(peekTable);
            preview.appendChild(peekEl);
            positionPeek();
            preview.addEventListener('scroll', positionPeek, { passive: true });
            scroll.addEventListener('scroll', positionPeek, { passive: true });
          };

          const onMove = (ev) => {
            if (peekEl) return; // already showing — keep visible until release
            if (Math.hypot(ev.clientX - startX, ev.clientY - startY) > HEADER_PEEK_MOVE_PX) cleanup();
          };

          holdTimer = setTimeout(showPeek, HEADER_PEEK_HOLD_MS);
          window.addEventListener('pointermove', onMove);
          window.addEventListener('pointerup', cleanup);
          window.addEventListener('pointercancel', cleanup);
          window.addEventListener('blur', cleanup);
        });
      }
    });
  }

  const refresh = () => {
    // What each diagram showed before this rebuild: a diagram being typed into keeps
    // that drawing until its new one is ready (decorateMermaid's `previous`).
    const previousDiagrams = [...content.querySelectorAll('.mermaid-diagram')]
      .map((box) => box.querySelector('svg'));
    content.innerHTML = '';
    const t = titleInput.value.trim();
    if (t) { // always show the rendered title heading in the preview
      const h = document.createElement('h1');
      h.className = 'preview-title';
      h.textContent = t; // textContent, never innerHTML — title is not sanitized markdown
      content.appendChild(h);
    }
    const bodyEl = document.createElement('div');
    bodyEl.className = 'preview-body';
    const previewBody = withPreviewImages(ta.value);
    // This runs on every edit, ahead of the autosave, so a note the parser cannot take must
    // lose only its preview. Throwing here would stop the note from saving at all.
    try {
      bodyEl.innerHTML = renderMarkdown(linkifyFileRefs(previewBody)); // stand-ins hydrated directly in decoratePreviewImages
    } catch (error) {
      console.warn('Could not render the preview:', error);
      bodyEl.textContent = 'This note is too large to preview. You can still edit and save it.';
    }
    content.appendChild(bodyEl);
    // Before the code-block decorators: a diagram replaces its code block. Not awaited —
    // a diagram seen before appears at once, a new one fills in when it is ready.
    decorateMermaid(content, { enlargeable: true, live: true, previous: previousDiagrams }).catch(() => {});
    decorateCodeBlocks(content);
    decoratePreviewTables(bodyEl);
    wireFileLinks(content);
    decoratePreviewImages(content);
    // Last of the decorators: it rewrites text nodes, so everything that looks for
    // its own markup (code blocks, file links, images) must have run already.
    //
    // Asked for per refresh rather than captured once: the reading tables load in the
    // background, so a segmenter that was null when this editor was built can be ready by
    // the time the reader's next keystroke repaints the preview.
    const segment = phonetics?.enabled ? phonetics.segmenter?.() : null;
    content.classList.toggle('phonetics', !!segment);
    if (segment) annotateRuby(content, segment);
    pronounce.prime(); // the voice list takes a moment to fill, so have it ready by the first click
    renderChips();
    updateNoteSearch();
    showRevealed(); // the rebuild just dropped its highlight
    paintMirror({ scroll: false }); // and the one a source selection put there
    resolveDriveImages();
    updateSize();
  };

  // Typing a new header cell should fill the matching empty cells into the rows
  // below, rather than leaving a table that no longer parses. Only ever APPENDS
  // ` |` at the ends of lines, so nothing the user has typed moves, and the
  // caret is remapped exactly. Guarded because insertText fires `input` again.
  let aligningTable = false;
  const alignTable = () => {
    if (aligningTable) return;
    // Editor-generated insertions (attachments, formatting, table controls) keep
    // the canonical cell padding they have always produced. Native typing only
    // requests structural column repair, so typing beside a pipe remains one
    // untouched browser undo transaction.
    const edit = alignTableAt(ta.value, ta.selectionStart ?? 0, { normalizeSpacing: insertingText });
    if (!edit) return;
    aligningTable = true;
    try {
      insertText(edit.insert, edit.replaceStart, edit.replaceEnd); // one undo step
      ta.setSelectionRange(edit.selStart, edit.selEnd);
    } finally {
      aligningTable = false;
    }
  };

  // Keep an ordered list numbered consecutively while it is edited, the way a word
  // processor does: delete an item and the rest close the gap instead of leaving
  // 1. 2. 4. behind. The renumber lands as its OWN undo step, so one Ctrl+Z takes
  // back the numbering and the next takes back the edit — which is also how a word
  // processor treats an autoformat.
  // Deferred by one task, deliberately. execCommand is REFUSED while an input event
  // is dispatching — it returns false — and insertText's fallback then assigns
  // ta.value, which wipes the textarea's undo stack. Renumbering from inside the
  // handler therefore cost the user their entire undo history: measured, four
  // Ctrl+Z presses in a row did nothing. Running on the next task lets the edit go
  // through execCommand, so it stays undoable and folds into one step.
  let renumberTimer = null;
  const renumberList = (inputType) => {
    if (aligningTable) return;
    // An undo emits an input event of its own. Renumbering in response re-applies
    // the very numbering the user just stepped back through, so Ctrl+Z appeared to
    // do nothing at all — measured: every press was immediately cancelled out.
    // A pending renumber from the previous keystroke has to go too, or it lands
    // after the undo and does the same thing one task later.
    if (inputType === 'historyUndo' || inputType === 'historyRedo') {
      clearTimeout(renumberTimer);
      renumberTimer = null;
      return;
    }
    if (!renumberOrderedList(ta.value, ta.selectionStart ?? 0)) return; // nothing to do; stay off the hot path
    clearTimeout(renumberTimer);
    renumberTimer = setTimeout(() => {
      renumberTimer = null;
      if (destroyed || aligningTable) return;
      // Recomputed at fire time: the text has moved on since the keystroke.
      const edit = renumberOrderedList(ta.value, ta.selectionStart ?? 0);
      if (!edit) return;
      aligningTable = true; // re-entry guard: insertText fires another input event
      try {
        insertText(edit.insert, edit.replaceStart, edit.replaceEnd);
        ta.setSelectionRange(edit.selStart, edit.selEnd);
      } finally {
        aligningTable = false;
      }
    }, 0);
  };

  // Each refresh takes the note's photos through the preview and the size meter's encode,
  // which for a long capture is seconds of work. While such a note is being typed in, the
  // refresh waits for a pause; an edit made by the app, like a photo put back, shows at once.
  const LARGE_PHOTOS_CHARS = 2 * 1024 * 1024;
  const TYPING_PAUSE_MS = 400;
  let refreshTimer = null;
  const refreshAfterEdit = () => {
    clearTimeout(refreshTimer);
    const photoChars = atts.reduce((sum, a) => sum + (loadedImageData.get(a.id) || a.dataUri || '').length, 0);
    if (insertingText || photoChars < LARGE_PHOTOS_CHARS) { refresh(); return; }
    refreshTimer = setTimeout(() => { if (!destroyed) refresh(); }, TYPING_PAUSE_MS);
  };

  const fireChange = (event) => {
    // One insertion arriving as many nested events (see execInsertAsOneEdit): note it,
    // and let the insertion handle it once, when it has finished.
    if (batchingInput) { batchedInput = { inputType: event?.inputType || 'insertText' }; return; }
    // Replacing a multi-line table through execCommand can emit one nested input
    // event per inserted line. The outer event performs the single refresh/save
    // notification after alignment finishes; handling the nested events would
    // rerender a large preview dozens of times for one keystroke.
    if (aligningTable) return;
    linkedRange = null; // offsets are stale the moment the text moves under them
    clearRevealed();
    clearMirror();
    alignTable();
    renumberList(event && event.inputType);
    if (!destroyed) refreshAfterEdit(); // a replaced editor's preview is not on screen
    onChange({ title: titleInput.value, body: ta.value, attachments: atts });
    scheduleAutoSave();
  };

  // --- Auto-save: persist ~2.5s after the user stops editing, and flush on blur /
  // tab-hide. Subtle status only (no toast spam); empty new notes are never auto-created. ---
  const SAVE_DELAY = 2500;
  let saveTimer = null;
  let saving = false;
  let resaveQueued = false; // edits arrived while a save ran; save again when it ends…
  let resaveNow = false; // …at once, because a blur, a flush or a Save click asked for it
  let resaveManual = false; // …as a manual save, because it was a Save click
  let discarded = false; // the reader threw this text away (Delete, Reload): never save it
  // What this editor last loaded or successfully saved. An auto-save that matches it
  // is a no-op: blur and the tab-hide flush both fire with NO edit at all, and on a
  // second device that rewrites the note from whatever this tab holds — silently
  // reverting an edit made elsewhere. Attachment ids are included because a pasted
  // owl-img/owl-file reference can recover an attachment without changing the body.
  const snapshot = () => JSON.stringify([titleInput.value, ta.value, atts.map((a) => a && a.id)]);
  let savedSnapshot = snapshot();
  const isDirty = () => snapshot() !== savedSnapshot;
  const setStatus = (s) => {
    status.textContent = s;
    statusRow.hidden = updatedLabel.hidden && !s;
  };
  function scheduleAutoSave() {
    clearTimeout(saveTimer);
    // An editor already replaced by another note saves at once: reopening its note waits
    // for that save (see the app's settleSaves), and nobody is typing here any more.
    if (destroyed) { doSave({ auto: true }); return; }
    setStatus('Unsaved…');
    saveTimer = setTimeout(() => doSave({ auto: true, fromTimer: true }), SAVE_DELAY);
  }
  async function doSave({ auto, fromTimer = false }) {
    clearTimeout(saveTimer);
    if (discarded) return;
    // A read-only note (currently: anything in Trash) must never be written back.
    // Guarding here rather than only hiding the Save button closes the autosave
    // timer and every keyboard path in one place.
    if (readOnly) return;
    const title = titleInput.value;
    const body = ta.value;
    if (auto && !title.trim() && !body.trim()) { setStatus(''); return; } // never auto-create an empty note
    // Nothing actually changed — don't rewrite the note (see savedSnapshot above).
    // A manual Save stays unconditional: the click is explicit intent and still reports "Saved".
    if (auto && !isDirty()) { setStatus(''); return; }
    if (saving) { // a save is already in flight — coalesce edits made during it
      resaveQueued = true;
      if (!fromTimer) resaveNow = true;
      if (!auto) resaveManual = true;
      return;
    }
    const snap = snapshot(); // the exact content this save persists; edits made during it stay dirty
    saving = true;
    setStatus('Saving…');
    try {
      const saved = await onSave({ title, body, attachments: pruneAttachments(ta.value, atts) }, { auto });
      savedSnapshot = snap;
      remoteBar.hidden = true; // this version won; the remote-change notice no longer applies
      if (saved) setTimestamps({ created: saved.created, updated: saved.updated });
      // Edits typed while this save ran are still waiting on their own timer; claiming
      // "Saved" now would invite the reader to switch away before they are.
      setStatus(isDirty() ? 'Unsaved…' : 'Saved ✓');
    } catch (err) {
      setStatus(/deleted/i.test(String(err?.message)) ? 'Deleted elsewhere — not saved' : 'Save failed');
    } finally {
      saving = false;
      if (resaveQueued) {
        // Edits typed during that save. A blur, a flush or a Save click asked for them to
        // be saved now — the reader may be leaving the note — so they are, and a Save
        // click still runs as one, reporting "Saved". Only a request from the autosave
        // timer waits out the usual delay again.
        const manual = resaveManual;
        const now = resaveNow || destroyed;
        resaveQueued = false;
        resaveNow = false;
        resaveManual = false;
        if (manual) doSave({ auto: false });
        else if (now) doSave({ auto: true });
        else scheduleAutoSave();
      }
    }
  }

  refresh();
  ta.addEventListener('input', fireChange);
  // Ctrl/Cmd+B / I / U / K are the universal formatting shortcuts. Alt+Enter
  // has one table-specific meaning below; other modifier combos stay untouched.
  const shortcutActions = new Map(fmtActions.filter((a) => a.shortcut).map((a) => [a.shortcut, a]));
  ta.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return; // IME composition — never format mid-composition (ask-panel.js convention)
    // Excel-style Alt+Enter creates a visual newline inside the current cell.
    // It inserts <br>, not a physical newline, because GFM table rows cannot
    // span source lines. Outside a valid cell the browser keeps normal control.
    if (e.key === 'Enter' && e.altKey && !e.shiftKey && !e.ctrlKey && !e.metaKey) {
      const edit = tableCellLineBreak(ta.value, ta.selectionStart, ta.selectionEnd);
      if (edit) {
        e.preventDefault();
        insertText(edit.insert, edit.replaceStart, edit.replaceEnd);
        ta.setSelectionRange(edit.selStart, edit.selEnd);
      }
      return;
    }
    // Enter inside a table opens the next row, and in a list the next item. Both
    // return null everywhere else, so a plain Enter keeps its normal behaviour —
    // including Shift+Enter, which stays a plain line break in a cell or an item.
    if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const edit = nextTableRow(ta.value, ta.selectionStart, ta.selectionEnd)
        || nextListItem(ta.value, ta.selectionStart, ta.selectionEnd);
      if (edit) {
        e.preventDefault();
        insertText(edit.insert, edit.replaceStart, edit.replaceEnd);
        ta.setSelectionRange(edit.selStart, edit.selEnd);
      }
      return;
    }
    // Tab walks cell to cell inside a table, selecting each cell so typing
    // replaces it. tableCellTarget returns null outside a table AND for
    // Shift+Tab in the very first cell, so Tab always keeps a way to move focus
    // out of the textarea — it is never trapped.
    if (e.key === 'Tab' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const move = tableCellTarget(ta.value, ta.selectionStart, ta.selectionEnd, !e.shiftKey);
      if (move) {
        e.preventDefault();
        if (move.insert != null) insertText(move.insert, move.replaceStart, move.replaceEnd);
        ta.setSelectionRange(move.selStart, move.selEnd);
      }
      return;
    }
    if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
    const action = shortcutActions.get(e.key.toLowerCase());
    if (!action) return;
    e.preventDefault();
    applyFormat(action.run);
  });
  ta.addEventListener('scroll', () => { backdrop.scrollTop = ta.scrollTop; backdrop.scrollLeft = ta.scrollLeft; });
  titleInput.addEventListener('input', () => {
    if (titleInput.value.includes('\n')) {
      const caret = titleInput.selectionStart;
      titleInput.value = titleInput.value.replace(/\n/g, ' '); // newlines (e.g. paste) -> one logical line
      titleInput.selectionStart = titleInput.selectionEnd = caret;
    }
    growTitle();
    fireChange();
  });
  ta.addEventListener('blur', () => doSave({ auto: true }));
  titleInput.addEventListener('blur', () => doSave({ auto: true }));
  save.addEventListener('click', () => doSave({ auto: false }));

  codeBtn.addEventListener('click', () => {
    const start = ta.selectionStart ?? ta.value.length;
    const end = ta.selectionEnd ?? start;
    const before = ta.value.slice(0, start);
    const selected = ta.value.slice(start, end);
    const open = (before && !before.endsWith('\n') ? '\n' : '') + '```js\n';
    const close = '\n```\n';
    insertText(open + selected + close, start, end); // replaces the selection, keeps undo alive
    ta.selectionStart = ta.selectionEnd = before.length + open.length + selected.length;
  });

  // Attachments are inline tokens inside table cells, but block-style everywhere
  // else. A physical newline inside a pipe row would split and break the table.
  function attachmentSnippet(ref, start, end) {
    if (isTableCellSelection(ta.value, start, end)) return ref;
    const before = ta.value.slice(0, start);
    return (before && !before.endsWith('\n') ? '\n' : '') + ref + '\n';
  }

  // Files still being read for insertion: the note is about to change, so it must not be
  // swapped for another device's version under them (see isBusy).
  let insertsInFlight = 0;

  // Shared image insertion pipeline used by Draw, the 🖼 button, paste, and drop.
  async function insertImageFile(file) {
    const label = imgBtn.textContent;
    imgBtn.disabled = true;
    imgBtn.textContent = 'Adding…';
    insertsInFlight += 1;
    try {
      const uri = await imageFileToDataUri(file);
      // Store the image in attachments and insert a short owl-img ref (no base64 in the body).
      const { body: ref, attachments: merged } = extractImages(`![${file.name || 'pasted-image.png'}](${uri})`, atts);
      atts = merged;
      const start = ta.selectionStart ?? ta.value.length;
      const end = ta.selectionEnd ?? start;
      const snippet = attachmentSnippet(ref, start, end);
      insertText(snippet, start, end); // keeps undo alive
    } finally {
      insertsInFlight -= 1;
      imgBtn.disabled = false;
      imgBtn.textContent = label;
    }
  }

  // Open one of this note's photos in the drawing panel and put the result back in its
  // place. `nth` says which reference to that attachment was opened, so a photo used
  // twice is replaced only where it was edited. `onDeleteNote` comes with a page
  // capture that has just landed: the panel then offers it when it is left unsaved.
  async function editImage(id, { nth = 0, src = null, onDeleteNote = null } = {}) {
    if (readOnly || destroyed) return false;
    const att = attById(id);
    if (!att) return false;
    const photoSrc = src || loadedImageData.get(id) || att.dataUri || await loadImageBytes(att);
    if (!photoSrc || destroyed) return false;
    showDrawPanel({
      photo: { src: photoSrc, name: att.name, mime: att.mime },
      // The panel has closed by now, so this status line is the only place left to say so.
      onSave: (file) => replaceImage(id, nth, file, photoSrc).catch((error) => {
        console.warn('Could not put the edited photo back:', error);
        setStatus('Could not save the photo');
      }),
      ...(onDeleteNote ? { onDeleteNote } : {}),
    });
    return true;
  }

  // Only the id inside the reference changes, so the alt text stays, and it changes
  // through insertText, so one Ctrl+Z brings the original back: its attachment is still
  // held here, and is only left out of what is SAVED while nothing refers to it.
  async function replaceImage(id, nth, file, originalSrc) {
    insertsInFlight += 1;
    try {
      // Not downscaled like an insert: the edit keeps the photo's own size, which for a
      // full-page capture is far past the insert cap.
      const uri = await blobToDataURL(file);
      const { body: ref, attachments: merged } = extractImages(`![${file.name}](${uri})`, atts);
      // An original kept only in Drive keeps its bytes here too. Once a save has dropped
      // it, Drive cleanup deletes its file; with the bytes held, an undo that brings it
      // back uploads it again on the next save instead of pointing at a deleted file.
      const held = String(originalSrc || '').startsWith('data:') ? originalSrc : null;
      atts = merged.map((a) => (a.id === id && !a.dataUri && held ? { ...a, dataUri: held } : a));
      const refs = [...ta.value.matchAll(PREVIEW_IMG_REF_RE)].filter((m) => m[2] === id);
      const at = refs[nth] || refs[0];
      if (!at) {
        // The reference went while the photo was open: keep the edit rather than drop it.
        const start = ta.selectionStart ?? ta.value.length;
        const end = ta.selectionEnd ?? start;
        insertText(attachmentSnippet(ref, start, end), start, end);
        return;
      }
      const end = at.index + at[0].length - 1; // the closing parenthesis
      const idStart = end - id.length;
      const newId = ref.slice(ref.lastIndexOf(':') + 1, -1);
      // Leave the caret where the reader had it. insertText would leave it inside the new
      // reference, where the next key typed breaks the id, and with it the photo.
      const place = (at_) => {
        if (at_ <= idStart) return at_;
        return at_ >= end ? at_ + newId.length - id.length : idStart + newId.length + 1;
      };
      const selection = [place(ta.selectionStart), place(ta.selectionEnd)];
      insertText(newId, idStart, end);
      ta.setSelectionRange(selection[0], selection[1]);
    } finally {
      insertsInFlight -= 1;
    }
  }

  // Insert a picked photo as a (auto-downscaled) base64 image at the cursor.
  // A file picker is open: what it returns goes into this note (see isBusy).
  let pickerOpen = false;
  for (const input of [imgInput, fileInput]) {
    input.addEventListener('change', () => { pickerOpen = false; });
    input.addEventListener('cancel', () => { pickerOpen = false; });
  }
  imgBtn.addEventListener('click', () => { pickerOpen = true; imgInput.click(); });
  imgInput.addEventListener('change', async () => {
    const file = imgInput.files && imgInput.files[0];
    imgInput.value = ''; // allow re-picking the same file
    if (file) await insertImageFile(file);
  });

  // Shared ordinary-file pipeline used by the File button, paste, and drop.
  // Files become compact owl-file refs while their bytes live in attachments.
  async function insertAttachmentFile(file) {
    insertsInFlight += 1;
    let bytes;
    try { bytes = new Uint8Array(await file.arrayBuffer()); } finally { insertsInFlight -= 1; }
    let bin = '';
    for (let k = 0; k < bytes.length; k += 0x8000) {
      bin += String.fromCharCode.apply(null, bytes.subarray(k, k + 0x8000));
    }
    const dataUri = `data:${file.type || 'application/octet-stream'};base64,${btoa(bin)}`;
    const { ref, attachments: merged } = attachFile({ name: file.name || 'file', mime: file.type, dataUri }, atts);
    atts = merged;
    const start = ta.selectionStart ?? ta.value.length;
    const end = ta.selectionEnd ?? start;
    const snippet = attachmentSnippet(ref, start, end);
    insertText(snippet, start, end); // keeps undo alive
  }

  function filesFromTransfer(transfer) {
    const itemFiles = [...(transfer?.items || [])]
      .filter((item) => item.kind === 'file')
      .map((item) => item.getAsFile?.())
      .filter(Boolean);
    return itemFiles.length ? itemFiles : [...(transfer?.files || [])];
  }

  async function insertTransferredFiles(files) {
    for (const file of files) {
      if (String(file.type || '').startsWith('image/')) await insertImageFile(file);
      else await insertAttachmentFile(file);
    }
  }

  fileBtn.addEventListener('click', () => { pickerOpen = true; fileInput.click(); });
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files && fileInput.files[0];
    fileInput.value = '';
    if (file) await insertAttachmentFile(file);
  });

  // Word and Excel put a BITMAP of the copied selection on the clipboard beside the real
  // HTML, and that bitmap looks exactly like a pasted photo — which is why a spreadsheet
  // used to land as a picture nobody could edit. Convert the HTML instead whenever it
  // holds anything writable as Markdown. A copied chart or picture carries no such HTML,
  // so it still falls through to the image path below.
  function insertOfficeMarkdown(markdown) {
    const start = ta.selectionStart ?? ta.value.length;
    const end = ta.selectionEnd ?? start;
    insertText(blockSnippet(markdown, start), start, end); // keeps undo alive
  }

  // A table or heading has to start its own block or marked parses it as paragraph text;
  // a single run of words pastes inline, where the cursor already is.
  function blockSnippet(markdown, start) {
    if (!markdown.includes('\n')) return markdown;
    const before = ta.value.slice(0, start);
    let lead = '';
    if (before && !before.endsWith('\n\n')) lead = before.endsWith('\n') ? '\n' : '\n\n';
    return `${lead}${markdown}\n`;
  }

  const clipboardHtml = (transfer) => {
    try { return transfer?.getData?.('text/html') || ''; } catch { return ''; }
  };

  // Copying or cutting an image/file reference keeps its attachment aside for a paste
  // into another note: after a cut, the note it came from saves without it. Kept with
  // its bytes where this editor has them (a Drive image it downloaded), so the note it
  // lands in can upload it again even after this note's save removed it from Drive.
  function keepCopiedAttachments() {
    const ids = referencedAttachmentIds(ta.value.slice(ta.selectionStart, ta.selectionEnd));
    const kept = [...ids].map(attById).filter(Boolean)
      .map((a) => (a.dataUri || !loadedImageData.has(a.id) ? a : { ...a, dataUri: loadedImageData.get(a.id) }));
    if (!kept.length) return;
    rememberCopiedAttachments(kept);
    // A Drive file this editor never downloaded (a file attachment, an image still
    // loading): fetch it now, while its Drive copy is sure to exist.
    for (const att of kept.filter((a) => !a.dataUri && a.driveFileId)) {
      Promise.resolve().then(() => loadImageBytes(att))
        .then((uri) => addCopiedBytes(att.id, uri))
        .catch(() => { /* the paste falls back to the Drive pointer */ });
    }
  }
  ta.addEventListener('copy', keepCopiedAttachments);
  ta.addEventListener('cut', keepCopiedAttachments);

  // Paste real clipboard files through the same paths as the Image/File buttons.
  // Plain text is untouched so the browser retains its normal paste behavior.
  ta.addEventListener('paste', async (e) => {
    const files = filesFromTransfer(e.clipboardData);
    const officeMarkdown = officeClipboardMarkdown(clipboardHtml(e.clipboardData));
    if (officeMarkdown) {
      e.preventDefault();
      insertOfficeMarkdown(officeMarkdown);
      return;
    }
    if (!files.length) {
      // A copied owl-img/owl-file link contains only an id; recover its attachment
      // from the source note so the preview and eventual save keep working.
      const text = e.clipboardData?.getData?.('text/plain') || '';
      if (!recoverAttachments || !/\bowl-(?:img|file):[A-Za-z0-9]+\b/.test(text)) return;
      e.preventDefault();
      const pastedImageIds = imageRefIds(text);
      pastedImageIds.forEach((id) => { recoveringImageIds.add(id); failedImageIds.delete(id); });
      const start = ta.selectionStart ?? ta.value.length;
      insertText(text, start, ta.selectionEnd ?? start);
      let added = false;
      try {
        const recovered = await recoverAttachments({ body: ta.value, attachments: atts.slice() });
        const candidates = Array.isArray(recovered) ? recovered : recovered?.attachments;
        if (Array.isArray(candidates)) {
          const byId = new Map(atts.map((a) => [a.id, a]));
          for (const att of candidates) {
            if (att && !byId.has(att.id)) { byId.set(att.id, att); failedImageIds.delete(att.id); added = true; }
          }
          if (added) atts = [...byId.values()];
        }
      } catch { /* leave the pasted text intact when its source attachment is unavailable */ }
      finally {
        pastedImageIds.forEach((id) => {
          recoveringImageIds.delete(id);
          if (!attById(id)) failedImageIds.add(id);
        });
        if (added) fireChange();
        else refresh();
      }
      return;
    }
    e.preventDefault();
    await insertTransferredFiles(files);
  });

  // Dragging over the body mirrors paste, with a clear target so users know both
  // images and ordinary files can be attached here.
  const hasDraggedFiles = (transfer) => [...(transfer?.types || [])].includes('Files')
    || [...(transfer?.items || [])].some((item) => item.kind === 'file');
  bodyWrap.addEventListener('dragover', (e) => {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    bodyWrap.classList.add('file-drop-active');
  });
  bodyWrap.addEventListener('dragleave', (e) => {
    if (!bodyWrap.contains(e.relatedTarget)) bodyWrap.classList.remove('file-drop-active');
  });
  bodyWrap.addEventListener('drop', async (e) => {
    const files = filesFromTransfer(e.dataTransfer);
    bodyWrap.classList.remove('file-drop-active');
    // Dragging a range out of Excel carries the same bitmap-plus-HTML pair as copying it.
    const officeMarkdown = officeClipboardMarkdown(clipboardHtml(e.dataTransfer));
    if (officeMarkdown) {
      e.preventDefault();
      e.stopPropagation();
      ta.focus();
      insertOfficeMarkdown(officeMarkdown);
      return;
    }
    if (!files.length) return;
    e.preventDefault();
    e.stopPropagation();
    ta.focus();
    await insertTransferredFiles(files);
  });

  if (focusTitle) {
    titleInput.focus();
    titleInput.select();
  }

  return {
    getBody: () => ta.value,
    getTitle: () => titleInput.value,
    getAttachments: () => atts,
    replaceBody, // [Task E10] undo-preserving whole-body replace (Format's Apply path)
    refresh, // repaint the preview in place — lets a late-arriving reading table show up
             // without rebuilding the editor and taking the caret with it
    revealKeyword,
    clearRevealed,
    setShareActionVisible: (id, visible) => { const item = shareItems.get(id); if (item) item.hidden = !visible; },
    // The live content, attachments pruned to what the body still references. The
    // toolbar's per-note export needs the same view the Share menu used to build.
    getSnapshot: shareSnapshot,
    isDirty, // unsaved edits? — lets the app reload a synced-in change without discarding work
    // Where the reader was, so switching away and back does not send them to the top
    // of a long note. Pixel offsets, which are exact for the edit pane because its
    // text is final at render. The PREVIEW is best-effort: images arrive later and
    // re-render it, so on an image-heavy note its position drifts after restore.
    getViewState: () => ({
      top: ta.scrollTop,
      caret: ta.selectionStart,
      previewTop: preview.scrollTop,
    }),
    restoreViewState: (state) => {
      if (!state) return;
      if (Number.isFinite(state.caret)) {
        const at = Math.min(state.caret, ta.value.length);
        ta.setSelectionRange(at, at);
      }
      if (Number.isFinite(state.top)) { ta.scrollTop = state.top; backdrop.scrollTop = ta.scrollTop; }
      if (Number.isFinite(state.previewTop)) preview.scrollTop = state.previewTop;
    },
    // Announce that the open note changed elsewhere. Only used when the editor is
    // dirty; a clean editor is reloaded outright instead of asking.
    notifyRemoteChange: ({ onReload = null } = {}) => { onRemoteReload = onReload; remoteBar.hidden = false; },
    flush: () => doSave({ auto: true }),
    save: () => doSave({ auto: false }), // as the Save button: stores the text even if unchanged
    // Open a photo of this note in the editor (a fresh full-page capture lands here).
    editImage: (id, { onDeleteNote = null } = {}) => editImage(id, { onDeleteNote }),
    // A file is being read for insertion, or a drawing is open for this note.
    isBusy: () => insertsInFlight > 0 || suggestingTitle || pickerOpen || !!document.querySelector('.draw-backdrop'),
    // discard: the reader threw this text away (the note was deleted, or replaced by
    // the version from another device), so nothing still pending here may save it.
    destroy: ({ discard = false } = {}) => {
      destroyed = true;
      sizeSeq += 1; // drop any pending size measurement from this editor
      pronounce.destroy();
      clearTimeout(refreshTimer);
      clearRevealed();
      clearMirror();
      revealRO?.disconnect();
      tableFitRO?.disconnect();
      dismissHeaderPeek?.();
      clearTimeout(editHintTimer);
      document.removeEventListener('pointerdown', onHintPointerDown, true);
      document.removeEventListener('focusin', onHintFocusIn, true);
      document.removeEventListener('keydown', onHintKeydown);
      document.removeEventListener('paste', onHintPaste);
      document.removeEventListener('dragstart', onHintDragStart, true);
      document.removeEventListener('dragend', onHintDragEnd, true);
      hintLayoutRO?.disconnect();
      if (discard) { discarded = true; resaveQueued = false; }
      clearTimeout(saveTimer);
      clearTimeout(renumberTimer); // stop a pending list renumber
      document.removeEventListener('visibilitychange', refreshRelative);
      window.removeEventListener('focus', refreshRelative);
      zoomBar.destroy();
      titleRO?.disconnect();
      document.removeEventListener('keydown', onLightboxKeydown);
      window.removeEventListener('resize', onLightboxResize);
      document.removeEventListener('click', closeShareMenu);
      document.removeEventListener('owl:note-list-toggle', setListLabel);
      cleanupFormatBar?.();
    }, // cancel pending auto-save + stop observing on teardown
  };
}

// Add a hover "Copy" button to every rendered code block.
function decorateCodeBlocks(root) {
  for (const pre of root.querySelectorAll('pre')) {
    if (pre.querySelector('.copy-code')) continue;
    const code = pre.querySelector('code');
    if (!code) continue;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'copy-code';
    btn.textContent = 'Copy';
    btn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(code.textContent);
        btn.textContent = 'Copied';
        setTimeout(() => { btn.textContent = 'Copy'; }, 1200);
      } catch {
        btn.textContent = 'Copy failed';
        setTimeout(() => { btn.textContent = 'Copy'; }, 1200);
      }
    });
    pre.appendChild(btn);
  }
}
