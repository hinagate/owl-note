// "Was I understood?" for speaking practice: what the browser's on-device recogniser wrote
// down, compared word by word with what was meant. Pure, so it can be tested with no
// microphone: the recording and the recognition are in lib/voice-take.js.
//
// A recogniser guesses the word a speaker MEANT. So this cannot say a sound was off, only
// that a word came out as another word or did not come out at all.

import { numberWords } from './english-forms.js';

const DIGIT_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
const ORDINAL_LAST = {
  one: 'first', two: 'second', three: 'third', four: 'fourth', five: 'fifth',
  six: 'sixth', seven: 'seventh', eight: 'eighth', nine: 'ninth', ten: 'tenth',
  eleven: 'eleventh', twelve: 'twelfth', thirteen: 'thirteenth', fourteen: 'fourteenth',
  fifteen: 'fifteenth', sixteen: 'sixteenth', seventeen: 'seventeenth', eighteen: 'eighteenth',
  nineteen: 'nineteenth', twenty: 'twentieth', thirty: 'thirtieth', forty: 'fortieth',
  fifty: 'fiftieth', sixty: 'sixtieth', seventy: 'seventieth', eighty: 'eightieth',
  ninety: 'ninetieth', hundred: 'hundredth', thousand: 'thousandth',
};

const key = (word) => word.toLowerCase().replace(/[’‘＇]/g, "'").replace(/^'+|'+$/g, '');

function cardinalWords(clean) {
  if (/^[1-9]\d{3}$/.test(clean)) {
    const n = Number(clean);
    const rest = n % 1000;
    const head = [...numberWords(String(Math.floor(n / 1000))), 'thousand'];
    return rest ? [...head, ...numberWords(String(rest))] : head;
  }
  return numberWords(clean);
}

function expandNumericToken(raw) {
  let token = raw;
  const prefix = token.startsWith('$') ? '$' : '';
  const suffix = token.endsWith('%') ? '%' : '';
  if (prefix) token = token.slice(1);
  if (suffix) token = token.slice(0, -1);

  const hasComma = token.includes(',');
  const ordinalMatch = /^(\d{1,3}(?:,\d{3})*|\d+)(st|nd|rd|th)$/i.exec(token);
  if (ordinalMatch && !prefix && !suffix) {
    const clean = ordinalMatch[1].replace(/,/g, '');
    const words = cardinalWords(clean);
    if (!words) return [key(raw)];
    const last = words[words.length - 1];
    return [...words.slice(0, -1), ORDINAL_LAST[last] || `${last}th`];
  }

  const clean = token.replace(/,/g, '');
  let words = null;
  if (/^\d+(?:\.\d+)?$/.test(clean)) {
    const [intPart, fracPart] = clean.split('.');
    // Bare 4-digit numbers can be years (2026 -> twenty twenty six); comma-grouped,
    // prefixed, suffixed, or decimal numbers are cardinal quantities (1,200 -> one thousand two hundred).
    const intWords = (hasComma || prefix || suffix || fracPart)
      ? cardinalWords(intPart)
      : numberWords(intPart);
    if (intWords) {
      words = fracPart
        ? [...intWords, 'point', ...[...fracPart].map((d) => DIGIT_WORDS[Number(d)])]
        : intWords;
    }
  }
  if (!words) return [key(clean || raw)];
  if (prefix === '$') {
    const singular = clean === '1';
    words = [...words, singular ? 'dollar' : 'dollars'];
  }
  if (suffix === '%') words = [...words, 'percent'];
  return words;
}

// Chrome's on-device en-US recogniser writes American spellings even when the note uses
// British/HK/AU English. Map unambiguous pairs to a shared canonical form.
const UK_TO_US_EXACT = new Map([
  ['aeroplane', 'airplane'], ['aeroplanes', 'airplanes'], ['ageing', 'aging'],
  ['amongst', 'among'], ['analogue', 'analog'], ['axe', 'ax'],
  ['burnt', 'burned'], ['cancelled', 'canceled'], ['cancelling', 'canceling'],
  ['catalogue', 'catalog'], ['catalogues', 'catalogs'], ['cheque', 'check'],
  ['cheques', 'checks'], ['counselled', 'counseled'], ['counselling', 'counseling'],
  ['counsellor', 'counselor'], ['counsellors', 'counselors'],
  ['defence', 'defense'], ['defences', 'defenses'], ['dialled', 'dialed'],
  ['dialling', 'dialing'], ['dialogue', 'dialog'], ['dialogues', 'dialogs'],
  ['doughnut', 'donut'], ['doughnuts', 'donuts'], ['dreamt', 'dreamed'],
  ['enrol', 'enroll'], ['enrols', 'enrolls'], ['enrolment', 'enrollment'],
  ['fuelled', 'fueled'], ['fuelling', 'fueling'], ['fulfil', 'fulfill'],
  ['fulfils', 'fulfills'], ['fulfilment', 'fulfillment'],
  ['grey', 'gray'], ['greys', 'grays'], ['jewellery', 'jewelry'],
  ['judgement', 'judgment'], ['acknowledgement', 'acknowledgment'],
  ['kerb', 'curb'], ['labelled', 'labeled'], ['labelling', 'labeling'],
  ['learnt', 'learned'], ['licence', 'license'], ['licences', 'licenses'],
  ['manoeuvre', 'maneuver'], ['manoeuvres', 'maneuvers'],
  ['marvelled', 'marveled'], ['marvelling', 'marveling'], ['marvellous', 'marvelous'],
  ['maths', 'math'], ['modelled', 'modeled'], ['modelling', 'modeling'],
  ['monologue', 'monolog'], ['mould', 'mold'], ['mum', 'mom'],
  ['offence', 'offense'], ['offences', 'offenses'], ['ok', 'okay'],
  ['omelette', 'omelet'], ['plough', 'plow'],
  ['practise', 'practice'], ['practised', 'practiced'], ['practises', 'practices'], ['practising', 'practicing'],
  ['programme', 'program'], ['programmes', 'programs'], ['prologue', 'prolog'],
  ['pyjamas', 'pajamas'], ['sceptical', 'skeptical'],
  ['signalled', 'signaled'], ['signalling', 'signaling'], ['skilful', 'skillful'],
  ['smelt', 'smelled'], ['spelt', 'spelled'], ['towards', 'toward'],
  ['travelled', 'traveled'], ['travelling', 'traveling'], ['traveller', 'traveler'], ['travellers', 'travelers'],
  ['tyre', 'tire'], ['tyres', 'tires'], ['whilst', 'while'], ['wilful', 'willful'],
  ['cos', 'because'], ['coz', 'because'],
]);
const UK_OUR_STEMS = /^(arm|behavi|col|endeav|fav|flav|glam|harb|hon|hum|lab|neighb|od|parl|rum|sav|splend|vap|vig)our(s|ed|ing|ful|less|ite|ites|hood|hoods)?$/;
const UK_RE_STEMS = /^(calib|cent|fib|lit|lust|meag|met|mit|nit|och|sab|somb|spect|theat)re(s|d)?$/;
const UK_ISE_STEMS = /^(apolog|author|capital|categor|central|character|commercial|critic|custom|decentral|digital|dramat|econom|emphas|energ|familiar|fertil|final|general|global|harmon|hospital|human|ideal|immortal|industrial|initial|item|legal|local|magnet|material|maxim|mechan|memor|minim|mobil|modern|monopol|national|natural|neutral|normal|optim|organ|penal|personal|polar|popular|priorit|public|rational|real|recogn|revolution|sanit|satir|social|special|stabil|standard|subsid|summar|symbol|sympath|synchron|terror|theor|traumat|urban|util|verbal|victim|visual)is(e|ed|es|ing|ation|ations|er|ers)$/;
const UK_YSE_STEMS = /^(anal|paral)ys(e|ed|es|ing)$/;

function canonicalSpelling(word) {
  if (UK_TO_US_EXACT.has(word)) return UK_TO_US_EXACT.get(word);
  if (UK_OUR_STEMS.test(word)) return word.replace('our', 'or');
  if (UK_RE_STEMS.test(word)) return word.replace(/re(s|d)?$/, 'er$1');
  if (UK_ISE_STEMS.test(word)) return word.replace(/is(e|ed|es|ing|ation|ations|er|ers)$/, 'iz$1');
  if (UK_YSE_STEMS.test(word)) return word.replace(/ys(e|ed|es|ing)$/, 'yz$1');
  return word;
}

const HOMOPHONE_GROUPS = [
  ['to', 'too', 'two'],
  ['their', 'there', "they're"],
  ['your', "you're"],
  ['its', "it's"],
  ['whose', "who's"],
  ['for', 'four'],
  ['one', 'won'],
  ['by', 'buy', 'bye'],
  ['no', 'know'],
  ['hear', 'here'],
  ['our', 'hour'],
  ['right', 'write'],
  ['sea', 'see'],
  ['son', 'sun'],
  ['week', 'weak'],
  ['peace', 'piece'],
  ['meet', 'meat'],
  ['wait', 'weight'],
  ['break', 'brake'],
  ['wear', 'where'],
  ['threw', 'through'],
  ['passed', 'past'],
  ['weather', 'whether'],
  ['allowed', 'aloud'],
  ['be', 'bee'],
  ['new', 'knew'],
  ['made', 'maid'],
  ['mail', 'male'],
  ['pair', 'pear'],
  ['bare', 'bear'],
  ['flower', 'flour'],
  ['board', 'bored'],
  ['whole', 'hole'],
  ['way', 'weigh'],
  ['would', 'wood'],
  ['role', 'roll'],
  ['cite', 'site', 'sight'],
  ['cell', 'sell'],
  ['cent', 'sent', 'scent'],
  ['die', 'dye'],
  ['hi', 'high'],
  ['not', 'knot'],
  ['so', 'sew'],
  ['tail', 'tale'],
  ['vain', 'vein'],
  ['waste', 'waist'],
  ['dear', 'deer'],
  ['heal', 'heel'],
  ['higher', 'hire'],
  ['plain', 'plane'],
  ['principal', 'principle'],
  ['compliment', 'complement'],
  ['stair', 'stare'],
  ['steel', 'steal'],
  ['suite', 'sweet'],
  ['war', 'wore'],
  ['feat', 'feet'],
  ['flew', 'flu'],
  ['great', 'grate'],
  ['loan', 'lone'],
  ['morning', 'mourning'],
  ['none', 'nun'],
  ['peak', 'peek'],
  ['pray', 'prey'],
  ['rain', 'reign'],
  ['scene', 'seen'],
  ['seam', 'seem'],
  ['sole', 'soul'],
  ['some', 'sum'],
  ['tide', 'tied'],
  ['toe', 'tow'],
  ['which', 'witch'],
  ['lite', 'light'],
];

const HOMOPHONE_ID = new Map();
HOMOPHONE_GROUPS.forEach((group, groupId) => {
  for (const word of group) HOMOPHONE_ID.set(word, groupId);
});

/** Fallback homophone check for common English pairs when IPA lookup is missing. */
export function isCommonHomophone(a, b) {
  const ga = HOMOPHONE_ID.get(key(a));
  return ga !== undefined && ga === HOMOPHONE_ID.get(key(b));
}

const SPOKEN_TOKEN_RE = /\$\d{1,3}(?:,\d{3})+(?:\.\d+)?|\$\d+(?:\.\d+)?|\d{1,3}(?:,\d{3})+(?:\.\d+)?%?(?!\p{L})|\d+(?:\.\d+)?%(?!\p{L})|\d+(?:st|nd|rd|th)(?!\p{L})|\d+\.\d+|[\p{L}\p{N}]+(?:['’‘＇][\p{L}]+)*|&/giu;

/**
 * The words of a text, each as it is written and as it is compared.
 * @returns {{ text: string, key: string, at: number }[]} `at` is the word's place on the
 *   page; a number written in digits can be multiple spoken words with one place
 */
export function spokenWords(text) {
  const words = [];
  let at = 0;
  const source = String(text || '').normalize('NFKC');
  for (const [match] of source.matchAll(SPOKEN_TOKEN_RE)) {
    const keys = match === '&'
      ? ['and']
      : (/^\$?\d/.test(match) ? expandNumericToken(match) : [key(match)]);
    for (const word of keys) if (word) words.push({ text: match, key: word, at });
    at += 1;
  }
  return words;
}

/**
 * @param {string} target what was meant
 * @param {string} heard what the recogniser wrote
 * @param {{ same?: (a: string, b: string) => boolean }} [options] `same` says whether two
 *   different spellings are one spoken word (their / there), which only a pronouncing
 *   dictionary knows
 * @returns {{ words: { text: string, status: 'heard'|'different'|'missed', as?: string }[],
 *   extra: string[], heard: number, total: number }} one entry per word of the target, in
 *   order; `as` is the word heard in its place; `extra` are words heard that were not meant
 */
export function compareWords(target, heard, { same = () => false } = {}) {
  const want = spokenWords(target);
  const got = spokenWords(heard);
  const equal = (a, b) => a.key === b.key
    || canonicalSpelling(a.key) === canonicalSpelling(b.key)
    || same(a.key, b.key);
  // One word written as two, or two as one. Whether a name or a compound is spaced is the
  // recogniser's choice of spelling, not something the speaker said: "Downdetector" comes
  // back as "down detector", "workarounds" as "work arounds".
  const spelt = (first, second, whole) => {
    const joined = first.key + second.key;
    const targetKey = canonicalSpelling(whole.key);
    return joined === whole.key
      || canonicalSpelling(joined) === targetKey
      || (joined === 'allright' && targetKey === 'alright');
  };
  const twoHeard = (i, j) => j > 1 && spelt(got[j - 2], got[j - 1], want[i - 1]);
  const twoMeant = (i, j) => i > 1 && spelt(want[i - 2], want[i - 1], got[j - 1]);
  // The cheapest way to turn what was heard into what was meant: a word kept costs
  // nothing; a word changed, dropped or added costs one.
  const rows = want.length + 1;
  const cols = got.length + 1;
  const cost = Array.from({ length: rows }, () => new Uint16Array(cols));
  for (let i = 0; i < rows; i += 1) cost[i][0] = i;
  for (let j = 0; j < cols; j += 1) cost[0][j] = j;
  for (let i = 1; i < rows; i += 1) {
    for (let j = 1; j < cols; j += 1) {
      let least = Math.min(
        cost[i - 1][j - 1] + (equal(want[i - 1], got[j - 1]) ? 0 : 1),
        cost[i - 1][j] + 1,
        cost[i][j - 1] + 1,
      );
      if (twoHeard(i, j)) least = Math.min(least, cost[i - 1][j - 2]);
      if (twoMeant(i, j)) least = Math.min(least, cost[i - 2][j - 1]);
      cost[i][j] = least;
    }
  }
  const words = [];
  const extra = [];
  let i = want.length;
  let j = got.length;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && equal(want[i - 1], got[j - 1]) && cost[i][j] === cost[i - 1][j - 1]) {
      words.unshift({ text: want[i - 1].text, at: want[i - 1].at, status: 'heard' });
      i -= 1; j -= 1;
    } else if (i > 0 && j > 0 && twoHeard(i, j) && cost[i][j] === cost[i - 1][j - 2]) {
      words.unshift({ text: want[i - 1].text, at: want[i - 1].at, status: 'heard' });
      i -= 1; j -= 2;
    } else if (i > 0 && j > 0 && twoMeant(i, j) && cost[i][j] === cost[i - 2][j - 1]) {
      words.unshift(
        { text: want[i - 2].text, at: want[i - 2].at, status: 'heard' },
        { text: want[i - 1].text, at: want[i - 1].at, status: 'heard' },
      );
      i -= 2; j -= 1;
    } else if (i > 0 && j > 0 && cost[i][j] === cost[i - 1][j - 1] + 1) {
      words.unshift({ text: want[i - 1].text, at: want[i - 1].at, status: 'different', as: got[j - 1].text });
      i -= 1; j -= 1;
    } else if (i > 0 && cost[i][j] === cost[i - 1][j] + 1) {
      words.unshift({ text: want[i - 1].text, at: want[i - 1].at, status: 'missed' });
      i -= 1;
    } else {
      extra.unshift(got[j - 1].text);
      j -= 1;
    }
  }
  // Back to one entry per word on the page: "21" is heard only if both its words were.
  const merged = [];
  for (const { at, ...word } of words) {
    const last = merged[merged.length - 1];
    if (last && last.at === at) {
      if (word.status !== 'heard' && last.status === 'heard') Object.assign(last, word);
    } else merged.push({ ...word, at });
  }
  const result = merged.map(({ at, ...word }) => word);
  return { words: result, extra, heard: result.filter((word) => word.status === 'heard').length, total: result.length };
}

// Japanese has no spaces to split on, and a recogniser is free to choose other characters
// for the same sounds, so it is compared by how it is read: kana against kana.
const toHiragana = (text) => String(text || '').normalize('NFKC').replace(/[\u30a1-\u30f6]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
const kanaOnly = (text) => toHiragana(text).replace(/[^\u3041-\u3096\u30fc]/g, '');

/**
 * @param {{ text: string, reading?: string|null }[]} target the words meant, as the
 *   annotator cut them, each with its reading (kana words read as themselves)
 * @param {string} heard what the recogniser wrote, already turned into kana
 * @returns the same shape as compareWords; a word is `different` when only part of its
 *   reading was heard
 */
export function compareReadings(target, heard) {
  const runs = target
    .map((run) => ({ text: run.text, kana: kanaOnly(run.reading || run.text) }))
    .filter((run) => run.kana);
  const want = runs.flatMap((run, at) => [...run.kana].map((char) => ({ char, at })));
  const got = [...kanaOnly(heard)];
  const rows = want.length + 1;
  const cols = got.length + 1;
  const cost = Array.from({ length: rows }, () => new Uint16Array(cols));
  for (let i = 0; i < rows; i += 1) cost[i][0] = i;
  for (let j = 0; j < cols; j += 1) cost[0][j] = j;
  for (let i = 1; i < rows; i += 1) {
    for (let j = 1; j < cols; j += 1) {
      cost[i][j] = Math.min(
        cost[i - 1][j - 1] + (want[i - 1].char === got[j - 1] ? 0 : 1),
        cost[i - 1][j] + 1,
        cost[i][j - 1] + 1,
      );
    }
  }
  const matched = runs.map(() => 0);
  let extra = 0;
  let i = want.length;
  let j = got.length;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && want[i - 1].char === got[j - 1] && cost[i][j] === cost[i - 1][j - 1]) {
      matched[want[i - 1].at] += 1;
      i -= 1; j -= 1;
    } else if (i > 0 && j > 0 && cost[i][j] === cost[i - 1][j - 1] + 1) {
      i -= 1; j -= 1;
    } else if (i > 0 && cost[i][j] === cost[i - 1][j] + 1) {
      i -= 1;
    } else {
      extra += 1;
      j -= 1;
    }
  }
  const words = runs.map((run, at) => ({
    text: run.text,
    status: matched[at] === run.kana.length ? 'heard' : matched[at] ? 'different' : 'missed',
  }));
  return { words, extra: extra ? [''] : [], heard: words.filter((word) => word.status === 'heard').length, total: words.length };
}
