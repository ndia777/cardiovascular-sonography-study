/* tools-merge-decks.js — fold one deck into another.
 *
 *     const { merge } = require('./tools-merge-decks.js');
 *
 *     merge({
 *       into:  'm160-ch16-structure',
 *       from:  'm160-ch16-hormones',
 *       title: 'Ch. 16.1 — Structure, Function & Hormones',
 *     });
 *
 * Why this exists
 * ---------------
 * tools-deck-edit.js deliberately refuses an edit that reaches past one deck,
 * and it proves the deck count never moves. A merge breaks both rules on
 * purpose: it appends one deck's entries to another and then deletes it. Doing
 * that by hand means two spliced ranges whose offsets shift under each other,
 * which is exactly the class of mistake deck-scoped editing exists to stop.
 *
 * So the splice happens on the two deck bodies rather than on the file, and
 * afterwards the result is re-parsed and checked against what a merge must mean:
 *
 *   - every deck other than the two named is byte-identical
 *   - the absorbed deck is gone, and the count has dropped by exactly one
 *   - the surviving deck's cards deep-equal old `into` + old `from`, in that
 *     order, and likewise its questions
 *
 * A merge that fails any of those is not written.
 *
 * Note it does NOT check that the two decks are free of duplicate terms. The
 * test suite owns that rule, and it fires on a merge that collides — most often
 * when an abbreviation card meets a card carrying the same abbreviation as an
 * alias. Run the suite after merging.
 *
 * Also runnable:
 *     node tools-merge-decks.js plan <id>...    card and question counts
 */

const fs = require('fs');
const { FILE, read, parse, index } = require('./tools-deck-edit.js');

/* The text of one field's array entries, with its leading and trailing
   newlines, taken from a single deck's body. Empty string when the deck has no
   such field at all, which is how a deck with no questions reads. */
function entries(body, field, id) {
  const head = `\n  ${field}: [`;
  const h = body.indexOf(head);
  if (h < 0) return '';
  const tail = body.slice(h + head.length);
  const close = tail.match(/^  \],?$/m);
  if (!close) throw new Error(`deck ${id}'s ${field} array is never closed`);
  return tail.slice(0, close.index);
}

/* Offset, within a deck body, of the line that closes the named array. */
function closeAt(body, field, id) {
  const head = `\n  ${field}: [`;
  const h = body.indexOf(head);
  if (h < 0) throw new Error(`deck ${id} has no ${field} array`);
  const tail = body.slice(h);
  const close = tail.match(/^  \],?$/m);
  if (!close) throw new Error(`deck ${id}'s ${field} array is never closed`);
  return h + close.index;
}

function append(body, field, text, id) {
  if (!text) return body;
  const at = closeAt(body, field, id);
  return body.slice(0, at) + text.replace(/^\n/, '') + body.slice(at);
}

const sameJSON = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function merge({ into, from, title, dry = false, file = FILE }) {
  if (!into || !from) throw new Error('merge needs into and from');
  if (into === from) throw new Error('a deck cannot be merged into itself');

  const before = read(file);
  const all = index(before);
  const keep = all.find(d => d.id === into);
  const drop = all.find(d => d.id === from);
  if (!keep) throw new Error(`no deck has the id ${into}`);
  if (!drop) throw new Error(`no deck has the id ${from}`);

  let body = keep.body;
  body = append(body, 'cards', entries(drop.body, 'cards', from), into);
  const q = entries(drop.body, 'questions', from);
  if (q) {
    if (body.includes('\n  questions: [')) body = append(body, 'questions', q, into);
    else throw new Error(`deck ${into} has no questions array to append ${from}'s to`);
  }
  if (title) {
    const line = body.match(/^  title: '[^']*',$/m);
    if (!line) throw new Error(`deck ${into} has no single-quoted title line to rewrite`);
    body = body.replace(line[0], `  title: '${title.replace(/'/g, "\\'")}',`);
  }

  /* Replace the later range first so the earlier offsets still hold. The
     absorbed deck takes its trailing newline with it. */
  const tail = before.slice(drop.end).startsWith('\n') ? 1 : 0;
  const edits = [
    { start: keep.start, end: keep.end, text: body },
    { start: drop.start, end: drop.end + tail, text: '' },
  ].sort((a, b) => b.start - a.start);
  let after = before;
  for (const e of edits) after = after.slice(0, e.start) + e.text + after.slice(e.end);

  /* Prove it. */
  const was = parse(before), now = parse(after);
  const A = new Map(was.map(d => [d.id, d])), B = new Map(now.map(d => [d.id, d]));
  if (now.length !== was.length - 1)
    throw new Error(`deck count went ${was.length} to ${now.length}, expected one fewer`);
  if (B.has(from)) throw new Error(`deck ${from} is still there`);
  for (const id of A.keys()) {
    if (id === from || id === into) continue;
    if (!B.has(id)) throw new Error(`deck ${id} disappeared`);
    if (!sameJSON(A.get(id), B.get(id)))
      throw new Error(`deck ${id} changed, and only ${into} and ${from} were meant to`);
  }
  const merged = B.get(into), oldKeep = A.get(into), oldDrop = A.get(from);
  if (!sameJSON(merged.cards, [...oldKeep.cards, ...oldDrop.cards]))
    throw new Error(`${into}'s cards are not ${into}'s followed by ${from}'s`);
  const expectQ = [...(oldKeep.questions || []), ...(oldDrop.questions || [])];
  if (!sameJSON(merged.questions || [], expectQ))
    throw new Error(`${into}'s questions are not ${into}'s followed by ${from}'s`);
  for (const field of ['group', 'added', 'termNo', 'course', 'current', 'exam', 'retired'])
    if (!sameJSON(oldKeep[field], merged[field]))
      throw new Error(`${into}'s ${field} changed, which a merge must not touch`);

  if (!dry) fs.writeFileSync(file, after);
  return {
    into, from, dry,
    cards: `${oldKeep.cards.length} + ${oldDrop.cards.length} -> ${merged.cards.length}`,
    questions: `${(oldKeep.questions || []).length} + ${(oldDrop.questions || []).length} -> ${(merged.questions || []).length}`,
    title: merged.title,
    decks: `${was.length} -> ${now.length}`,
  };
}

module.exports = { merge };

if (require.main === module) {
  const [cmd, ...ids] = process.argv.slice(2);
  if (cmd === 'plan') {
    const decks = new Map(parse(read()).map(d => [d.id, d]));
    let c = 0, q = 0;
    for (const id of ids) {
      const d = decks.get(id);
      if (!d) { console.log(`${id.padEnd(26)} MISSING`); continue; }
      c += d.cards.length; q += (d.questions || []).length;
      console.log(`${id.padEnd(26)} ${String(d.cards.length).padStart(3)} cards ${String((d.questions || []).length).padStart(3)} questions  ${d.title}`);
    }
    console.log(`${'merged'.padEnd(26)} ${String(c).padStart(3)} cards ${String(q).padStart(3)} questions`);
  } else {
    console.log('usage: node tools-merge-decks.js plan <id>...');
  }
}
