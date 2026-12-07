/* tools-format-decks.js — put decks.js into house format.
 *
 *     node tools-format-decks.js --check    say what is off, change nothing
 *     node tools-format-decks.js            rewrite decks.js
 *
 * 268 decks written over two terms drifted apart in small ways: the flags
 * landed in three different places, some arrays closed without a comma, one
 * deck was written with JSON-quoted keys. None of it changes what the app
 * does, which is exactly why it goes unnoticed and keeps spreading.
 *
 * What it normalises
 * ------------------
 *   - the spine fields come first, in one order:
 *       id, group, current, exam, retired, added, termNo, course, title, source
 *     Everything after them - note, only, figure and the other mode data,
 *     cards, questions - keeps the order it already had. A comment above a
 *     field travels with that field.
 *   - no blank line between a deck's own fields
 *   - the last array in a deck closes with a comma, like the others
 *   - one newline between decks, unless a comment sits between them
 *   - no tabs, no carriage returns, no trailing whitespace
 *
 * What it will not touch
 * ---------------------
 * The shape of a card or question entry. Roughly half the cards in the file
 * are written on one line and half are wrapped, and that split does not track
 * length - it tracks who typed them. There is no house style to enforce, so
 * enforcing one would churn 9000 lines to no end.
 *
 * What it reports but will not fix
 * --------------------------------
 * JSON-quoted keys, a double-quoted id, a missing required field. Rewriting
 * string quoting generically is where a formatter corrupts data, so these are
 * named and left for a human.
 *
 * Whatever it does, the parsed decks must come out byte-identical, or it
 * refuses to write.
 */

const fs = require('fs');
const path = require('path');
const { FILE, read, parse, index } = require('./tools-deck-edit.js');

const SPINE = ['id', 'group', 'current', 'exam', 'retired', 'added', 'termNo', 'course', 'title', 'source'];
const REQUIRED = ['id', 'added', 'termNo', 'course', 'title'];
const FIELD = /^  ([A-Za-z_][A-Za-z0-9_]*)\s*:/;

/* Lines that are nothing but comment or blank, so they can be moved around
   with the field they belong to. Scans from the top because a block comment
   spans lines. */
function commentMask(lines) {
  const mask = [];
  let depth = 0;
  for (const line of lines) {
    const opens = (line.match(/\/\*/g) || []).length;
    const closes = (line.match(/\*\//g) || []).length;
    const started = depth > 0;
    const codeBefore = depth === 0 && opens > 0 && line.slice(0, line.indexOf('/*')).trim() !== '';
    const codeAfter = closes > 0 && line.slice(line.lastIndexOf('*/') + 2).trim() !== '';
    depth += opens - closes;
    if (depth < 0) depth = 0;
    mask.push(!line.trim() || ((started || opens > 0) && !codeBefore && !codeAfter));
  }
  return mask;
}

/* Split one deck body into its opening brace, an optional leading comment, a
   list of field blocks, and the closing brace. */
function split(body, id) {
  const L = body.split('\n');
  if (L[0] !== '{') throw new Error(`deck ${id} does not open with a bare brace`);
  if (L[L.length - 1] !== '},') throw new Error(`deck ${id} does not close with a bare brace`);
  const mask = commentMask(L);
  const at = [];
  for (let i = 1; i < L.length - 1; i++) if (!mask[i] && FIELD.test(L[i])) at.push(i);
  if (!at.length) throw new Error(`deck ${id} has no fields`);

  const blocks = [];
  for (let k = 0; k < at.length; k++) {
    const from = at[k];
    const to = k + 1 < at.length ? at[k + 1] : L.length - 1;
    blocks.push({ name: L[from].match(FIELD)[1], lines: L.slice(from, to), lead: [] });
  }

  /* A comment above a field was sliced onto the end of the field before it.
     Move each such run forward to the field it introduces. */
  for (let k = 0; k < blocks.length - 1; k++) {
    const lines = blocks[k].lines;
    let cut = lines.length;
    while (cut > 1) {
      const abs = at[k] + cut - 1;
      if (!mask[abs]) break;
      cut--;
    }
    if (cut === lines.length) continue;
    const run = lines.splice(cut);
    const text = run.join('\n');
    if ((text.match(/\/\*/g) || []).length !== (text.match(/\*\//g) || []).length) {
      throw new Error(`deck ${id}: comment above ${blocks[k + 1].name} is not self-contained`);
    }
    blocks[k + 1].lead = run.filter(l => l.trim() !== '');
  }

  return { head: L.slice(1, at[0]), blocks, close: L[L.length - 1] };
}

function rank(blocks) {
  return blocks.map((b, i) => {
    const s = SPINE.indexOf(b.name);
    return { b, key: s >= 0 ? s : 100 + i, i };
  }).sort((x, y) => x.key - y.key || x.i - y.i).map(x => x.b);
}

/* Strings in this file are single-quoted, except where the text holds a
   straight apostrophe and double quotes save an escape. Convert only the
   plainest case: the whole value on its own line, no apostrophe, no backslash,
   nothing to get wrong. */
const requote = line =>
  line.replace(/^(  [A-Za-z_][A-Za-z0-9_]*: )"([^"'\\]*)"(,?)$/, "$1'$2'$3");

function formatDeck(body, id) {
  const { head, blocks, close } = split(body, id);
  /* Keep the deck's own leading comment, drop the padding around it. */
  const out = ['{', ...head.filter(l => l.trim() !== '')];
  for (const b of rank(blocks)) {
    out.push(...b.lead);
    out.push(...b.lines.map(requote));
  }
  /* Trim blank lines that ended up against the closing brace, then give the
     last array the comma every other array has. */
  while (out.length > 1 && out[out.length - 1].trim() === '') out.pop();
  const last = out.length - 1;
  if (/^  \]$/.test(out[last])) out[last] = '  ],';
  else if (/^  \}$/.test(out[last])) out[last] = '  },';

  /* Same for the last entry inside cards and questions. Two thirds of them
     already carry it, and the ones that do not are where an appended card
     has to remember to add a comma to the line above it. */
  for (let i = 1; i < out.length; i++) {
    if (!/^  \],$/.test(out[i])) continue;
    let j = i - 1;
    while (j > 0 && !out[j].trim()) j--;
    if (/\}$/.test(out[j])) out[j] += ',';
  }

  out.push(close);
  return out.join('\n');
}

/* Problems a formatter should not try to solve on its own. */
function complaints(src) {
  const out = [];
  for (const d of index(src)) {
    const json = d.body.match(/"(?:term|def|note|q|choices|answer|why|fact)"\s*:/);
    if (json) out.push(`${d.id}: JSON-quoted keys (${json[0]})`);
    const names = [...d.body.matchAll(new RegExp(FIELD.source, 'gm'))].map(m => m[1]);
    for (const f of REQUIRED) if (!names.includes(f)) out.push(`${d.id}: no ${f} field`);
    if (!names.includes('cards') && !names.includes('steps') && !names.includes('flow')) {
      out.push(`${d.id}: no cards, steps or flow`);
    }
  }

  /* Every apostrophe in the deck text is the typographic one. A straight one
     is not wrong to read, but it needs either a backslash or double quotes to
     sit in a single-quoted file, and that is how two spellings of the same
     possessive ended up side by side - 'Baker\'s cyst' two lines from
     'Baker's dozen'. Not auto-fixed: this tool asserts it never alters a
     deck's content, and curling a quote alters it. */
  const straight = [];
  const walk = (v, id) => {
    if (typeof v === 'string') {
      if (v.includes("'")) straight.push(`${id}: straight apostrophe in "${v.slice(0, 60)}"`);
      return;
    }
    if (Array.isArray(v)) return v.forEach(x => walk(x, id));
    if (v && typeof v === 'object') return Object.values(v).forEach(x => walk(x, id));
  };
  for (const d of parse(src)) walk(d, d.id);
  return out.concat(straight);
}

function format(src) {
  const decks = index(src);
  let out = src.slice(0, decks[0].start);
  for (let i = 0; i < decks.length; i++) {
    out += formatDeck(decks[i].body, decks[i].id);
    const gap = i + 1 < decks.length
      ? src.slice(decks[i].end, decks[i + 1].start)
      : src.slice(decks[i].end);
    /* A comment between two decks is doing a job - leave it and its spacing
       alone. Everything else becomes a single newline. */
    out += i + 1 < decks.length && !/\/\*/.test(gap) ? '\n' : gap;
  }
  return out
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '  ')
    .replace(/[ \t]+$/gm, '');
}

/* Reordering a deck's fields does change the order its keys come out in, and
   that is the one difference this tool is allowed to make. The app never
   iterates a deck's keys, and deckSig - which decides whether a saved round
   still fits its deck - hashes card terms only, so nobody's progress moves.
   Compare with the keys sorted, and leave every array in its own order, since
   card order is the one order that is real. */
const canon = v => Array.isArray(v) ? v.map(canon)
  : v && typeof v === 'object'
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canon(v[k])]))
    : v;

function run({ check }) {
  const before = read();
  const notes = complaints(before);
  const after = format(before);
  const clean = after === before;

  if (!clean) {
    const a = JSON.stringify(canon(parse(before)));
    const b = JSON.stringify(canon(parse(after)));
    if (a !== b) throw new Error('formatting would change the deck data, so nothing was written');
  }

  if (check) {
    const lines = [];
    if (!clean) {
      /* Name the decks rather than count lines - one line added near the top
         shifts every line after it, so a line count says nothing. */
      const off = index(before).filter(d => formatDeck(d.body, d.id) !== d.body).map(d => d.id);
      const what = off.length
        ? `${off.length} deck${off.length === 1 ? '' : 's'}: ${off.slice(0, 6).join(', ')}${off.length > 6 ? ', ...' : ''}`
        : 'the spacing between decks';
      lines.push(`decks.js is not formatted - ${what}. Run: node tools-format-decks.js`);
    }
    for (const n of notes) lines.push(`needs a human: ${n}`);
    if (!lines.length) { console.log('ok  decks.js is formatted'); return 0; }
    for (const l of lines) console.error(l);
    return 1;
  }

  if (clean) console.log('ok  decks.js was already formatted');
  else {
    fs.writeFileSync(FILE, after);
    console.log(`decks.js reformatted, deck data unchanged`);
  }
  for (const n of notes) console.log(`needs a human: ${n}`);
  return 0;
}

module.exports = { format, complaints, canon, SPINE };

if (require.main === module) {
  process.exit(run({ check: process.argv.includes('--check') }));
}
