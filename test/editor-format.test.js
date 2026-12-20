import { describe, it, expect, beforeEach, vi } from 'vitest';
vi.mock('../src/lib/image-downscale.js', () => ({
  imageFileToDataUri: vi.fn(async () => 'data:image/webp;base64,AAAA'),
}));
let mockPanesState = { noteListHidden: false, editCollapsed: false };
vi.mock('../src/app/panes.js', () => ({
  isNoteListHidden: vi.fn(() => mockPanesState.noteListHidden),
  isEditCollapsed: vi.fn(() => mockPanesState.editCollapsed),
  toggleNoteList: vi.fn(() => { mockPanesState.noteListHidden = !mockPanesState.noteListHidden; }),
  toggleEditPane: vi.fn(() => { mockPanesState.editCollapsed = !mockPanesState.editCollapsed; }),
  initEditSplitter: vi.fn(),
}));

import { renderEditor } from '../src/app/editor.js';
import { formatActions } from '../src/app/format-bar.js';

beforeEach(() => {
  document.body.innerHTML = '<main id="editor"></main>';
  mockPanesState = { noteListHidden: false, editCollapsed: false };
});

function render(extra = {}) {
  const c = document.getElementById('editor');
  return renderEditor(c, { title: 'T', body: 'hello world', onSave: () => {}, ...extra });
}

const mousedown = () => new MouseEvent('mousedown', { cancelable: true, bubbles: true });

describe('format bar in the editor', () => {
  it('renders between the title row and the body', () => {
    render();
    const kids = [...document.querySelector('.edit-pane').children];
    const idx = (sel) => kids.findIndex((k) => k.matches(sel));
    expect(idx('.format-bar')).toBeGreaterThan(idx('.title-row'));
    expect(idx('.format-bar')).toBeLessThan(idx('.note-body-wrap'));
  });

  it('Bold button wraps the selection, updates the preview, keeps it selected', () => {
    render();
    const ta = document.querySelector('textarea.note-body');
    ta.setSelectionRange(0, 5);
    document.querySelector('.format-bold').dispatchEvent(mousedown());
    expect(ta.value).toBe('**hello** world');
    expect(document.querySelector('.preview-body').innerHTML).toContain('<strong>hello</strong>');
    expect([ta.selectionStart, ta.selectionEnd]).toEqual([2, 7]);
  });

  it('Highlight wraps in <mark> and it survives into the preview', () => {
    render();
    const ta = document.querySelector('textarea.note-body');
    ta.setSelectionRange(0, 5);
    document.querySelector('.format-highlight').dispatchEvent(mousedown());
    expect(ta.value).toBe('<mark>hello</mark> world');
    expect(document.querySelector('.preview-body').innerHTML).toContain('<mark>hello</mark>');
  });

  it('picks a highlight color without losing the textarea selection', () => {
    render();
    const ta = document.querySelector('textarea.note-body');
    ta.setSelectionRange(0, 5);
    const arrow = document.querySelector('.format-highlight-menu');
    arrow.dispatchEvent(mousedown());
    arrow.click();
    const green = document.querySelector('.highlight-swatch[data-color="green"]');
    green.dispatchEvent(mousedown());
    green.click();
    expect(ta.value).toBe('<mark class="highlight-green">hello</mark> world');
    expect(document.querySelector('.preview-body').innerHTML).toContain('class="highlight-green"');
  });

  it('picks a font color without losing the textarea selection', () => {
    render();
    const ta = document.querySelector('textarea.note-body');
    ta.setSelectionRange(0, 5);
    const arrow = document.querySelector('.format-font-color-menu');
    arrow.dispatchEvent(mousedown());
    arrow.click();
    const blue = document.querySelector('.font-color-swatch[data-color="blue"]');
    blue.dispatchEvent(mousedown());
    blue.click();
    expect(ta.value).toBe('<span class="text-color-blue">hello</span> world');
    expect(document.querySelector('.preview-body').innerHTML).toContain('class="text-color-blue"');
  });

  it('aligns the current line left, center or right', () => {
    render();
    const ta = document.querySelector('textarea.note-body');
    ta.setSelectionRange(2, 2);
    document.querySelector('.format-align-center').dispatchEvent(mousedown());
    expect(ta.value).toBe('<span class="text-align-center">hello world</span>');
    expect(document.querySelector('.preview-body').innerHTML).toContain('class="text-align-center"');

    document.querySelector('.format-align-right').dispatchEvent(mousedown());
    expect(ta.value).toBe('<span class="text-align-right">hello world</span>');
  });

  it('changes case from the Aa menu', () => {
    render();
    const ta = document.querySelector('textarea.note-body');
    ta.setSelectionRange(0, 5);
    const caseButton = document.querySelector('.format-case');
    caseButton.dispatchEvent(mousedown());
    caseButton.click();
    const upper = [...document.querySelectorAll('.format-case-popup .format-popup-item')]
      .find((item) => item.textContent === 'UPPERCASE');
    upper.dispatchEvent(mousedown());
    upper.click();
    expect(ta.value).toBe('HELLO world');
    expect([ta.selectionStart, ta.selectionEnd]).toEqual([0, 5]);
  });

  it('inserts the table dimensions chosen from the grid', () => {
    render({ body: '' });
    const arrow = document.querySelector('.format-table-menu');
    arrow.dispatchEvent(mousedown());
    arrow.click();
    const cell = document.querySelector('.table-size-cell[data-column="3"][data-row="2"]');
    cell.dispatchEvent(mousedown());
    cell.click();
    const ta = document.querySelector('textarea.note-body');
    expect(ta.value.trimEnd().split('\n')).toEqual([
      '| title 1 | title 2 | title 3 |',
      '| --- | --- | --- |',
      '|  |  |  |',
    ]);
  });

  // The reported breakages, driven end to end through the real toolbar and
  // checked in the rendered preview rather than in the Markdown source: a
  // wrapper that crosses a cell boundary looks plausible in the textarea and
  // only falls apart once the renderer and sanitizer have had their say.
  const TABLE = '| Name | Qty |\n| --- | --- |\n| apple | 3 |\n';

  it('highlights every selected table cell, not just the first', () => {
    render({ body: TABLE });
    const ta = document.querySelector('textarea.note-body');
    const from = TABLE.indexOf('apple');
    ta.setSelectionRange(from, from + 9); // "apple | 3" — spans the cell boundary
    document.querySelector('.format-highlight').dispatchEvent(mousedown());
    const cells = [...document.querySelectorAll('.preview-body td')];
    expect(cells.map((td) => td.innerHTML)).toEqual(['<mark>apple</mark>', '<mark>3</mark>']);
  });

  it('keeps the delimiter row intact when the whole table is highlighted', () => {
    render({ body: TABLE });
    const ta = document.querySelector('textarea.note-body');
    ta.setSelectionRange(0, TABLE.length);
    document.querySelector('.format-highlight').dispatchEvent(mousedown());
    expect(document.querySelector('.preview-body table')).not.toBeNull();
    expect(ta.value).toContain('| --- | --- |');
  });

  it('colors every selected table cell, not just the first', () => {
    render({ body: TABLE });
    const ta = document.querySelector('textarea.note-body');
    const from = TABLE.indexOf('apple');
    ta.setSelectionRange(from, from + 9);
    document.querySelector('.format-font-color').dispatchEvent(mousedown());
    const colored = document.querySelectorAll('.preview-body td .text-color-red');
    expect(colored).toHaveLength(2);
  });

  it('highlights both paragraphs when the selection crosses a blank line', () => {
    render({ body: 'one\n\ntwo' });
    const ta = document.querySelector('textarea.note-body');
    ta.setSelectionRange(0, 8);
    document.querySelector('.format-highlight').dispatchEvent(mousedown());
    expect(document.querySelectorAll('.preview-body mark')).toHaveLength(2);
  });

  it('UPPERCASE does not strip the color off already-formatted text', () => {
    render({ body: 'hello world' });
    const ta = document.querySelector('textarea.note-body');
    ta.setSelectionRange(0, 5);
    document.querySelector('.format-font-color').dispatchEvent(mousedown());
    ta.setSelectionRange(0, ta.value.length);
    const caseButton = document.querySelector('.format-case');
    caseButton.dispatchEvent(mousedown());
    caseButton.click();
    const upper = [...document.querySelectorAll('.format-case-popup .format-popup-item')]
      .find((item) => item.textContent === 'UPPERCASE');
    upper.dispatchEvent(mousedown());
    upper.click();
    const colored = document.querySelector('.preview-body .text-color-red');
    expect(colored).not.toBeNull();
    expect(colored.textContent).toBe('HELLO');
  });

  it('inserts a size-picked table below an existing one as a second table', () => {
    render({ body: TABLE });
    const ta = document.querySelector('textarea.note-body');
    const caret = TABLE.indexOf('apple');
    ta.setSelectionRange(caret, caret);
    const arrow = document.querySelector('.format-table-menu');
    arrow.dispatchEvent(mousedown());
    arrow.click();
    const cell = document.querySelector('.table-size-cell[data-column="2"][data-row="2"]');
    cell.dispatchEvent(mousedown());
    cell.click();
    expect(document.querySelectorAll('.preview-body table')).toHaveLength(2);
  });

  it('Ctrl+B applies bold from the keyboard and eats the event', () => {
    render();
    const ta = document.querySelector('textarea.note-body');
    ta.setSelectionRange(0, 5);
    const ev = new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, cancelable: true, bubbles: true });
    const prevented = !ta.dispatchEvent(ev);
    expect(prevented).toBe(true);
    expect(ta.value).toBe('**hello** world');
  });

  it('Ctrl+Shift+B is left alone (only bare Ctrl/Cmd combos)', () => {
    render();
    const ta = document.querySelector('textarea.note-body');
    ta.setSelectionRange(0, 5);
    const ev = new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, shiftKey: true, cancelable: true, bubbles: true });
    ta.dispatchEvent(ev);
    expect(ta.value).toBe('hello world'); // unchanged
  });

  it('ignores Ctrl+B during IME composition (isComposing)', () => {
    render();
    const ta = document.querySelector('textarea.note-body');
    ta.setSelectionRange(0, 5);
    const ev = new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, cancelable: true, bubbles: true });
    Object.defineProperty(ev, 'isComposing', { value: true });
    ta.dispatchEvent(ev);
    expect(ta.value).toBe('hello world'); // unchanged — composition must never be clobbered
  });

  it('numbered-list button skips the heading line', () => {
    render({ body: '## T\nx' });
    const ta = document.querySelector('textarea.note-body');
    ta.setSelectionRange(0, 6);
    document.querySelector('.format-ordered-list').dispatchEvent(mousedown());
    expect(ta.value).toBe('## T\n1. x');
  });

  it('list button on only a heading line does nothing and does not throw', () => {
    render({ body: '## T' });
    const ta = document.querySelector('textarea.note-body');
    ta.setSelectionRange(0, 4);
    document.querySelector('.format-bullet-list').dispatchEvent(mousedown());
    expect(ta.value).toBe('## T');
  });
});

// jsdom does not implement the browser's editing history. This small stand-in
// models the part the editor relies on: every execCommand('insertText') call is
// one history entry, and undo restores the value and selection from before it.
// That lets these tests catch a toolbar action that bypasses insertText (or splits
// one click across multiple native edits) without duplicating the format logic.
function installNativeUndoHarness(ta) {
  const original = Object.getOwnPropertyDescriptor(document, 'execCommand');
  const past = [];
  const execCommand = vi.fn((command, _showUi, text) => {
    if (command === 'insertText') {
      past.push({
        value: ta.value,
        selectionStart: ta.selectionStart,
        selectionEnd: ta.selectionEnd,
      });
      ta.setRangeText(String(text), ta.selectionStart, ta.selectionEnd, 'end');
      ta.dispatchEvent(new InputEvent('input', {
        bubbles: true,
        inputType: 'insertText',
        data: String(text),
      }));
      return true;
    }
    if (command === 'undo') {
      const previous = past.pop();
      if (!previous) return false;
      ta.value = previous.value;
      ta.setSelectionRange(previous.selectionStart, previous.selectionEnd);
      ta.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'historyUndo' }));
      return true;
    }
    return false;
  });
  Object.defineProperty(document, 'execCommand', { configurable: true, value: execCommand });

  return {
    execCommand,
    historyDepth: () => past.length,
    undo: () => execCommand('undo'),
    restore: () => {
      if (original) Object.defineProperty(document, 'execCommand', original);
      else delete document.execCommand;
    },
  };
}

const FORMAT_ACTION_IDS = formatActions().filter((action) => !action.divider).map((action) => action.id);

function activateFormatAction(id) {
  if (id === 'case') {
    document.querySelector('.format-case').click();
    [...document.querySelectorAll('.format-case-popup .format-popup-item')]
      .find((item) => item.textContent === 'UPPERCASE')
      .click();
    return;
  }
  if (id === 'reference') {
    document.querySelector('.format-reference').click();
    document.querySelector('.reference-insert').click();
    return;
  }
  document.querySelector(`.format-${id}`).dispatchEvent(mousedown());
}

describe('format bar undo', () => {
  it('keeps the undo matrix in sync with every editing button', () => {
    expect(FORMAT_ACTION_IDS).toEqual([
      'bold', 'italic', 'underline', 'strike', 'case', 'font-color', 'highlight',
      'heading', 'bullet-list', 'ordered-list', 'reference', 'align-left',
      'align-center', 'align-right', 'link', 'table',
    ]);
  });

  it.each(FORMAT_ACTION_IDS)('%s is one edit that undo restores', (id) => {
    const editor = render();
    const ta = document.querySelector('textarea.note-body');
    const original = ta.value;
    ta.setSelectionRange(0, 5);
    const history = installNativeUndoHarness(ta);

    try {
      activateFormatAction(id);
      expect(ta.value).not.toBe(original);
      expect(history.execCommand.mock.calls.filter(([command]) => command === 'insertText')).toHaveLength(1);
      expect(history.historyDepth()).toBe(1);

      expect(history.undo()).toBe(true);
      expect(ta.value).toBe(original);
      expect(history.historyDepth()).toBe(0);
    } finally {
      history.restore();
      editor.destroy();
    }
  });
});

describe('Enter inside a table', () => {
  const TABLE = '| Step | Sketch |\n| --- | --- |\n| walk | sketch |';

  function pressEnter(ta, caret) {
    ta.selectionStart = ta.selectionEnd = caret;
    const ev = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true, bubbles: true });
    const prevented = !ta.dispatchEvent(ev);
    return prevented;
  }

  it('adds a matching empty row and consumes the keypress', () => {
    render({ body: TABLE });
    const ta = document.querySelector('.note-body');
    expect(pressEnter(ta, TABLE.length)).toBe(true); // preventDefault -> no stray newline
    expect(ta.value.split('\n')[3]).toBe('|  |  |');
  });

  it('leaves Enter alone outside a table', () => {
    render({ body: 'plain prose' });
    const ta = document.querySelector('.note-body');
    expect(pressEnter(ta, 5)).toBe(false); // not prevented -> the textarea inserts its own newline
    expect(ta.value).toBe('plain prose');
  });

  it('does not hijack Shift+Enter', () => {
    render({ body: TABLE });
    const ta = document.querySelector('.note-body');
    ta.selectionStart = ta.selectionEnd = TABLE.length;
    const ev = new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, cancelable: true, bubbles: true });
    expect(!ta.dispatchEvent(ev)).toBe(false);
    expect(ta.value).toBe(TABLE);
  });

  it('walks out of the table when Enter lands on an empty row', () => {
    const body = `${TABLE}\n|  |  |`;
    render({ body });
    const ta = document.querySelector('.note-body');
    pressEnter(ta, body.length - 3);
    expect(ta.value).toBe(`${TABLE}\n`);
  });
});

describe('Enter in a list', () => {
  function pressEnter(ta, caret = ta.value.length) {
    ta.selectionStart = ta.selectionEnd = caret;
    return !ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', cancelable: true, bubbles: true }));
  }

  it('starts the next bullet and the next number', () => {
    render({ body: '- milk' });
    let ta = document.querySelector('.note-body');
    expect(pressEnter(ta)).toBe(true);
    expect(ta.value).toBe('- milk\n- ');
    expect(ta.selectionStart).toBe(ta.value.length);

    render({ body: '1. one\n2. two' });
    ta = document.querySelector('.note-body');
    pressEnter(ta);
    expect(ta.value).toBe('1. one\n2. two\n3. ');
  });

  it('renumbers the items below a new one inserted mid-list', async () => {
    render({ body: '1. one\n2. two\n3. three' });
    const ta = document.querySelector('.note-body');
    pressEnter(ta, '1. one'.length);
    await new Promise((resolve) => setTimeout(resolve, 0)); // the renumber runs one task later
    expect(ta.value).toBe('1. one\n2. \n3. two\n4. three');
  });

  it('ends the list when Enter lands on an empty item, and leaves Shift+Enter alone', () => {
    render({ body: '- milk\n- ' });
    const ta = document.querySelector('.note-body');
    pressEnter(ta);
    expect(ta.value).toBe('- milk\n');
    ta.value = '- milk';
    ta.selectionStart = ta.selectionEnd = ta.value.length;
    expect(!ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, cancelable: true, bubbles: true }))).toBe(false);
  });
});

describe('Alt+Enter inside a table cell', () => {
  const TABLE = '| Symbol | Mouth |\n| --- | --- |\n| ɔi | boy |';

  function pressAltEnter(ta, start, end = start) {
    ta.setSelectionRange(start, end);
    const ev = new KeyboardEvent('keydown', { key: 'Enter', altKey: true, cancelable: true, bubbles: true });
    return !ta.dispatchEvent(ev);
  }

  it('inserts <br> in the source and renders another line in the same cell', () => {
    render({ body: TABLE });
    const ta = document.querySelector('.note-body');
    const caret = TABLE.indexOf('boy') + 3;
    expect(pressAltEnter(ta, caret)).toBe(true);
    expect(ta.value).toContain('| ɔi | boy<br> |');
    expect(document.querySelector('.preview-body td:last-child').innerHTML).toBe('boy<br>');
    expect(ta.selectionStart).toBe(caret + 4);
  });

  it('does not consume Alt+Enter outside a table', () => {
    render({ body: 'plain prose' });
    const ta = document.querySelector('.note-body');
    expect(pressAltEnter(ta, 5)).toBe(false);
    expect(ta.value).toBe('plain prose');
  });
});

describe('Tab between table cells', () => {
  const TABLE = '| one | two |\n| --- | --- |\n| aa | bb |';

  function pressTab(ta, caret, shift = false) {
    ta.selectionStart = ta.selectionEnd = caret;
    const ev = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: shift, cancelable: true, bubbles: true });
    return !ta.dispatchEvent(ev); // true when prevented
  }

  it('selects the next cell and consumes the keypress', () => {
    render({ body: TABLE });
    const ta = document.querySelector('.note-body');
    expect(pressTab(ta, TABLE.indexOf('one'))).toBe(true);
    expect(ta.value.slice(ta.selectionStart, ta.selectionEnd)).toBe('two');
  });

  it('Shift+Tab selects the previous cell', () => {
    render({ body: TABLE });
    const ta = document.querySelector('.note-body');
    pressTab(ta, TABLE.indexOf('two'), true);
    expect(ta.value.slice(ta.selectionStart, ta.selectionEnd)).toBe('one');
  });

  it('opens a new row when tabbing past the last cell', () => {
    render({ body: TABLE });
    const ta = document.querySelector('.note-body');
    pressTab(ta, TABLE.indexOf('bb'));
    expect(ta.value).toBe(`${TABLE}\n|  |  |`);
  });

  // Tab must stay escapable: outside a table, and on Shift+Tab in the first
  // cell, the keypress is NOT consumed so focus can leave the textarea.
  it('does not consume Tab outside a table', () => {
    render({ body: 'plain prose' });
    const ta = document.querySelector('.note-body');
    expect(pressTab(ta, 3)).toBe(false);
  });

  it('does not consume Shift+Tab in the very first cell', () => {
    render({ body: TABLE });
    const ta = document.querySelector('.note-body');
    expect(pressTab(ta, TABLE.indexOf('one'), true)).toBe(false);
  });
});

describe('typing a new header cell widens the rows below', () => {
  // The reported case: the user types a third header cell and the rows below
  // must gain their empty cells in the NOTE TEXT, with no button press.
  const TYPED = '| title 1 | title 2 | xxx|\n| --- | --- |\n|  |  |\n|  |  ';

  it('fills the rows out on the input event', () => {
    render({ body: '' });
    const ta = document.querySelector('.note-body');
    ta.value = TYPED;
    ta.selectionStart = ta.selectionEnd = TYPED.indexOf('xxx') + 3;
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    expect(ta.value.split('\n')).toEqual([
      '| title 1 | title 2 | xxx |',
      '| --- | --- | --- |',
      '|  |  |  |',
      '|  |  |  |',
    ]);
  });

  it('keeps the caret where the user was typing', () => {
    render({ body: '' });
    const ta = document.querySelector('.note-body');
    ta.value = TYPED;
    ta.selectionStart = ta.selectionEnd = TYPED.indexOf('xxx') + 3;
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    expect(ta.value.slice(0, ta.selectionStart)).toBe('| title 1 | title 2 | xxx');
  });

  it('does not fight ordinary typing outside a table', () => {
    render({ body: 'prose' });
    const ta = document.querySelector('.note-body');
    ta.value = 'prose and more';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    expect(ta.value).toBe('prose and more');
  });

  it('settles after one pass rather than looping', () => {
    render({ body: '' });
    const ta = document.querySelector('.note-body');
    ta.value = TYPED;
    ta.selectionStart = ta.selectionEnd = TYPED.indexOf('xxx') + 3;
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    const settled = ta.value;
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    expect(ta.value).toBe(settled);
  });
});

describe('deleting a table column', () => {
  // Regression: sizing every row to the WIDEST meant the body rows instantly
  // re-widened the header, so deleting a column undid itself and a table could
  // never go back to fewer columns.
  const WIDE = '| title 1 | title 2 | xxx |\n| --- | --- | --- |\n|  |  |  |';

  function typeBody(ta, value, caret) {
    ta.value = value;
    ta.selectionStart = ta.selectionEnd = caret ?? value.length;
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  }

  it('narrows the whole table when the header cell is deleted', () => {
    render({ body: WIDE });
    const ta = document.querySelector('.note-body');
    typeBody(ta, WIDE.replace('| title 1 | title 2 | xxx |', '| title 1 | title 2 |'), 5);
    expect(ta.value.split('\n')).toEqual([
      '| title 1 | title 2 |',
      '| --- | --- |',
      '|  |  |',
    ]);
  });

  it('keeps a cell that still has content in it', () => {
    render({ body: '' });
    const ta = document.querySelector('.note-body');
    typeBody(ta, '| a | b |\n| --- | --- | --- |\n| 1 | 2 | keep |', 3);
    expect(ta.value.split('\n')[2]).toBe('| 1 | 2 | keep |');
  });

  it('wraps preview tables in a resizable frame, preserves width across refresh, and resets on double-click', () => {
    const editor = render({ body: '| Col A | Col B |\n| --- | --- |\n| 1 | 2 |' });
    const frame = document.querySelector('.preview-body .preview-table-frame');
    const handle = frame.querySelector('.preview-table-resize');
    const table = frame.querySelector('.preview-table-scroll > table');
    expect(frame).toBeTruthy();
    expect(handle).toBeTruthy();
    expect(table).toBeTruthy();
    // Single direct child inside .preview-body keeps blockRanges indexing intact.
    expect(document.querySelector('.preview-body').children).toHaveLength(1);

    // Drag wider from a mocked 600px start width by +220px -> 820px (jsdom clientWidth is 0 -> maxWidth 2400).
    frame.getBoundingClientRect = () => ({ width: 600, height: 120, top: 0, left: 0, right: 600, bottom: 120 });
    const pointer = (type, clientX) => new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX });
    handle.dispatchEvent(pointer('pointerdown', 600));
    window.dispatchEvent(pointer('pointermove', 820));
    window.dispatchEvent(pointer('pointerup', 820));

    expect(frame.style.width).toBe('820px');
    expect(frame.style.maxWidth).toBe('none');
    expect(frame.classList.contains('is-resized')).toBe(true);

    // Refreshing the preview preserves the dragged width for this note.
    editor.refresh();
    const afterRefresh = document.querySelector('.preview-body .preview-table-frame');
    expect(afterRefresh.style.width).toBe('820px');
    expect(afterRefresh.style.maxWidth).toBe('none');

    // Double-clicking the handle resets width to default.
    afterRefresh.querySelector('.preview-table-resize').dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    expect(afterRefresh.style.width).toBe('');
    expect(afterRefresh.style.maxWidth).toBe('');
    expect(afterRefresh.classList.contains('is-resized')).toBe(false);
  });

  it('resizes individual columns by dragging header borders, persists across refresh, and resets on double-click', () => {
    const editor = render({ body: '| A | B | C |\n| --- | --- | --- |\n| 1 | 2 | 3 |' });
    const frame = document.querySelector('.preview-body .preview-table-frame');
    const ths = [...frame.querySelectorAll('thead th')];
    expect(ths).toHaveLength(3);
    // Handles on first two columns only; the last column edge uses the table-width handle.
    const handles = [...frame.querySelectorAll('.preview-col-resize')];
    expect(handles).toHaveLength(2);

    ths.forEach((th, i) => {
      th.getBoundingClientRect = () => ({ width: 150, height: 32, top: 0, left: i * 150, right: (i + 1) * 150, bottom: 32 });
    });
    const pointer = (type, clientX) => new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX });
    const guide = frame.querySelector('.preview-col-guide');
    expect(guide).toBeTruthy();
    handles[0].dispatchEvent(pointer('pointerdown', 150));
    expect(guide.classList.contains('is-visible')).toBe(true);
    window.dispatchEvent(pointer('pointermove', 250));
    window.dispatchEvent(pointer('pointerup', 250));
    expect(guide.classList.contains('is-visible')).toBe(false);

    const table = frame.querySelector('table');
    const cols = [...table.querySelectorAll('colgroup.preview-table-cols > col')];
    expect(cols.map((c) => c.style.width)).toEqual(['250px', '150px', '150px']);
    expect(table.style.tableLayout).toBe('fixed');
    expect(table.style.width).toBe('550px');

    // Refresh preserves column widths.
    editor.refresh();
    const afterRefresh = document.querySelector('.preview-body .preview-table-frame');
    const afterCols = [...afterRefresh.querySelectorAll('colgroup.preview-table-cols > col')];
    expect(afterCols.map((c) => c.style.width)).toEqual(['250px', '150px', '150px']);

    // Double-clicking a column handle resets column widths while leaving table frame intact.
    afterRefresh.querySelector('.preview-col-resize').dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
    const resetTable = afterRefresh.querySelector('table');
    expect(resetTable.querySelector('colgroup.preview-table-cols')).toBeNull();
    expect(resetTable.style.tableLayout).toBe('');
    expect(resetTable.style.width).toBe('');
  });

  it('scales column guide position and drag deltas accurately when preview zoom is 75%', () => {
    render({ body: '| A | B | C |\n| --- | --- | --- |\n| 1 | 2 | 3 |', previewZoom: { value: 0.75 } });
    const frame = document.querySelector('.preview-body .preview-table-frame');
    const ths = [...frame.querySelectorAll('thead th')];
    const handles = [...frame.querySelectorAll('.preview-col-resize')];
    const guide = frame.querySelector('.preview-col-guide');

    // Simulate Chromium at 75% zoom: local widths are 200px each (total 600px),
    // so viewport getBoundingClientRect() widths are 150px each (total 450px).
    frame.getBoundingClientRect = () => ({ width: 450, height: 150, top: 0, left: 20, right: 470, bottom: 150 });
    ths.forEach((th, i) => {
      th.getBoundingClientRect = () => ({ width: 150, height: 30, top: 0, left: 20 + i * 150, right: 20 + (i + 1) * 150, bottom: 30 });
    });
    // Handle 1 sits at the right border of column 2 (local x = 400 -> viewport x = 20 + 300 = 320).
    handles[1].getBoundingClientRect = () => ({ width: 6, height: 30, top: 0, left: 317, right: 323, bottom: 30 });

    const pointer = (type, clientX) => new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX });
    handles[1].dispatchEvent(pointer('pointerdown', 320));
    // Guide must land at local x = 399px (400 - 1), NOT 299px (double-zoomed).
    expect(guide.style.left).toBe('399px');
    expect(frame.classList.contains('is-table-resizing')).toBe(false);

    // Dragging +75 viewport px at 75% zoom adds +100 local px to col 2 without shrinking cols 1 or 3.
    window.dispatchEvent(pointer('pointermove', 395));
    window.dispatchEvent(pointer('pointerup', 395));
    const cols = [...frame.querySelectorAll('colgroup.preview-table-cols > col')];
    expect(cols.map((c) => c.style.width)).toEqual(['200px', '300px', '200px']);
    expect(frame.querySelector('table').style.width).toBe('700px');
    expect(frame.style.width).toBe('702px');
  });

  it('auto-fits a wide table to the preview panel via the top-left icon, persists across refresh, and toggles off cleanly', () => {
    const editor = render({
      body: '| Col1 | Col2 | Description | Buy | Sell | Hold | AI |\n| --- | --- | --- | --- | --- | --- | --- |\n| E1 | On | Long text | 09:40 | 15:40 | 3d | Yes |',
    });
    const preview = document.querySelector('.preview');
    preview.style.paddingLeft = '28px';
    Object.defineProperty(preview, 'clientWidth', { configurable: true, value: 820 });

    const frame = document.querySelector('.preview-body .preview-table-frame');
    const fitBtn = frame.querySelector('.preview-table-fit');
    expect(fitBtn).toBeTruthy();
    expect(fitBtn.getAttribute('aria-pressed')).toBe('false');

    // Mock natural single-line column widths totaling 1590px (col 3 is 680px -> capped to 320px -> sum 1230px).
    const mockWidths = [120, 95, 680, 165, 165, 105, 260];
    const applyMockRects = (root) => {
      [...root.querySelectorAll('thead th')].forEach((th, i) => {
        th.getBoundingClientRect = () => ({ width: mockWidths[i], height: 32, top: 0, left: 0, right: mockWidths[i], bottom: 32 });
      });
    };
    applyMockRects(frame);

    fitBtn.click();
    expect(fitBtn.getAttribute('aria-pressed')).toBe('true');
    expect(frame.classList.contains('is-auto-fit')).toBe(true);
    // Reclaims 18px of the 28px left padding and expands to 820 - 20 = 800px.
    expect(frame.style.marginLeft).toBe('-18px');
    expect(frame.style.width).toBe('800px');

    const table = frame.querySelector('table');
    const cols = [...table.querySelectorAll('colgroup.preview-table-cols > col')];
    // Wide prose column capped at 320px; sum = 1230px; zoom fits 798 / 1230 = 0.648 cleanly.
    expect(cols.map((c) => c.style.width)).toEqual(['120px', '95px', '320px', '165px', '165px', '105px', '260px']);
    expect(table.style.width).toBe('1230px');
    expect(Number(table.style.zoom)).toBeCloseTo(0.648, 3);
    expect(1230 * Number(table.style.zoom)).toBeLessThanOrEqual(798);

    // Persists across live refresh.
    editor.refresh();
    const afterFrame = document.querySelector('.preview-body .preview-table-frame');
    expect(afterFrame.classList.contains('is-auto-fit')).toBe(true);
    expect(afterFrame.querySelector('.preview-table-fit').getAttribute('aria-pressed')).toBe('true');

    // Clicking again toggles Auto-fit off and restores defaults.
    afterFrame.querySelector('.preview-table-fit').click();
    expect(afterFrame.classList.contains('is-auto-fit')).toBe(false);
    expect(afterFrame.style.width).toBe('');
    expect(afterFrame.style.marginLeft).toBe('');
    expect(afterFrame.querySelector('table').style.zoom).toBe('');
    expect(afterFrame.querySelector('colgroup.preview-table-cols')).toBeNull();
  });

  it('shows a floating header peek on left-click hold inside a scrolled long table and cancels on drag-selection', () => {
    vi.useFakeTimers();
    try {
      render({
        body: '| Engine | Status | Trigger |\n| --- | --- | --- |\n| E1 | On | Gap |\n| E2 | Off | Rebalance |',
      });
      const preview = document.querySelector('.preview');
      const frame = document.querySelector('.preview-body .preview-table-frame');
      const scroll = frame.querySelector('.preview-table-scroll');
      const table = frame.querySelector('table');
      const thead = table.querySelector('thead');
      const cell = table.querySelectorAll('tbody tr')[1].querySelectorAll('td')[1]; // "Off" (col 1)

      preview.getBoundingClientRect = () => ({ left: 10, right: 710, top: 50, bottom: 550, width: 700, height: 500 });
      scroll.getBoundingClientRect = () => ({ left: 38, right: 682, top: -120, bottom: 520, width: 644, height: 640 });
      table.getBoundingClientRect = () => ({ left: 38, right: 682, top: -120, bottom: 520, width: 644, height: 640 });
      [...thead.querySelectorAll('th')].forEach((th, i) => {
        th.getBoundingClientRect = () => ({ left: 38 + i * 200, right: 238 + i * 200, top: -120, bottom: -80, width: 200, height: 40 });
      });

      const pointer = (type, x, y = 300) => new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y });

      // 1) When thead is visible, left-click hold does nothing.
      thead.getBoundingClientRect = () => ({ left: 38, right: 682, top: 60, bottom: 100, width: 644, height: 40 });
      cell.dispatchEvent(pointer('pointerdown', 260, 300));
      vi.advanceTimersByTime(250);
      expect(document.querySelector('.preview-table-header-peek')).toBeNull();
      window.dispatchEvent(pointer('pointerup', 260, 300));

      // 2) When thead has scrolled off the top, dragging > 6px cancels the peek (preserves text selection).
      thead.getBoundingClientRect = () => ({ left: 38, right: 682, top: -120, bottom: -80, width: 644, height: 40 });
      cell.dispatchEvent(pointer('pointerdown', 260, 300));
      window.dispatchEvent(pointer('pointermove', 280, 300));
      vi.advanceTimersByTime(250);
      expect(document.querySelector('.preview-table-header-peek')).toBeNull();
      window.dispatchEvent(pointer('pointerup', 280, 300));

      // 3) Holding stationary for >= 180ms displays the floating header with matching column highlighted.
      cell.dispatchEvent(pointer('pointerdown', 260, 300));
      vi.advanceTimersByTime(190);
      const peek = document.querySelector('.preview-table-header-peek');
      expect(peek).toBeTruthy();
      expect(peek.classList.contains('is-visible')).toBe(true);
      expect(peek.style.left).toBe('38px');
      expect(peek.style.top).toBe('54px');
      const peekHeaders = [...peek.querySelectorAll('th')];
      expect(peekHeaders.map((h) => h.textContent)).toEqual(['Engine', 'Status', 'Trigger']);
      expect(peekHeaders[1].classList.contains('is-peek-active')).toBe(true);
      expect(peek.querySelector('.preview-col-resize')).toBeNull();

      // Releasing mouse removes the floating header cleanly.
      window.dispatchEvent(pointer('pointerup', 260, 300));
      expect(document.querySelector('.preview-table-header-peek')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
