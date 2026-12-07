/* tools-deck-edit.js — deck-scoped edits to decks.js.
 *
 *     const { edit } = require('./tools-deck-edit.js');
 *
 *     edit({
 *       id: 'm101-court-lower',
 *       change: d => {
 *         d.cards("    { fact: true, term: 'X', def: 'y' },\n");
 *         d.questions("    { q: '...', choices: [...], answer: 0 },\n");
 *       },
 *       cards: 65, questions: 24,     // what the deck must hold afterwards
 *     });
 *
 * Why this exists
 * ---------------
 * Hand-written insert scripts used to anchor on a text string and splice the
 * whole file: `src.replace(anchor, anchor + newCards)`. An anchor can be
 * unique in decks.js and still belong to the wrong deck, and when that
 * happened the script reported success while seven questions landed in
 * another course's deck. Nothing in the splice knew which deck it was in.
 *
 * Here every anchor is matched against ONE deck's own text, so an anchor from
 * elsewhere in the file cannot be found at all, and a duplicate inside the
 * deck is an error rather than a coin flip. After the splice the file is
 * re-parsed and every deck is compared with its old self, so an edit that
 * reached past the named deck fails instead of shipping.
 *
 * Also runnable:
 *     node tools-deck-edit.js check              structural check of decks.js
 *     node tools-deck-edit.js counts <id>...     cards/questions per deck
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const FILE = path.join(__dirname, 'decks.js');

const read = (file = FILE) => fs.readFileSync(file, 'utf8');

/* decks.js only assigns window.CURRENT_TERM and window.DECKS, so it runs
   without any DOM at all. */
function parse(src) {
  const sandbox = {};
  sandbox.window = sandbox;
  vm.runInNewContext(src, sandbox, { timeout: 15000 });
  if (!Array.isArray(sandbox.DECKS)) throw new Error('decks.js defined no window.DECKS');
  return sandbox.DECKS;
}

/* Byte range of every top-level deck object. Deck objects are the only ones
   written at zero indentation, which is what makes them findable without a
   real parser. */
function index(src) {
  const out = [];
  const open = /^\{$/gm;
  let m;
  while ((m = open.exec(src))) {
    const start = m.index;
    const close = src.indexOf('\n},', start);
    if (close < 0) throw new Error(`deck object at offset ${start} is never closed`);
    const end = close + 3;
    const body = src.slice(start, end);
    const id = (body.match(/^  id: ['"]([^'"]+)['"],/m) || [])[1];
    if (!id) throw new Error(`deck object at offset ${start} has no id`);
    out.push({ id, start, end, body });
  }
  const seen = new Set();
  for (const d of out) {
    if (seen.has(d.id)) throw new Error(`two decks share the id ${d.id}`);
    seen.add(d.id);
  }
  return out;
}

function locate(src, id) {
  const hit = index(src).filter(d => d.id === id);
  if (!hit.length) throw new Error(`no deck has the id ${id}`);
  if (hit.length > 1) throw new Error(`${hit.length} decks have the id ${id}`);
  return hit[0];
}

const snip = s => {
  const one = String(s).replace(/\s+/g, ' ').trim();
  return one.length > 90 ? one.slice(0, 87) + '...' : one;
};

const tally = (hay, needle) => {
  let n = 0, i = 0;
  for (;;) {
    const at = hay.indexOf(needle, i);
    if (at < 0) return n;
    n++; i = at + 1;
  }
};

/* One deck's source text, with every edit scoped to it. */
class Deck {
  constructor(id, text) {
    this.id = id;
    this.text = text;
    this.steps = [];
  }

  /* Offset of an anchor inside THIS deck. Absent or repeated is an error:
     the whole point is that a near-miss cannot pass for a hit. */
  at(anchor) {
    if (typeof anchor !== 'string' || !anchor.length) throw new Error('anchor must be a non-empty string');
    const n = tally(this.text, anchor);
    if (n === 0) throw new Error(`anchor is not in deck ${this.id}: ${snip(anchor)}`);
    if (n > 1) throw new Error(`anchor appears ${n} times in deck ${this.id}, so it names nothing: ${snip(anchor)}`);
    return this.text.indexOf(anchor);
  }

  has(anchor) { return tally(this.text, anchor) > 0; }

  after(anchor, text) {
    const i = this.at(anchor) + anchor.length;
    this.text = this.text.slice(0, i) + text + this.text.slice(i);
    this.steps.push(`after  ${snip(anchor)}`);
    return this;
  }

  before(anchor, text) {
    const i = this.at(anchor);
    this.text = this.text.slice(0, i) + text + this.text.slice(i);
    this.steps.push(`before ${snip(anchor)}`);
    return this;
  }

  swap(oldText, newText) {
    const i = this.at(oldText);
    this.text = this.text.slice(0, i) + newText + this.text.slice(i + oldText.length);
    this.steps.push(`swap   ${snip(oldText)}`);
    return this;
  }

  /* Drop a whole entry. Pass the entry's text including its trailing newline. */
  drop(anchor) {
    const i = this.at(anchor);
    this.text = this.text.slice(0, i) + this.text.slice(i + anchor.length);
    this.steps.push(`drop   ${snip(anchor)}`);
    return this;
  }

  /* End of the named array inside this deck, i.e. the offset of the line that
     closes it. Both `cards` and `questions` close on a two-space `],`. */
  endOf(field) {
    const head = `\n  ${field}: [`;
    const h = this.text.indexOf(head);
    if (h < 0) throw new Error(`deck ${this.id} has no ${field} array`);
    /* The array closes on its own two-space line, with or without the comma
       (one deck is written without it). Card and choice lines are indented
       deeper, so they cannot match. */
    const tail = this.text.slice(h);
    const m = tail.match(/^  \],?$/m);
    if (!m) throw new Error(`deck ${this.id}'s ${field} array is never closed`);
    return h + m.index;
  }

  append(field, text) {
    if (!text.endsWith('\n')) text += '\n';
    const i = this.endOf(field);
    this.text = this.text.slice(0, i) + text + this.text.slice(i);
    this.steps.push(`append ${field}`);
    return this;
  }

  cards(text) { return this.append('cards', text); }
  questions(text) { return this.append('questions', text); }
}

const counts = d => ({
  cards: (d.cards || []).length,
  questions: (d.questions || []).length,
});

/* The splice is structurally confined to one deck, but prove it rather than
   trust it: re-parse and compare every deck with its old self. */
function guard(before, after, id, expect) {
  const old = parse(before);
  const now = parse(after);
  if (old.length !== now.length) {
    throw new Error(`deck count changed, ${old.length} to ${now.length}`);
  }
  const byId = list => new Map(list.map(d => [d.id, d]));
  const a = byId(old), b = byId(now);
  for (const key of a.keys()) {
    if (!b.has(key)) throw new Error(`deck ${key} disappeared`);
    if (key === id) continue;
    if (JSON.stringify(a.get(key)) !== JSON.stringify(b.get(key))) {
      throw new Error(`deck ${key} changed, and only ${id} was meant to`);
    }
  }
  const got = counts(b.get(id));
  for (const field of ['cards', 'questions']) {
    if (expect[field] == null) continue;
    if (got[field] !== expect[field]) {
      throw new Error(`deck ${id} ended with ${got[field]} ${field}, expected ${expect[field]}`);
    }
  }
  /* An edit that changes the text but not the data is usually a comment or a
     reflow, which is fine, and sometimes a sign the edit landed somewhere that
     does not matter. Report it rather than refuse it. */
  const inert = JSON.stringify(a.get(id)) === JSON.stringify(b.get(id));
  return { was: counts(a.get(id)), now: got, inert };
}

/* The one entry point. `change` receives the Deck above. `cards` and
   `questions` are the totals the deck must hold when the edit is done; they
   are optional but always worth passing, because a count that does not move
   is how a mis-aimed edit announces itself. */
function edit({ id, change, cards, questions, dry = false, file = FILE }) {
  if (typeof change !== 'function') throw new Error('edit needs a change function');
  const before = read(file);
  const spot = locate(before, id);
  const deck = new Deck(id, spot.body);
  change(deck);
  if (deck.text === spot.body) throw new Error(`the change function left deck ${id} alone`);
  const after = before.slice(0, spot.start) + deck.text + before.slice(spot.end);
  const moved = guard(before, after, id, { cards, questions });
  if (!dry) fs.writeFileSync(file, after);
  return {
    id, dry, steps: deck.steps,
    cards: `${moved.was.cards} -> ${moved.now.cards}`,
    questions: `${moved.was.questions} -> ${moved.now.questions}`,
    ...(moved.inert ? { note: 'the text changed but the deck data did not' } : {}),
  };
}

module.exports = { FILE, read, parse, index, locate, counts, edit, Deck };

/* ------------------------------------------------------------------- CLI */
if (require.main === module) {
  const [cmd, ...rest] = process.argv.slice(2);
  const src = read();
  if (cmd === 'check') {
    const list = index(src);
    const parsed = parse(src);
    if (list.length !== parsed.length) {
      console.error(`FAIL  ${list.length} deck objects found by text, ${parsed.length} by parsing`);
      process.exit(1);
    }
    for (let i = 0; i < list.length; i++) {
      if (list[i].id !== parsed[i].id) {
        console.error(`FAIL  deck ${i} is ${list[i].id} by text and ${parsed[i].id} by parsing`);
        process.exit(1);
      }
    }
    console.log(`ok  ${list.length} decks, ids unique, text order matches parse order`);
  } else if (cmd === 'counts') {
    const parsed = parse(src);
    const want = rest.length ? rest : parsed.map(d => d.id);
    for (const id of want) {
      const d = parsed.find(x => x.id === id);
      if (!d) { console.error(`${id}  NOT FOUND`); continue; }
      const c = counts(d);
      console.log(`${id}  ${c.cards}c  ${c.questions}q`);
    }
  } else {
    console.log('usage: node tools-deck-edit.js check | counts [id...]');
  }
}
