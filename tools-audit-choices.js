/*  Audit the SHAPE of multiple-choice options.
    ---------------------------------------------------------------------------
    Run it after writing questions, before committing:

        node tools-audit-choices.js                 # every deck
        node tools-audit-choices.js mp52-lab        # one deck, or a comma list
        node tools-audit-choices.js --all           # every flag, not one per kind
        node tools-audit-choices.js --rounds 8      # draw the generated sets more times

    A good distractor is a SIBLING of the answer: the same kind of thing, drawn
    from the same closed set, so it is only wrong if you know the material. A
    distractor that can be eliminated without knowing anything has given the
    question away. Four failures are mechanical enough to catch here:

      catchall  "All three", "None of them", "It does not matter". Never a
                sibling — a different kind of claim altogether, and one fact is
                enough to strike it out.
      figure    The answer is the only option that is a measurement, or the
                only one that is not. The odd one out is the answer, and it is
                visible without being read.
      says      The answer is the only option that is a standalone statement,
                or the only one that is not. "Because the potential for
                permanent injury is great" can only be read under the question
                it was written for, so beside three definitions it is strikeable
                on sight. Generated questions only — see the check itself.
      outlier   The answer is far longer than every distractor. The most
                qualified option reads as the careful one and gets picked.
      dupe      Two options say the same thing, so the question has three
                answers, not four.

    TWO SOURCES, and for a long time only one of them was audited.
    ---------------------------------------------------------------------------
    Most of the multiple choice a reader actually sees is not written by hand.
    It is built at run time by autoQuestions() in index.html, which pairs each
    card with three wrong answers out of the same deck. This tool used to read
    only the hand-written `questions` arrays, so every generated question went
    unchecked — which is how "How long peritoneal dialysis solution stays in the
    abdominal cavity?" came to be asked with "four to eight hours" against three
    paragraph-long definitions of other things. Nicholas found that in the
    Chapter 20 deck on 2026-11-30, and the honest summary is that nothing was
    ever looking.

    So the generated questions are audited too, and against the REAL generator:
    the engine is lifted out of index.html and run, rather than reimplemented
    here, because a second copy of the rules is a second thing to drift.

    A generated set is a random draw from a shortlist, so one pass can miss a
    bad combination. The audit draws each deck several times (--rounds).

    Known backlog: decks written before this existed carry flags. The rule is
    that the count goes DOWN, never up, and that finished chapters are left
    alone — see the archive-drawer and finished-chapters rules. Fix a deck when
    it comes back into use, not because the auditor is noisy.
*/
const fs = require('fs');
const path = require('path');
const ROOT = __dirname;
global.window = {};
require(path.join(ROOT, 'decks.js'));
const DECKS = window.DECKS;

const argv = process.argv.slice(2);
const flag = n => argv.includes(n);
const ALL = flag('--all');
const ROUNDS = Math.max(1, Number((argv[argv.indexOf('--rounds') + 1]) || 0) || 3);
const only = argv.filter(a => !a.startsWith('--') && !/^\d+$/.test(a))
                 .join(',').split(',').map(s => s.trim()).filter(Boolean);

/* ── the app's own multiple-choice engine ────────────────────────────────────
   Sliced out of index.html between its section banners and evaluated, so this
   audits the code that ships. If a banner is ever renamed the slice fails loudly
   rather than silently auditing nothing. */
const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
function slice(from, to){
  const a = html.indexOf(from);
  const b = html.indexOf(to, a + 1);
  if (a < 0 || b < 0) throw new Error('index.html: cannot find the ' +
    (a < 0 ? 'start' : 'end') + ' of the multiple-choice block (' +
    (a < 0 ? from : to) + '). The banner was probably renamed.');
  return html.slice(a, b);
}
/* The few helpers the block leans on, which live elsewhere in index.html. */
const PRELUDE = `
const esc = s => String(s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const shuffle = a => { a = a.slice(); for (let i = a.length - 1; i > 0; i--){
  const j = Math.random() * (i + 1) | 0; [a[i], a[j]] = [a[j], a[i]]; } return a; };
const ASK_CATEGORY = /\\s(waves?|complex|intervals?|segments?|nodes?|valves?|axis)$/i;
const PART_SHAPES = [[/^-[a-z]+$/i,'suffix'],[/^[a-z]+-$/i,'prefix'],[/^[a-z]+(?:\\/[a-z]+)+$/,'combining form']];
const partKind = token => { const t = token.trim();
  if (!t || /\\s/.test(t)) return null;
  const hit = PART_SHAPES.find(([re]) => re.test(t)); return hit ? hit[1] : null; };
`;
const ENGINE = new Function('DECKS', PRELUDE +
  slice('/* ═══════════════ MULTIPLE CHOICE ═══════════════ */',
        '/* ═══════════════ LABELLED FIGURES ═══════════════ */') +
  '\nreturn { autoQuestions, hasFigure, answerKind };')(DECKS);

/* ── the checks ──────────────────────────────────────────────────────────── */
/* A catch-all is a claim ABOUT the option set rather than a member of it. */
const CATCHALL = /^(all|none|any|both|neither|nothing|either)\b|^it does not matter$/i;
const words = s => String(s).replace(/<[^>]+>/g, ' ').trim().split(/\s+/).length;
const plain = s => String(s).replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();

/* Does this option carry a FIGURE — something a reader sees as a quantity
   before reading the words? The app's own test, deliberately: this is a lint,
   and a lint that disagrees with the engine about what a figure is reports
   noise. An INDEPENDENT opinion on the same question belongs in the test
   suite, which is where it now lives, because the engine and the old test
   shared one digit-only definition and so could never disagree. */
const figure = s => ENGINE.hasFigure(s);

function audit(q, add, source){
  const ch = (q.choices || []).map(String);
  if (ch.length < 2) return;
  const ans = ch[q.answer];
  if (ans === undefined) { add('answer', `answer index ${q.answer} is out of range`); return; }
  const others = ch.filter((_, i) => i !== q.answer);

  /* Only a hand-written option can be a catch-all. The generator offers
     nothing but real definitions out of the deck, and a definition is a member
     of the set by construction, never a claim about it — so "any fibrosis of
     the lung tissues caused by dust" is a definition that happens to begin
     with "any", not an option a reader can strike out unread. Running this
     check over generated choices produced 444 flags and every one was that. */
  if (source === 'written')
    ch.forEach(c => { if (CATCHALL.test(plain(c))) add('catchall', `"${plain(c)}"`); });

  const seen = new Map();
  ch.forEach(c => {
    const k = plain(c).toLowerCase().replace(/[.,;]+$/, '');
    if (seen.has(k)) add('dupe', `"${plain(c)}" appears twice`);
    seen.set(k, 1);
  });

  /* Only where the options are DEFINITIONS. In the reverse direction they are
     terms, and a figure inside a term is part of a name — "Chapter 7" against
     "UAGA" is not a giveaway, it is two names. What keeps that direction honest
     is termKind, which gives a term that is purely a measurement ("10 mm") its
     own kind; the suite checks that every choice is the same kind. Flagging
     names here produced 64 flags and all of them were "Chapter 7". */
  const terms = q.card && !ch.includes(q.card.def);
  if (!terms) {
    /* The giveaway is the answer being the ONLY option of its shape, not any
       mismatch anywhere on the list. "One to three weeks after a strep
       infection" beside "one to three days", "several years" and "during an
       active infection" is a fair question — three of the four are time spans,
       so the shape settles nothing. "Four to eight hours" beside three
       paragraphs about kidney function settles everything.

       Flagging every mismatch instead called out eight hand-written sets that
       were all fine, and the noise is how a real one goes unnoticed. */
    const valued = figure(ans);
    if (others.length && others.every(c => figure(c) !== valued))
      add('figure', `the answer is the only option that ${valued ? 'is' : 'is not'} ` +
                    `a quantity: ` + others.map(o => `"${plain(o)}"`).join(', '));

    /* The same "only one of its kind" test, applied to what kind of STATEMENT
       each option is. An option that opens with the join to its own question —
       "because ...", "it progresses ...", "no, ..." — reads as nonsense under
       a stem it was not written for.

       GENERATED ONLY, and for the opposite reason to the catch-all check. Every
       generated option is a definition offered under "What does X mean?", where
       a clause really is foreign. A hand-written stem is often a sentence to
       finish — "Hyperventilating before swimming is dangerous because:" — and
       then a clause is the natural shape for ALL FOUR options, so the kind of
       statement settles nothing. Run over the written pass it produced 19 flags
       and every one was that: "Low carbon dioxide delays the urge to breathe"
       beside three options opening "It ...", all four of them fair.

       So this is an engine lint. It should read zero, and a flag means the
       pool filter in autoQuestions has drifted. */
    if (source === 'generated') {
      const kinds = ch.map(c => ENGINE.answerKind(plain(c)));
      const mine = ENGINE.answerKind(plain(ans));
      if (others.length && kinds.filter(k => k === mine).length === 1)
        add('says', `the answer is the only option that is ${
                      mine === 'phrase' ? 'a standalone phrase' :
                      mine === 'polar' ? 'a yes/no verdict' : 'a clause'}: ` +
                    others.map(o => `"${plain(o)}"`).join(', '));
    }
  }

  /* Length is a tell in both directions. An answer that dwarfs its distractors
     is the classic one, and it was all this checked for years. A DISTRACTOR
     that dwarfs everything else is the same failure wearing the other hat: it
     reads as foreign and gets struck out unread, which narrows a four-way
     question to a three-way one without the reader knowing anything. That is
     how "What does glycolysis mean?" came to offer a 21-word comparison of two
     combining forms beside three six-word definitions.

     The generator now enforces this line itself, so a generated flag here means
     the length band in autoQuestions has drifted. A written flag is a question
     to even out by hand. */
  /* Both comparisons are against the ANSWER, which is the line the generator's
     own length band draws, so a generated flag here means that band has
     drifted rather than that the lint and the engine simply disagree.
     Comparing the longest option with the SHORTEST instead was tried and is
     wrong: two distractors may sit at opposite ends of a band the answer is
     comfortably inside, and flagging that called out 5,475 perfectly level
     sets. */
  const otherLens = others.map(words);
  const longest = otherLens.length ? Math.max(...otherLens) : 0;
  const mine = words(ans);
  if (mine >= 2 * longest && mine - longest >= 3)
    add('outlier', `answer is ${mine} words, longest distractor ${longest}`);
  /* GENERATED ONLY, for the same reason the catch-all check is written only.
     The engine now guarantees this, so a flag here means the length band in
     autoQuestions has drifted and it should read zero.
     Over the written pass it produced 149 flags and they were noise of one
     kind: a short correct answer beside longer ones, which is most of the
     yes/no and pick-the-code questions in the app. "Must a provider accept
     Medicaid patients?" answers "No" against "Only if they accept Medicare",
     and the honest repair would be padding a one-word answer to even the list
     up, which is the opposite of what these questions should do. Where the
     ANSWER is the long one the tell is real whoever wrote it, so that half
     above still runs over both. */
  else if (source === 'generated' && longest >= 2 * mine && longest - mine >= 3)
    add('outlier', `a distractor is ${longest} words against a ${mine}-word answer: ` +
                   `"${plain(others[otherLens.indexOf(longest)])}"`);
}

/* ── run both sources ────────────────────────────────────────────────────── */
const want = d => !only.length || only.includes(d.id);
const decks = DECKS.filter(want);

function sweep(pick, source){
  const rows = [];
  const once = new Set();                 /* one row per deck+question+kind+detail */
  for (const d of decks) {
    for (const q of pick(d)) {
      const add = (kind, detail) => {
        const key = [d.id, plain(q.q), kind, detail].join('\u0000');
        if (once.has(key)) return;
        once.add(key);
        rows.push({ id: d.id, cur: !!d.current, kind, detail, q: plain(q.q),
                    ch: q.choices.map(plain), ans: plain(q.choices[q.answer]) });
      };
      audit(q, add, source);
    }
  }
  return rows;
}

/* Not every deck is built from cards — some carry only written questions, or
   word parts, and the app never asks autoQuestions about those. */
const auto = d => ((d.cards || []).length ? ENGINE.autoQuestions(d) : []);

const written = sweep(d => d.questions || [], 'written');
const generated = [];
for (let r = 0; r < ROUNDS; r++) generated.push(...sweep(auto, 'generated'));
/* later rounds repeat most rows; collapse them */
const seenGen = new Set();
const genRows = generated.filter(r => {
  const k = [r.id, r.q, r.kind, r.detail].join('\u0000');
  return seenGen.has(k) ? false : (seenGen.add(k), true);
});

function report(label, rows){
  console.log('\n' + '─'.repeat(72));
  console.log(label.toUpperCase());
  console.log('─'.repeat(72));
  if (!rows.length) { console.log('clean'); return; }
  /* current decks first: those are the ones being studied from now */
  const order = rows.slice().sort((a, b) => (b.cur - a.cur) || a.id.localeCompare(b.id));
  const shownKinds = new Set();
  let last = '';
  for (const r of order) {
    const k = r.id + '\u0000' + r.kind;
    if (!ALL && shownKinds.has(k)) continue;        /* one example per deck per kind */
    shownKinds.add(k);
    const key = r.id + '#' + r.q;
    if (key !== last) {
      console.log(`\n${r.cur ? '*' : ' '}[${r.id}] ${r.q}`);
      console.log('   ' + r.ch.map(c => (c === r.ans ? '*' : ' ') + c).join(' | '));
      last = key;
    }
    console.log(`   ${r.kind.toUpperCase()}: ${r.detail}`);
  }
  const byKind = {};
  rows.forEach(r => (byKind[r.kind] = (byKind[r.kind] || 0) + 1));
  const decksHit = new Set(rows.map(r => r.id));
  const current = new Set(rows.filter(r => r.cur).map(r => r.id));
  console.log(`\n${rows.length} flag(s) by kind: ${JSON.stringify(byKind)}`);
  console.log(`${decksHit.size} deck(s) affected, ${current.size} of them current`);
  if (!ALL) console.log('(one example per deck per kind — pass --all for every flag)');
}

const askedWritten = decks.reduce((a, d) => a + (d.questions || []).length, 0);
const askedGen = decks.reduce((a, d) => a + auto(d).length, 0);

report(`hand-written questions (${askedWritten} over ${decks.length} decks)`, written);
report(`generated questions (${askedGen} over ${decks.length} decks, ${ROUNDS} draw(s) each)`, genRows);

console.log('\n' + '═'.repeat(72));
console.log(`${written.length} written flag(s), ${genRows.length} generated flag(s)`);
process.exit(written.length + genRows.length ? 1 : 0);
