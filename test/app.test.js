/* Headless test suite for the study app. No dependencies — plain Node.
 *
 *     node test/app.test.js
 *
 * Runs the real engine against a stubbed DOM and checks both the source pair
 * (index.html + decks.js) and the bundled single file (docs/index.html), then
 * verifies the bundle is actually up to date with the source.
 *
 * Exits non-zero on any failure, so CI fails before a bad deck reaches anyone.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');
const lf = s => s.replace(/\r\n/g, '\n');

/* Inline <script> blocks, i.e. those without a src attribute. */
const inlineScripts = html =>
  [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]);

let pass = 0;
const failures = [];
const check = (name, cond, detail) => {
  if (cond) pass++;
  else failures.push(detail ? `${name}\n      ${detail}` : name);
};

/* ---------------------------------------------------------------- sandbox */
function boot(decksSrc, engineSrc, label) {
  const el = () => ({
    innerHTML: '', value: '', selectionStart: 0, style: {}, dataset: {},
    classList: { add() {}, remove() {}, contains: () => false },
    focus() {}, blur() {}, setSelectionRange() {}, addEventListener() {},
    querySelector: () => el(), querySelectorAll: () => [],
    /* Label mode measures the rendered artwork rather than trusting any
       assumed margin, so the stub has to answer with a box. Zero size is
       honest here - nothing is really laid out - and the code already has
       to cope with it, because a raster figure genuinely measures zero
       until it decodes. */
    getBoundingClientRect: () => ({ x:0, y:0, left:0, top:0, right:0, bottom:0, width:0, height:0 }),
  });
  const store = new Map();
  /* one stable #app element, so assertions can read back what was rendered */
  const app = el();
  const s = {
    console, Math, Date, JSON, Set, Map, Array, Object, String, Number, RegExp,
    parseInt, parseFloat, setTimeout: () => {}, clearTimeout: () => {},
    scrollTo() {}, requestAnimationFrame() {}, getComputedStyle: () => ({}),
    /* Label mode re-lays-out on resize and when a raster decodes, so the
       sandbox needs a listener that simply never fires. */
    addEventListener() {}, removeEventListener() {},
    matchMedia: () => ({ matches: false }),
    localStorage: {
      getItem: k => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: k => store.delete(k),
    },
    document: {
      getElementById: id => (id === 'app' ? app : el()),
      querySelector: el, querySelectorAll: () => [],
      addEventListener() {}, documentElement: { dataset: {} }, body: el(),
    },
  };
  s.__app = app;
  s.window = s;
  vm.createContext(s);
  vm.runInContext(decksSrc, s, { filename: `${label}:decks` });
  vm.runInContext(engineSrc, s, { filename: `${label}:engine` });
  /* `session` is a top-level `let`, so it lives in the context's lexical scope
     rather than on the sandbox object — reach it by evaluating inside. */
  s.$ = expr => vm.runInContext(expr, s);
  return s;
}

/* ------------------------------------------------------------ assertions */
/* Mirrors the mode list the deck menu builds: card modes only for decks with
   cards, the ordering mode only for decks with steps. */
const recallableCards = d => (d.cards || []).filter(c => !c.fact);
/* modesFor needs to see sibling decks to know whether the chapter sheet applies;
   set per suite run, since source and bundle carry their own deck objects */
let ALL_DECKS = [];
/* terms are HTML-escaped before rendering, so compare against escaped forms */
const esc = s => String(s).replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const modesFor = d => {
  const cards = (d.cards || []).length;
  const steps = (d.steps || []).length;
  const written = (d.questions || []).length;
  const m = [];
  /* a problem set leads, ahead of the card modes it gives nothing to */
  if ((d.dose || []).length) m.push('dose');
  /* a flow chart leads for the same reason: it holds no cards at all. The two
     chart drills come before the route drill because reading the chart and
     filling it in is what the deck is for. */
  if (d.flow) m.push('build', 'fill', 'path');
  if (steps) m.push('order');
  if (recallableCards(d).length) m.push('recall');
  if (cards) m.push('learn', 'match');
  if (cards >= 4) m.push('tf');
  /* identifying a tracing needs four of them, for four choices */
  if ((d.cards || []).filter(c => c.trace).length >= 4) m.push('trace');
  /* naming a marked span needs four nameable spans present as cards */
  const PART_TERMS = ['p wave','pr segment','pr interval','qrs complex','st segment',
                      't wave','qt interval','tp segment','j point'];
  if ((d.cards || []).filter(c => PART_TERMS.includes(c.term.toLowerCase())).length >= 4)
    m.push('parts');
  if (cards || written) m.push('quiz');
  /* the whole-chapter sheet only appears where the chapter spans more than one
     deck — otherwise it would duplicate the per-deck review sheet */
  /* only decks holding terms count — a procedure has no glossary to contribute */
  if (d.group && ALL_DECKS.filter(o => o.course === d.course && o.group === d.group
                                    && (o.cards || []).length).length > 1)
    m.push('chapter');
  if (d.chest) m.push('chest');
  if (d.beat) m.push('beat');
  m.push('browse');
  /* mirrors the engine: a deck may restrict itself to a subset of modes */
  return d.only ? m.filter(x => d.only.includes(x)) : m;
};
const norm = x => x.toLowerCase().trim();
/* Two choices clash when one says everything the other does, so a reader could
   defend either — "disease" beside "disease, suffering".
   Containment has to respect boundaries. A bare indexOf also matches when one
   string merely ends up inside the other by accident, which is exactly what
   happens to figures: "5 mL, a teaspoon" sits inside "15 mL, a teaspoon"
   because of the leading 1. Those two are different answers, not
   interchangeable ones. */
const clashes = (a, b) => {
  a = norm(a); b = norm(b);
  if (a === b) return true;
  /* A hyphen is INSIDE a word, not an edge of one. Written-out figures made
     this matter: "six weeks, and unpaid" sits inside "thirty-six weeks, and
     unpaid", and reading that as containment called four plainly different
     lengths of leave interchangeable, 26 times over. Same reason the digit
     version requires a boundary at all — "5 mL, a teaspoon" must not read as a
     clash with "15 mL, a teaspoon". */
  const edge = ch => ch === '' || /[^a-z0-9-]/.test(ch);
  const within = (hay, needle) => {
    for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + 1)){
      const before = i === 0 ? '' : hay[i - 1];
      const after = i + needle.length >= hay.length ? '' : hay[i + needle.length];
      if (edge(before) && edge(after)) return true;
    }
    return false;
  };
  return within(a, b) || within(b, a);
};

function suite(s, label, srcCss) {
  const { DECKS, go, judge, autoQuestions, $ } = s;

  check(`[${label}] decks load`, DECKS && DECKS.length > 0, `got ${DECKS && DECKS.length}`);
  if (!DECKS || !DECKS.length) return;
  ALL_DECKS = DECKS;

  /* A deck card carries its id in the onclick that opens it. That is the key
     that cannot be confused with another deck, so every home-screen lookup uses
     it rather than the title the reader sees — titles repeat across courses. */
  const DECK_ID = /onclick="go\('deck','([^']+)'\)"/g;
  const tagOf = d => `go('deck','${d.id}')`;
  const byId = new Map(DECKS.map(d => [d.id, d]));

  /* Finished chapters live in the archive drawer rather than on the page, so
     anything asking "is this reachable" has to look there too. The drawer is
     built on demand from the deck list, so rendering one costs nothing and
     asks the engine rather than re-deriving what it ought to say. */
  /* The drawer takes an object now: one course's finished chapters, or a whole
     finished term. These checks are all about a course. */
  const archiveOf = c => vm.runInContext(`archiveHtml({ course: ${JSON.stringify(c)} })`, s);
  const archiveIds = c => [...archiveOf(c).matchAll(/archiveGo\('([^']+)'\)/g)].map(m => m[1]);
  /* The chapter heading is a disclosure button now, so its name sits in a span
     inside it rather than being the button's whole text. */
  const archiveChaps = c => [...archiveOf(c).matchAll(/class="dchapname">([^<]*)</g)]
    .map(m => m[1].trim().replace(/&amp;/g, '&'));
  /* The term a course's drawer claims its retired chapters belong to. */
  const archiveTerm = c => Number((/class="dterm">Term (\d+)</.exec(archiveOf(c)) || [])[1]);

  /* Course sections must RENDER alphabetically by subject name. Read the order
     out of the markup the app actually produced — comparing a sorted list to
     itself would pass no matter what the app did. */
  /* ---- between terms ----
     When a term ends and the next one has no decks yet, the current term is
     empty and the home page rightly shows no course at all. That is a real
     state the app sits in for weeks, so it gets checked rather than crashed
     on — the course assertions below used to assume at least one course and
     threw outright the first time the term rolled over.

     Having checked it, run the rest of the home checks against the last term
     that does hold material. The rendering is the same code path whichever
     term is current, and leaving it uncovered until the new term fills up
     would mean nothing watches the home page over exactly the stretch where
     it is being changed. TERM_NOW is put back at the end of the suite. */
  const TERM_REAL = vm.runInContext('TERM_NOW', s);
  const termsSeen = [...new Set(DECKS.map(d => Number(d.termNo) || 1))].sort((a, b) => b - a);
  const coursesIn = t => [...new Set(DECKS.filter(d => (Number(d.termNo) || 1) === t).map(d => d.course))];
  if (!coursesIn(TERM_REAL).length) {
    go('home');
    const page = s.__app.innerHTML;
    check(`[${label}] between terms the page names the real state`,
          !/No decks match that search/.test(page) && /has not started yet/.test(page),
          'an empty current term is being reported as a failed search');
    check(`[${label}] between terms the finished term is still offered`,
          /class="pastterms"/.test(page) && page.includes(`data-term="${termsSeen[0]}"`),
          'no way through to the term that just ended');
  }
  /* Everything from here to the end of the home-page checks runs against the
     newest term that holds more than one class. A term opens with a single
     chapter of a single class, and almost every check below needs a page with
     some furniture on it — two courses to order, a chip to click, a chapter
     with siblings to reset, a reference deck, a study guide. Pinning them to
     whichever term happens to be current would mean the home page goes
     unwatched for the opening weeks of every term, which is exactly when it is
     being changed. The term is restored at the end of the suite, and the one
     check that must see every term regardless — reachability — sets its own.

     "More than one class" was the first version of that rule and it was not
     enough. A second term reached two classes while still being nothing but
     live chapters, so the page it rendered had no reference deck, no study
     guide and nothing behind a chip, and eleven checks failed for want of
     something to look at rather than because anything was wrong. So state what
     the block actually needs and look for a term that has it, falling back the
     way it used to if no term does. */
  const furnished = t => {
    const ds = DECKS.filter(d => (Number(d.termNo) || 1) === t);
    const groups = [...new Set(ds.map(d => d.group).filter(Boolean))];
    return new Set(ds.map(d => d.course)).size > 1          /* two courses to order */
        && ds.some(d => d.reference)                        /* a standing reference */
        && ds.some(d => d.exam && !d.retired)               /* a live study guide */
        /* a chapter whose decks are all finished, so it renders as a chip */
        && groups.some(g => !ds.some(d => d.group === g && d.current));
  };
  const homeTerm = termsSeen.find(furnished)
                ?? termsSeen.find(t => coursesIn(t).length > 1)
                ?? TERM_REAL;
  if (homeTerm !== TERM_REAL)
    vm.runInContext(`TERM_NOW = ${homeTerm}; session = null; archive = null;`, s);

  go('home');
  const renderedCourses = [...s.__app.innerHTML.matchAll(/class="cname">([^<]+)</g)]
    .map(m => m[1].trim().replace(/&amp;/g, '&'));
  check(`[${label}] the home page renders a course to check against`,
        renderedCourses.length > 0, 'nothing rendered, so the checks below say nothing');
  /* Everything rendered under one course heading, up to where the next begins.
     The chip bar lives on the heading line itself, so slicing from the course
     NAME rather than from the heading element keeps the chips inside the slice
     where the checks below expect to find them. */
  const sectionOf = (html, c) =>
    (html.split(`class="cname">${c.replace(/&/g, '&amp;')}<`)[1] || '')
      .split('class="coursehead"')[0];
  /* `exam` says a deck IS a study guide and never stops being true; `retired`
     says its chapter is behind us; `reference` marks a standing deck that
     belongs to no chapter. Any of those can lead a course, so placement keys
     off the engine's own `pinned` rather than off `exam`.

     Borrowed from the page rather than restated here. This used to be a second
     copy of the rule, which quietly went stale the moment the engine learned
     about reference decks — the tests kept passing against a rule the app had
     stopped using. One definition, imported, cannot drift. */
  const pin = vm.runInContext('pinned', s);
  const std = vm.runInContext('standing', s);
  const guided = c => DECKS.some(d => d.course === c && pin(d));
  const hasCurrent = c => DECKS.some(d => d.course === c && !pin(d) && d.current);
  /* A course is "live" if it holds a study guide OR a chapter marked current.
     Either alone lifts it into the first tier. Guides used to be the whole test,
     which broke when a course put its finished guides away while still being
     mid-chapter — it scored zero and sank below courses nobody is taking. */
  const live = c => guided(c) || hasCurrent(c);
  const subj = c => (c.split('·')[1] || c).trim();
  /* Live courses form the first tier; alphabetical by subject decides the rest
     and the order inside each tier. Derived from the deck data rather than a
     fixed list, so it keeps holding as courses change status. */
  const orderCourses = renderedCourses;
  const expected = [...orderCourses]
    .sort((a, b) => (live(b) - live(a)) || subj(a).localeCompare(subj(b)));
  check(`[${label}] live courses lead, then alphabetical by subject`,
        orderCourses.length > 1 && JSON.stringify(orderCourses) === JSON.stringify(expected),
        `rendered: ${orderCourses.map(subj).join(' | ')}`);
  /* The assertion above only proves the tier rule while some course is dormant;
     once they are all live it silently degrades to "alphabetical". It used to
     fail in that situation, which is a check that breaks when the material
     improves. So prove the tiering directly instead: take BOTH signals away
     from one course, re-render, and confirm it drops below the ones that keep
     them. Stripping only the guide would no longer demote anything, because a
     current chapter holds the course up on its own — which is the point. */
  const demoted = orderCourses.find(live);
  const stillLive = orderCourses.filter(c => c !== demoted && live(c));
  if (demoted && stillLive.length) {
    const stripped = DECKS.filter(d => d.course === demoted && (d.exam || d.current));
    const was = stripped.map(d => [d.exam, d.current]);
    stripped.forEach(d => { d.exam = false; d.current = false; });
    go('home');
    const after = [...s.__app.innerHTML.matchAll(/class="cname">([^<]+)</g)]
      .map(m => m[1].trim().replace(/&amp;/g, '&'));
    stripped.forEach((d, i) => { d.exam = was[i][0]; d.current = was[i][1]; });  // restore first
    go('home');

    const lastLive = Math.max(...stillLive.map(c => after.indexOf(c)));
    check(`[${label}] a course that goes dormant falls below those still live`,
          after.indexOf(demoted) > lastLive && lastLive >= 0,
          `with ${subj(demoted)} dormant the order was: ${after.map(subj).join(' | ')}`);
  } else {
    check(`[${label}] the tier rule can be exercised`, false,
          'need at least two live courses to demote one and observe it');
  }

  /* Inside a section, decks run oldest-added first, so the list follows the
     order the material was covered. Every deck must carry a date, or it would
     silently sort to the bottom. Read the rendered order back out of the markup
     and check it against the dates — sorting the deck list and comparing it to
     itself would pass however the app behaved. */
  const undated = DECKS.filter(d => !/^\d{4}-\d{2}-\d{2}$/.test(d.added || ''));
  check(`[${label}] every deck records when it was added`, !undated.length,
        undated.map(d => d.id).join(', '));
  go('home');
  {
    /* Every check on this screen finds a deck by its rendered TITLE, so two
       decks sharing one title make all of them lie: the lookup returns
       whichever was defined last, and a deck gets judged against a different
       deck's flags. Adding an M159 "Ch. 3 — Study Guide" beside the retired
       BIO101 one did exactly that — six failures naming the wrong grids and
       the wrong panels, none of them the actual fault. Titles are unique in
       the UI anyway, since a reader sees them without their course. Assert it
       here, ahead of the checks that depend on it, so the next collision says
       so plainly instead of scattering nonsense. */
    {
      const seen = new Map(), clash = [];
      for (const d of DECKS) {
        const k = d.course + ' / ' + d.title;
        if (seen.has(k))
          clash.push(`${d.course} has two decks titled "${d.title}": ${seen.get(k)} and ${d.id}`);
        seen.set(k, d.id);
      }
      check(`[${label}] no two decks in one course share a title`, !clash.length, clash.join('\n      '));
    }
    const html = s.__app.innerHTML;
    /* Each course renders up to two grids: study-guide decks first, then the
       rest inside the fold. Chronological order holds WITHIN a grid — across
       the two it does not, because the study guides are deliberately promoted
       past older decks. So check each grid separately. */
    /* Splitting each chunk at its first "</div>" used to cut the grid off after
       ONE card — a deck card closes its own meta div before the grid ends — so
       every grid came back holding a single deck and the two checks below never
       compared anything. Splitting on the grid opener alone is enough: <h3>
       appears only inside deck cards, and the next grid starts a new chunk. */
    const grids = html.split(/<div class="decks">/).slice(1)
      .map(g => [...g.matchAll(DECK_ID)].map(m => byId.get(m[1])).filter(Boolean));
    check(`[${label}] the home screen renders deck grids`, grids.length > 1, `${grids.length} grids`);
    let broke = '', mixed = '';
    for (const g of grids) {
      for (let i = 1; i < g.length; i++)
        if (g[i].added < g[i - 1].added && !broke)
          broke = `a ${g[i].added} deck renders after a ${g[i - 1].added} one`;
      /* A PINNED guide never shares a grid with anything else — it leads its
         course on its own. A retired guide is different: it has gone back to
         sitting with the chapter it belongs to, so finding it beside that
         chapter's notes is correct, not a leak. */
      if (g.length && g.some(pin) && g.some(d => !pin(d)) && !mixed)
        mixed = `grid mixes pinned "${g.find(pin).title}" with "${g.find(d => !pin(d)).title}"`;
    }
    check(`[${label}] decks render oldest-added first within a grid`, !broke, broke);
    check(`[${label}] study-guide decks are not mixed in with the rest`, !mixed, mixed);

    /* Study-guide decks are never hidden. They are the tested material and must
       be on screen the moment the page opens, not one click behind a chip. Read
       the inside of every collapsed panel and assert none of them is in there —
       an index comparison would pass if the panel markup moved.

       A panel runs to the next panel or the next course, so splitting on the
       opener and cutting at the course heading is enough; counting </div> would
       have to track the nested grid and card divs. */
    const panelsOf = h => h.split('<div class="pastwrap"').slice(1)
      .map(p => p.split('class="coursehead"')[0]);
    const insidePanels = panelsOf(html).join('\n');
    const buried = DECKS.filter(pin)
      .filter(d => insidePanels.includes(tagOf(d)))
      .map(d => d.title);
    check(`[${label}] no pinned study guide sits inside a collapsed panel`, !buried.length,
          buried.join(', '));
    /* The converse: a retired guide belongs inside the panel with its chapter.
       Without this, dropping `retired` from the engine would sail through — the
       check above only ever gets stricter when guides stop being retired. */
    /* The converse of the check above, and the reason `retired` exists at all:
       a guide that has been put away is in the archive and nowhere else. Both
       halves are asserted, because either alone can be satisfied by a bug —
       dropping it from the archive leaves it merely absent from the page, and
       leaving it on the page while also filing it means nothing was put away. */
    const stowed = DECKS.filter(d => d.exam && d.retired)
      .filter(d => !archiveIds(d.course).includes(d.id))
      .map(d => d.title);
    check(`[${label}] a retired study guide is put away in the archive`, !stowed.length,
          stowed.join(', '));
    const lingering = DECKS.filter(d => d.exam && d.retired)
      .filter(d => html.includes(tagOf(d)))
      .map(d => d.title);
    check(`[${label}] a retired study guide is off the page`, !lingering.length,
          lingering.join(', '));

    /* The gap both of those left, found the hard way on 2026-12-01. Retiring a
       chapter means dropping `current` from its decks, and for an ordinary deck
       that is the whole job. A STUDY GUIDE needs `retired` as well, because
       pinning asks `exam && !retired` and never consults `current`. So the two
       Chapter 20 guides kept leading BIO201 from the top of the page in a
       yellow border, long after the chapter they belong to was put away, and he
       had to point it out.

       Neither check above could see it. They only ever look at guides that ARE
       retired, and the defect is a guide that is neither retired nor current —
       a chapter half put away. This asserts the pair move together: no guide
       leads a course whose chapter has nothing current left in it. */
    const byGroup = {};
    for (const d of DECKS) (byGroup[d.group || d.id] = byGroup[d.group || d.id] || []).push(d);
    const orphanPinned = DECKS
      .filter(d => d.exam && !d.retired)
      .filter(d => !(byGroup[d.group || d.id] || []).some(s => s.current))
      .map(d => `${d.id} still pinned, but nothing in "${d.group}" is current`);
    check(`[${label}] no study guide leads a chapter that has been put away`,
          !orphanPinned.length, orphanPinned.join('\n      '));

    /* The same mistake one step earlier: retiring a chapter means dropping
       `current` from EVERY deck in it, and the decks of one chapter are a long
       run of near-identical objects, so missing one is easy and looks like
       nothing. A chapter is either being studied or it is not. If a chapter
       ever genuinely splits - half of it current, half put away - this is the
       check to delete, but until then a mixed group is a slip. */
    const halfPut = Object.entries(byGroup)
      .filter(([, ds]) => ds.some(d => d.current) && !ds.every(d => d.current))
      .map(([g, ds]) => `"${g}": ${ds.filter(d => !d.current).map(d => d.id).join(', ')} ` +
                        `${ds.filter(d => !d.current).length === 1 ? 'is' : 'are'} not current, ` +
                        `the rest of the chapter is`);
    check(`[${label}] a chapter is current or put away, not half of each`,
          !halfPut.length, halfPut.join('\n      '));

    /* Every deck must still be reachable — folded is fine, dropped is not.
       This is the check that catches a filtering slip turning "collapse" into
       "lose". Since finished chapters moved into the archive, reachable now
       means the page OR the drawer of the deck's own course, and both have to
       be asked or a deck could vanish from one and be counted by the other. */
    /* Asking only the page as it stands would mean every deck outside the term
       being rendered counted as lost, which is not what reachable means — a
       past term is reached through its own drawer, and a term still to come is
       reached by it arriving. So state the invariant properly: a deck is
       reachable when its own term is the one on screen, or through an archive.
       Walk the terms, collect what each one offers, and put the page back. */
    const shown = new Set();
    for (const t of termsSeen) {
      vm.runInContext(`TERM_NOW = ${t}; session = null; archive = null;`, s);
      go('home');
      for (const m of s.__app.innerHTML.matchAll(DECK_ID)) shown.add(m[1]);
      for (const past of termsSeen.filter(x => x < t))
        for (const m of vm.runInContext(`archiveHtml({ term: ${past} })`, s).matchAll(/archiveGo\('([^']+)'\)/g))
          shown.add(m[1]);
    }
    vm.runInContext(`TERM_NOW = ${homeTerm}; session = null; archive = null;`, s);
    go('home');
    for (const c of new Set(DECKS.map(d => d.course)))
      for (const id of archiveIds(c)) shown.add(id);
    const lost = DECKS.filter(d => !shown.has(d.id)).map(d => d.id);
    check(`[${label}] every deck is reachable from the page or its archive`,
          !lost.length, lost.join(', '));

    /* A finished TERM announces itself in the drawer's own title. A chapter
       put away inside a course that is still running had nothing saying when,
       so once the term turned over a chapter retired this term and one
       retired two terms ago read exactly alike. Every course drawer names its
       term, and names its own. */
    let wrongTerm = '';
    for (const c of new Set(DECKS.map(d => d.course))) {
      const want = Number(DECKS.find(d => d.course === c).termNo) || 1;
      const got = archiveTerm(c);
      if (got !== want && !wrongTerm)
        wrongTerm = `${c} is term ${want} and its drawer says ${got || 'nothing'}`;
    }
    check(`[${label}] a course drawer files its chapters under their term`,
          !wrongTerm, wrongTerm);

    /* And the label survives a scroll. Chapter headings are opaque, sticky and
       park at the top of the scroller, so a term label above them is painted
       over unless it sticks higher and they park below it. It shipped covered
       once, by the first heading, at rest. */
    const termRule = (/\.drawer \.dterm\{([^}]*)\}/.exec(srcCss) || [])[1] || '';
    const chapTop = (/\.drawer \.dbody > \.dgroup \.dchap\{top:(\d+)px\}/.exec(srcCss) || [])[1];
    check(`[${label}] the drawer term label sticks above the chapter headings`,
          /position:sticky/.test(termRule) && /z-index:2/.test(termRule)
          && /background:/.test(termRule) && Number(chapTop) > 0,
          `.drawer .dterm reads: ${termRule.replace(/\s+/g, ' ').slice(0, 110)}`);
    check(`[${label}] and nothing pulls a heading back over it`,
          !/margin:[^;]*-\d/.test(termRule),
          'a negative margin drags the next heading up across the label');

    /* And the archive holds only what is finished. A current deck filed there
       would be a chapter put away while it is still being studied. */
    const early = [];
    for (const c of new Set(DECKS.map(d => d.course)))
      for (const id of archiveIds(c)) {
        const d = byId.get(id);
        if (d && d.current) early.push(`${d.title} (${subj(c)})`);
      }
    check(`[${label}] no current deck is filed in the archive`, !early.length,
          early.join(', '));

    /* The drawer is a detour, so a fresh page must not already be showing one. */
    check(`[${label}] the archive starts closed`,
          !/class="drawer"/.test(html) && !/class="scrim"/.test(html),
          'the home screen rendered an open drawer');

    /* A finished term's drawer folds twice: class, then chapter. The checks
       that matter are that both levels are really closed, that the two levels
       cannot overwrite each other's remembered state, and that a class says how
       many chapters are behind it — a fold that hides its own size makes you
       open all three to find out which one you wanted. */
    for (const t of termsSeen.filter(x => x < TERM_REAL)) {
      const drw = vm.runInContext(`archiveHtml({ term: ${t} })`, s);
      const folds = [...drw.matchAll(
        /class="dcourse"[^>]*data-key="([^"]+)"[^>]*aria-expanded="(\w+)"[\s\S]*?class="dcoursename">([^<]*)<[\s\S]*?class="dchapn">(\d+) chapters?</g)];
      const inTerm = DECKS.filter(d => (Number(d.termNo) || 1) === t);
      const courses = [...new Set(inTerm.map(d => d.course))];
      check(`[${label}] Term ${t}'s drawer folds every class`,
            folds.length === courses.length,
            `${courses.length} classes, ${folds.length} folds`);
      check(`[${label}] Term ${t}'s class folds start shut`,
            folds.every(f => f[2] === 'false'),
            folds.filter(f => f[2] !== 'false').map(f => f[3]).join(', '));
      const shut = (drw.match(/class="dcoursewrap" id="[^"]*" hidden>/g) || []).length;
      check(`[${label}] Term ${t}'s class panels are hidden to match`,
            shut === folds.length, `${shut} of ${folds.length} hidden`);
      /* the count on the fold is the number of chapters inside it */
      for (const [, , , name, n] of folds) {
        const mine = inTerm.filter(d => esc(d.course) === name);
        const want = new Set(mine.map(d => d.group).filter(Boolean)).size
                   + (mine.some(d => !d.group) ? 1 : 0);
        check(`[${label}] ${name} counts its chapters`, Number(n) === want,
              `fold says ${n}, the decks make ${want}`);
      }
      const keys = [...drw.matchAll(/data-key="([^"]+)"/g)].map(m => m[1]);
      check(`[${label}] Term ${t}'s folds have distinct keys`,
            new Set(keys).size === keys.length,
            'a class and a chapter would toggle each other');
    }

    /* A search must not leave a match sealed inside a collapsed fold. Set the
       query the way the search box does — go() nulls the session, so calling it
       after would wipe the query being tested. */
    go('home');
    vm.runInContext('session = { q: "purkinje" }; screenHome();', s);
    const searched = s.__app.innerHTML;
    /* A search brings the finished chapters back onto the page, because a
       search that cannot show you what it found is not a search. Two things
       follow: the matching deck is actually on screen, and any chip that owns
       a panel is open. The archive chip owns a dialog rather than a panel and
       carries no expanded state, so it is not one of those. */
    const hit = DECKS.find(d => d.cards.some(c =>
      (c.term + ' ' + c.def).toLowerCase().includes('purkinje')));
    check(`[${label}] a search puts what it found on the page`,
          !!hit && searched.includes(tagOf(hit)),
          hit ? `${hit.title} was not rendered` : 'nothing matched the probe term');
    const openChips = [...searched.matchAll(/class="chip"([^>]*)>/g)]
      .map(m => m[1]).filter(a => /aria-expanded=/.test(a));
    check(`[${label}] searching opens every panel chip`,
          openChips.every(a => /aria-expanded="true"/.test(a)),
          `${openChips.filter(a => !/aria-expanded="true"/.test(a)).length} of ${
            openChips.length} stayed shut`);
    /* aria-expanded and the panel's own hidden attribute have to agree, or the
       chip claims open while the decks stay invisible. */
    const sealed = (searched.match(/<div class="pastwrap"[^>]*\shidden>/g) || []).length;
    check(`[${label}] searching un-hides every panel`, !sealed,
          `${sealed} panel(s) stayed hidden while searching`);
    go('home');

    const openHtml = s.__app.innerHTML;
    /* Reads every chip rendered under one course heading, as [isOpen, label]. */
    const chipsIn = (h, c) => [...sectionOf(h, c)
      .matchAll(/class="chip"[^>]*aria-expanded="(true|false)"[^>]*>([^<]*)</g)]
      .map(m => [m[1] === 'true', m[2].trim()]);

    /* A course with nothing spotlighted — no guide, no current chapter — has
       nothing to defer to, so its chapters arrive open; the decks are simply
       visible rather than sitting behind a row of chips and nothing else.

       Every course is spotlighted today, so scanning for a dormant one would
       pass by finding nothing. Make one dormant instead and watch what happens. */
    {
      const c = renderedCourses.find(x => DECKS.some(d => d.course === x && !pin(d) && d.group));
      const flagged = DECKS.filter(d => d.course === c && (d.exam || d.current));
      const was = flagged.map(d => [d.exam, d.current]);
      flagged.forEach(d => { d.exam = false; d.current = false; });
      go('home');
      const dormantHtml = s.__app.innerHTML;
      /* read while it is still dormant — after the flags go back every chapter
         is current again and the archive rightly holds none of them */
      const dormantChaps = archiveChaps(c);
      flagged.forEach((d, i) => { d.exam = was[i][0]; d.current = was[i][1]; });
      go('home');

      /* A course with nothing current is not broken, it is between chapters —
         which is exactly M103 today. What it must never be is a dead end: the
         heading has to offer a way in, and that way has to lead to every
         chapter the course has. */
      const sec = sectionOf(dormantHtml, c);
      const opens = /onclick="openArchive\(this\)"/.test(sec);
      const listed = dormantChaps;
      /* groupsOf is declared further down in another block, so name the
         chapters here rather than reach forward for it */
      const mine = [...new Set(DECKS.filter(d => d.course === c && !pin(d) && d.group)
        .map(d => d.group))];
      const absent = mine.filter(g => !listed.includes(g));
      check(`[${label}] a course with nothing spotlighted still opens its archive`,
            opens, `${subj(c)} offered no way into its finished chapters`);
      check(`[${label}] that archive lists every chapter the course has`,
            !absent.length, absent.join(', '));
    }

    /* Chips remember their state for the session but must never persist it.
       Persisting meant a chapter opened once sprang back open on every later
       load and the page refilled with finished chapters. A fresh load should
       show only what is current; digging for old material is a click. */
    {
      go('home');
      const readSaved = () => vm.runInContext('JSON.stringify(load())', s);
      const before = readSaved();
      const html0 = s.__app.innerHTML;
      const kAt = html0.indexOf('data-key="');
      check(`[${label}] a chip is rendered to exercise`, kAt >= 0);
      if (kAt >= 0) {
        const key = html0.slice(kAt + 10, html0.indexOf('"', kAt + 10));
        const attrs = { 'aria-controls': 'past0', 'aria-expanded': 'false' };
        const btn = {
          dataset: { key: key.replace(/&amp;/g, '&') },
          getAttribute: k => attrs[k],
          setAttribute: (k, v) => { attrs[k] = v; }
        };
        vm.runInContext('togglePast', s)(btn);
        check(`[${label}] a chip click opens it`, attrs['aria-expanded'] === 'true');

        check(`[${label}] chip state is never written to storage`,
              readSaved().indexOf('__open') < 0,
              '__open was persisted, so a refresh would reopen finished chapters');
        check(`[${label}] toggling a chip leaves saved progress alone`,
              readSaved() === before,
              'the progress blob changed when a chip was toggled');

        /* A re-render is not a reload, so the chip must still be open. */
        go('home');
        const at = s.__app.innerHTML.indexOf('data-key="' + key + '"');
        const near = at < 0 ? '' : s.__app.innerHTML.slice(at, at + 160);
        check(`[${label}] the chip stays open across a re-render`,
              at >= 0 && near.indexOf('aria-expanded="true"') >= 0,
              'entering a deck and coming back would shut it');

        vm.runInContext('chipOpen = {}', s);   /* leave the page as we found it */
        go('home');
      }
    }

    /* A course whose guides have all been RETIRED is finished, not untouched, so
       its chips stay shut. This is the case the fallback above used to get
       backwards: it tested for a currently-pinned guide, so retiring the last
       guide in a course sprang every chip in it open — exactly undoing the
       retiring that had just been asked for. */
    {
      let wrong = '';
      for (const c of renderedCourses) {
        const inC = DECKS.filter(d => d.course === c);
        const finished = inC.some(d => d.exam && d.retired) &&
                         !inC.some(d => pin(d) || d.current);
        if (!finished) continue;
        const open = chipsIn(openHtml, c).filter(([o]) => o).map(([, t]) => t);
        if (open.length && !wrong)
          wrong = `${subj(c)} is finished but ${open.join(', ')} starts open`;
      }
      check(`[${label}] a course whose guides are all retired stays shut`, !wrong, wrong);
    }

    /* The converse, and the reason the spotlight exists: once a chapter is
       marked current it stays on screen and is never reduced to a chip, while
       every finished chapter becomes a chip that starts closed. */
    {
      let wrong = '';
      for (const c of renderedCourses.filter(hasCurrent)) {
        const groupsNow = new Set(DECKS.filter(d => d.course === c && !pin(d) && d.current)
          .map(d => d.group).filter(Boolean));
        for (const [open, title] of chipsIn(openHtml, c)) {
          if (groupsNow.has(title) && !wrong)
            wrong = `current "${title}" was reduced to a chip in ${subj(c)}`;
          if (open && !wrong) wrong = `finished "${title}" starts open in ${subj(c)}`;
        }
        /* Look for the DECKS, not the chapter name: a current chapter holding
           one deck renders bare, so its name never appears anywhere. */
        for (const d of DECKS.filter(x => x.course === c && x.current && !pin(x)))
          if (!sectionOf(openHtml, c).includes(tagOf(d)) && !wrong)
            wrong = `current "${d.title}" is missing from ${subj(c)}`;
      }
      check(`[${label}] a spotlighted course keeps the current chapter on screen and chips the rest`,
            !wrong, wrong);
    }

    /* and those sections are named by subject rather than being one long run */
    const grouped = DECKS.filter(d => !pin(d) && d.group);
    if (grouped.length) {
      /* Only chapters holding more than one deck get a section of their own. A
         single-deck chapter is rendered bare, because a heading would repeat
         what the deck title already says and a stacked section of one wastes
         the width. */
      const sectsIn = (h, c) => [...sectionOf(h, c).matchAll(/<div class="sect">([^<]*)/g)]
        .map(m => m[1].trim());
      const groupsOf = c => [...new Set(DECKS.filter(d => d.course === c && !pin(d) && d.group)
        .map(d => d.group))];
      const nowIn = (c, g) => DECKS.some(d => d.course === c && d.group === g && !pin(d) && d.current);
      const sizeOf = (c, g) => DECKS.filter(d => d.course === c && d.group === g && !pin(d)).length;

      /* A chapter is titled unless it is a current one holding a single deck,
         where the heading would only repeat what the card already says. An
         opened chip renders exactly the same heading as a current chapter, so
         what you get back after clicking is indistinguishable from what would
         have been there all along. */
      const missingHead = [], spurious = [];
      for (const c of renderedCourses) {
        const sects = sectsIn(openHtml, c);
        const filed = archiveChaps(c);
        for (const g of groupsOf(c)) {
          /* A finished chapter is headed inside the archive now, not on the
             page; a current one keeps its heading here unless it holds a
             single deck, where the heading would only repeat the card. */
          if (!nowIn(c, g)) {
            if (!filed.includes(g)) missingHead.push(`${g} (${subj(c)}, archive)`);
            if (sects.includes(g)) spurious.push(`${g} (${subj(c)}) is filed and still on the page`);
            continue;
          }
          const titled = sizeOf(c, g) !== 1;
          if (titled && !sects.includes(g)) missingHead.push(`${g} (${subj(c)})`);
          if (!titled && sects.includes(g)) spurious.push(`${g} (${subj(c)})`);
        }
      }
      check(`[${label}] every chapter is titled except a current single-deck one`,
            !missingHead.length, `missing: ${missingHead.join(', ')}`);
      check(`[${label}] a current single-deck chapter gets no heading of its own`,
            !spurious.length, `${spurious.join(', ')} rendered a heading for one deck`);

      /* Current material comes first, always — every finished chapter's panel
         sits below everything being studied now. Measured by position in the
         rendered markup rather than re-derived from the deck list, so a change
         to the order actually fails here. */
      const misordered = [];
      for (const c of renderedCourses) {
        const sec = sectionOf(openHtml, c);
        const firstPast = sec.indexOf('<div class="pastwrap"');
        if (firstPast < 0) continue;
        for (const d of DECKS.filter(x => x.course === c && x.current && !pin(x))) {
          const at = sec.indexOf(tagOf(d));
          if (at >= 0 && at > firstPast) misordered.push(`${d.title} (${subj(c)})`);
        }
      }
      check(`[${label}] current chapters render above the finished ones`,
            !misordered.length, `${misordered.join(', ')} rendered below a past panel`);

      /* Every finished chapter is reachable from a chip — that is the only way
         to it now, so a chapter without one is unreachable, not merely tidy. */
      /* Every finished chapter is reachable from its archive — that is the only
         way to it now, so a chapter missing from the drawer is unreachable
         rather than merely tidy. And the guide leads its chapter there, the way
         a pinned guide leads a course: it is the tested material. */
      const chipless = [], buriedGuide = [];
      for (const c of renderedCourses) {
        const filed = archiveChaps(c);
        for (const g of groupsOf(c)) if (!nowIn(c, g) && !filed.includes(g))
          chipless.push(`${g} (${subj(c)})`);
        const ids = archiveIds(c);
        for (const g of groupsOf(c)) {
          if (nowIn(c, g)) continue;
          const inChap = ids.map(i => byId.get(i)).filter(d => d && d.group === g);
          const at = inChap.findIndex(d => d.exam);
          if (at > 0) buriedGuide.push(`${inChap[at].title} sits ${at} deep in ${g}`);
        }
      }
      check(`[${label}] every finished chapter is in its archive`, !chipless.length, chipless.join(', '));
      check(`[${label}] a study guide leads its chapter in the archive`,
            !buriedGuide.length, buriedGuide.join('; '));

      /* Current single-deck chapters share one grid, so they sit beside each
         other rather than stacked. Test it by looking for a container boundary
         BETWEEN the two — a deck card has its own </div> from the badges row,
         so splitting on that would cut the grid short and report a false
         failure. */
      const bare = grouped.filter(d => d.current && sizeOf(d.course, d.group) === 1);
      if (bare.length > 1) {
        const solo = bare.map(d => d.title);
        const at = bare.map(d => openHtml.indexOf(tagOf(d))).sort((a, b) => a - b);
        const between = openHtml.slice(at[0], at[at.length - 1]);
        const split = /<div class="decks">|<div class="pastwrap"|class="coursehead"/.exec(between);
        check(`[${label}] single-deck chapters share one grid`, at[0] >= 0 && !split,
              split ? `${solo.join(' / ')} are separated by ${split[0]}` : 'a title was not rendered');
      }
      /* The per-chapter reset. Three things have to hold: it is absent when
         there is nothing to clear, it names exactly the decks that DO have a
         score, and it actually clears them without touching anything else.
         Driven through the real handler and the real store, so this tests the
         button rather than the markup that draws it. */
      {
        const record = s.$('record'), loadP = s.$('load'), saveP = s.$('save');
        const resetScores = s.$('resetScores');
        /* Run against an empty store and put the real one back afterwards —
           other checks in this suite record progress of their own, and reading
           their leftovers would make this pass or fail for the wrong reason. */
        const snapshot = loadP();
        saveP({});

        /* A CURRENT multi-deck chapter, so its heading renders on arrival. The
           current deck must not itself be pinned: a study guide can be current
           while every other deck in its chapter is retired (the pharmacology
           review, once the Medications chapter was put away), and that chapter
           lives in the drawer, where no reset is drawn. */
        const target = DECKS.find(d => d.current && !pin(d) && d.group &&
          DECKS.filter(o => o.group === d.group && o.course === d.course && !pin(o)).length > 1);
        const chapter = target
          ? DECKS.filter(o => o.group === target.group && o.course === target.course && !pin(o))
          : [];
        const outside = DECKS.find(o => !chapter.includes(o) && o.cards.length);
        check(`[${label}] a multi-deck current chapter exists to test the reset on`,
              chapter.length > 1, `found ${chapter.length}`);

        if (chapter.length > 1) {
          go('home');
          check(`[${label}] no reset is offered where there is nothing to clear`,
                !/class="reset"/.test(s.__app.innerHTML),
                'a reset control rendered against an empty store');

          record(chapter[0].id, { recallBest: 70 });
          record(chapter[1].id, { quizBest: 90 });
          if (outside) record(outside.id, { recallBest: 55 });
          go('home');

          const sec = (s.__app.innerHTML
            .split(`<div class="sect">${target.group.replace(/&/g, '&amp;')}`)[1] || '')
            .split('</div>')[0];
          const btn = /data-ids="([^"]*)"/.exec(sec);
          const listed = btn ? btn[1].split(' ').filter(Boolean).sort() : [];
          const expected = [chapter[0].id, chapter[1].id].sort();
          check(`[${label}] a chapter with scores offers a reset`, !!btn,
                'no reset control rendered after recording a score');
          check(`[${label}] the reset names exactly the scored decks`,
                JSON.stringify(listed) === JSON.stringify(expected),
                `listed ${listed.join(', ')} — expected ${expected.join(', ')}`);

          /* two clicks: the first arms, only the second clears */
          const fake = { dataset: { ids: listed.join(' ') }, textContent: '',
                         removeAttribute(){ delete this.dataset.armed; } };
          resetScores(fake);
          check(`[${label}] one click only arms the reset`,
                !!loadP()[expected[0]], 'a single click already erased the score');
          resetScores(fake);
          const after = loadP();
          check(`[${label}] the second click clears the chapter`,
                expected.every(id => !after[id]),
                expected.filter(id => after[id]).join(', ') + ' survived');
          check(`[${label}] a reset leaves other decks alone`,
                !outside || !!after[outside.id], `${outside && outside.id} was cleared too`);
        }

        saveP(snapshot);
        go('home');
      }

      /* Every deck in a grouped course must carry a group, or it silently lands
         in the catch-all "N more decks" chip nobody intended. Pinned guides are
         exempt because they sit above the chapters entirely, and standing
         references because they now have a named chip of their own — neither can
         fall into the catch-all this is watching for. */
      const courses = [...new Set(grouped.map(d => d.course))];
      const ungrouped = DECKS.filter(d =>
        courses.includes(d.course) && !pin(d) && !std(d) && !d.group);
      check(`[${label}] no deck is left out of its course's grouping`,
            !ungrouped.length, ungrouped.map(d => d.id).join(', '));
    }

    /* The chapter being worked on now is simply on screen. Read it out of the
       rendered markup, since a `current` flag that never reaches the page would
       look right in the deck file and change nothing for the reader. */
    /* Only the term on screen can be checked against the page; a current deck
       in another term is correctly absent from it. */
    const currentDecks = DECKS.filter(d => d.current && (Number(d.termNo) || 1) === homeTerm);
    if (currentDecks.length) {
      const groupsWithCurrent = [...new Set(currentDecks.map(d => d.group))];
      check(`[${label}] every current deck declares a group`,
            groupsWithCurrent.every(Boolean),
            currentDecks.filter(d => !d.group).map(d => d.id).join(', '));
      /* Not merely "its panel happens to be open" — a current deck must not be
         inside a panel at all, or one stray click would put away the chapter
         being studied. */
      const stowedNow = currentDecks.filter(d =>
        insidePanels.includes(tagOf(d))).map(d => d.title);
      check(`[${label}] no current deck is filed under a chip`, !stowedNow.length,
            stowedNow.join(', '));

      /* Every current deck must be visible without a click. Being on the page
         at all IS the signal now: there is no "current" label any more, because
         a chapter that stops being current folds into a chip or moves to the
         drawer, so the label sat on everything and separated nothing. */
      const panes = panelsOf(openHtml);
      let hidden = '';
      for (const d of currentDecks) {
        const tag = tagOf(d);
        const inPane = panes.find(p => p.includes(tag));
        if (inPane && /^[^>]*\shidden>/.test(inPane) && !hidden)
          hidden = `${d.title} sits in a hidden panel`;
      }
      check(`[${label}] every current deck is visible without a click`, !hidden, hidden);
      /* and the label stays gone. It was removed deliberately; this is here so
         it cannot drift back in without the decision being revisited. */
      check(`[${label}] nothing on the page labels itself current`,
            !/class="badge now"|<span class="now">/.test(openHtml),
            'a current marker is being rendered again');

      /* Two deck grids can now render back to back, with no heading or fold
         between them to space them apart. Where that happens the stylesheet has
         to separate them, or the two rows of cards touch. Only assert the rule
         when the markup actually produces the situation. */
      const adjacent = /<\/button><\/div>\s*<div class="decks">/.test(openHtml);
      if (adjacent)
        check(`[${label}] adjacent deck grids are spaced apart`,
              /\.decks\s*\+\s*\.decks\s*\{[^}]*margin/.test(srcCss),
              'two grids render back to back with no rule separating them');
      /* The marker used to breathe, and four checks here guarded the animation.
         They went with it. The colour it used, --now, is still live on the
         progress bar and the next button, so the variable stays. */
      check(`[${label}] no dead breathing animation is left behind`,
            !/nowbreathe/.test(srcCss), '@keyframes nowbreathe outlived the marker');
      /* Anything that moves forever must be switchable off. The old version of
         this named .badge.now, so it died with the marker and took the
         guarantee with it. This asks the general question instead: every
         selector carrying an infinite animation has to be reachable from a
         reduced-motion block, whatever animates next. */
      const motionOff = [...srcCss.matchAll(
        /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?)\n  \}/g)]
        .map(m => m[1]).join('\n');
      const forever = [...srcCss.matchAll(/^\s*([^@{}\n][^{}\n]*)\{[^{}]*animation:[^;}]*\binfinite\b/gm)]
        .map(m => m[1].trim());
      /* a selector counts as covered when any of its parts is switched off */
      const parts = s => s.split(',').map(x => x.trim().split(/[\s>]+/).pop());
      const loose = forever.filter(sel =>
        !parts(sel).some(p => p && motionOff.includes(p)));
      check(`[${label}] every endless animation can be switched off`,
            !loose.length,
            loose.length ? `${loose.join(' / ')} keep moving under reduced motion`
                         : `${forever.length} checked`);
    }
  }

  /* Study-guide decks are marked so they stand out — that is the material being
     tested. Read the rendered markup: a flag in the data that never reaches a
     class attribute would look right in the deck file and show nothing. The
     badge matters as much as the border, because a 1px colour difference is
     invisible to a colour-blind reader and this app is shared. */
  go('home');
  {
    const html = s.__app.innerHTML;
    const marked = DECKS.filter(d => d.exam);
    check(`[${label}] some decks are flagged as study-guide material`, marked.length > 0);
    const cards = [...html.matchAll(/<button class="deck ([^"]*)" onclick="go\('deck','([^']+)'\)"/g)]
      .map(m => ({ cls: m[1], id: m[2] }));
    /* The amber border means "the professor handed this out", so it tracks
       `exam`, not pinning. A reference deck leads its course the same way but
       must never claim that provenance. */
    let wrong = '', mislabelled = '';
    for (const c of cards) {
      const deck = byId.get(c.id);
      if (!deck) continue;
      const styled = /\bexam\b/.test(c.cls);
      const wants = !!deck.exam && !deck.retired;
      if (wants !== styled && !wrong)
        wrong = `"${deck.title}" ${wants ? 'should carry the exam border but renders unstyled'
                                      : 'renders with the exam border but should not'}`;
      if (deck.reference && styled && !mislabelled)
        mislabelled = `"${deck.title}" is a reference deck wearing the study-guide border`;
    }
    check(`[${label}] only a live study guide renders with the exam border`, !wrong, wrong);
    check(`[${label}] a reference deck never wears the study-guide border`, !mislabelled, mislabelled);

    /* And it has to actually say so, for the same reason the study-guide badge
       exists: a border colour alone is invisible to a colour-blind reader. */
    {
      const refs = DECKS.filter(d => d.reference);
      check(`[${label}] the course carries a standing reference`, refs.length > 0);
      const badged = [...html.matchAll(/onclick="go\('deck','([^']+)'\)">([\s\S]*?)<\/button>/g)]
        .filter(m => /badge ref">Reference/.test(m[2]))
        .map(m => m[1]);
      const missing = refs.filter(d => !badged.includes(d.id)).map(d => d.title);
      check(`[${label}] every reference deck renders its Reference badge`,
            !missing.length, missing.join(', '));
      /* A reference no longer leads its course — it is looked up rather than
         worked through, so it waits behind a chip. Two things have to hold, and
         the second is the one that would rot quietly: it must be REACHABLE.
         A deck that is neither pinned nor inside a panel has fallen off the
         page altogether, which no other check here would notice. */
      const stillPinned = refs.filter(d => pin(d)).map(d => d.title);
      check(`[${label}] a reference deck does not lead its course`, !stillPinned.length,
            stillPinned.join(', '));
      const panes = html.split('<div class="pastwrap"').slice(1)
        .map(p => p.split('class="coursehead"')[0]);
      const unreachable = refs.filter(d => !panes.some(p => p.includes(tagOf(d)))).map(d => d.title);
      check(`[${label}] every reference deck sits behind a chip`, !unreachable.length,
            unreachable.join(', '));
      /* And the chip says what it is, rather than "3 more decks" — which is what
         they would fall into if the reference panel were ever dropped. */
      const refChip = /data-key="[^"]*\/reference"[^>]*>Reference</.test(html);
      check(`[${label}] the reference chip is labelled Reference`, refChip);
    }

    /* The reference is generated from the chapter decks. Re-derive which parts
       those chapters teach and make sure the reference holds exactly them —
       no more, no fewer, each in the right deck. A part added to Chapter 5 and
       not regenerated into the reference is the silent failure this catches. */
    {
      const isPart = t => /^-|-$|\//.test(t);
      const kindOf = p => p.startsWith('-') ? 'suffix' : p.endsWith('-') ? 'prefix' : 'root';
      const refDecks = DECKS.filter(d => d.reference);
      const course = refDecks.length ? refDecks[0].course : null;
      if (course) {
        const taught = new Map();
        for (const d of DECKS) {
          if (d.course !== course || d.reference) continue;
          for (const card of d.cards) {
            if (card.fact || !isPart(card.term)) continue;
            for (const p of card.term.split(',').map(x => x.trim()).filter(Boolean))
              taught.set(p, kindOf(p));
          }
        }
        const held = new Map();
        let dupe = '';
        for (const d of refDecks) {
          const kind = /prefix/.test(d.id) ? 'prefix' : /suffix/.test(d.id) ? 'suffix' : 'root';
          for (const card of d.cards) {
            if (held.has(card.term) && !dupe) dupe = card.term;
            held.set(card.term, kind);
          }
        }
        const missing = [...taught.keys()].filter(p => !held.has(p));
        const extra   = [...held.keys()].filter(p => !taught.has(p));
        const misfiled = [...taught].filter(([p, k]) => held.has(p) && held.get(p) !== k)
                                    .map(([p, k]) => `${p} should be a ${k}`);
        check(`[${label}] every word part taught reaches the reference`,
              !missing.length, missing.join(', '));
        check(`[${label}] the reference invents no parts of its own`,
              !extra.length, extra.join(', '));
        check(`[${label}] each part sits in the right reference deck`,
              !misfiled.length, misfiled.join(', '));
        check(`[${label}] no part is listed twice across the reference`, !dupe, dupe);
        check(`[${label}] the reference is not trivially empty`, taught.size > 50,
              `only ${taught.size} parts found`);
      }
    }

    /* A deck-level note exists so a deck can qualify itself — the anatomy study
       guide is pinned as the tested set but is explicitly not the whole of it.
       A note that never reaches the markup would look right in the deck file and
       show nothing, so read the rendered deck screen. */
    {
      const noted = DECKS.filter(d => d.note);
      check(`[${label}] some deck carries a deck-level note`, noted.length > 0);
      let missing = '', addressed = '';
      for (const d of noted) {
        go('deck', d.id);
        const html = s.__app.innerHTML;
        if (!html.includes('decknote') && !missing) missing = d.title;
        const frag = d.note.slice(0, 40).replace(/&/g, '&amp;');
        if (!html.includes(frag) && !missing) missing = d.title + ' (text absent)';
        if (/your/i.test(d.note) && !addressed) addressed = d.title;
      }
      go('home');
      check(`[${label}] a deck note reaches the rendered deck screen`, !missing, missing);
      check(`[${label}] a deck note does not address one reader`, !addressed, addressed);
    }

    /* The tag, unlike the border, never goes away. A retired guide is still the
       instructor's study guide rather than a deck of notes worked up into one,
       and that distinction is the reason to keep the label after the chapter is
       behind us — the border is about what to study now, the tag about what a
       deck IS. Matching "badge exam" loosely covers the muted variant too. */
    /* A live guide wears the tag on its card; a retired one wears it in the
       archive. Both are words rather than colour, which is the point — a
       border alone would not reach a colour-blind reader.

       Count only the guides of the term on screen. The page renders one term,
       so counting every live guide in the file made a guide added to any other
       term look like a missing label. */
    const live = marked.filter(d => !d.retired && (Number(d.termNo) || 1) === homeTerm);
    check(`[${label}] every live study guide keeps a readable label`,
          (html.match(/class="badge exam[^"]*">Study guide</g) || []).length === live.length,
          'colour alone would not reach a colour-blind reader');
    const past = DECKS.filter(d => d.exam && d.retired);
    let tagged = 0;
    for (const c of new Set(past.map(d => d.course)))
      tagged += (archiveOf(c).match(/class="dflag">Study guide</g) || []).length;
    check(`[${label}] a retired guide is still labelled in the archive`,
          tagged === past.length,
          `${tagged} of ${past.length} retired guide(s) carry the tag`);
  }


  /* ---- DOSAGE -----------------------------------------------------------

     The deck stores no answers, only the order and the label, so these checks
     recompute every figure with arithmetic written here. Comparing the engine
     to itself would pass no matter what it did.

     Beyond the arithmetic there are three behaviours worth pinning down,
     because each is a decision rather than a calculation: the conversion stage
     appears exactly when a conversion is needed and never as busywork; a
     reader may work in whatever unit they like so long as D and H agree; and
     putting H on top is simply wrong, with no hint offered. */
  {
    const SCALE = { g: 1000, mg: 1, mcg: 0.001 };
    const sc = u => SCALE[u] || 1;
    const rnd = (x, n) => { const f = Math.pow(10, n); return Math.round(x * f + 1e-9) / f; };
    const stagesOf = vm.runInContext('doseStages', s);
    const judgeOf = vm.runInContext('doseJudge', s);
    const textOf = vm.runInContext('doseText', s);

    for (const d of DECKS.filter(x => (x.dose || []).length)) {
      const wrong = [], unsound = [], mute = [], staging = [], units = [];
      for (const p of d.dose) {
        const o = p.order, st = p.stock;
        if ((!!SCALE[o.unit]) !== (!!SCALE[st.unit]) || (!SCALE[o.unit] && o.unit !== st.unit))
          unsound.push(`${p.drug}: cannot fill ${o.unit} from ${st.unit}`);
        if (o.perKg && p.weightLb == null && p.weightKg == null)
          unsound.push(`${p.drug}: per-kilogram order with no weight`);
        if (o.perDay && !o.doses) unsound.push(`${p.drug}: per-day order with no dose count`);

        const kg = p.weightLb != null ? rnd(p.weightLb / 2.2, 1) : p.weightKg;
        let D = o.perKg ? kg * o.amount : o.amount;
        if (o.perDay) D /= o.doses;
        const want = rnd((D * sc(o.unit)) / (st.amount * sc(st.unit)) * st.per,
                         p.round == null ? 2 : p.round);

        const plan = stagesOf(p);
        if (Math.abs(plan.answer - want) > 1e-9)
          wrong.push(`${p.drug}: engine ${plan.answer}, expected ${want} ${st.form}`);
        if (!(plan.answer > 0)) wrong.push(`${p.drug}: ${plan.answer} is not a dose`);

        /* stage 1 shows up when, and only when, something is out of line */
        const needs = p.weightLb != null || (o.unit !== st.unit);
        const has = plan.stages[0].kind === 'convert';
        if (has !== needs)
          staging.push(`${p.drug}: convert stage ${has ? "shown" : "hidden"}, needed ${needs}`);
        const last = plan.stages[plan.stages.length - 1];
        if (last.kind !== 'solve') staging.push(`${p.drug}: does not end on the answer`);
        for (const g of plan.stages){
          if (!g.prompts.length) staging.push(`${p.drug}: empty ${g.kind} stage`);
          for (const pr of g.prompts){
            if (!Number.isFinite(pr.val)) wrong.push(`${p.drug}/${pr.key}: ${pr.val}`);
            if (!pr.unit) wrong.push(`${p.drug}/${pr.key}: no unit`);
          }
        }

        /* every prompt has to accept the value the engine itself would show */
        for (const g of plan.stages){
          const fill = {};
          for (const pr of g.prompts){ fill[pr.key + '_n'] = String(pr.val); fill[pr.key + '_u'] = pr.unit; }
          const v = judgeOf(g, fill);
          for (const pr of g.prompts)
            if (!v[pr.key]) wrong.push(`${p.drug}/${g.kind}/${pr.key}: rejects its own answer ${pr.val} ${pr.unit}`);
        }

        /* the equation: any unit, so long as D and H are the same one */
        const eq = plan.stages.find(g => g.kind === 'equation');
        const dP = eq.prompts.find(x => x.slot === 'top');
        const hP = eq.prompts.find(x => x.slot === 'bottom');
        const qP = eq.prompts.find(x => x.slot === 'times');
        if (SCALE[dP.unit]){
          /* worked entirely in grams, which is unusual but not wrong */
          const g2 = { d_n: String(dP.val * sc(dP.unit) / 1000), d_u: "g",
                       h_n: String(hP.val * sc(hP.unit) / 1000), h_u: "g",
                       q_n: String(qP.val), q_u: qP.unit };
          const okG = judgeOf(eq, g2);
          if (!okG.d || !okG.h) units.push(`${p.drug}: refuses a correct answer worked in grams`);

          /* the one thing that must never pass: D and H in different units */
          const mixed = { d_n: String(dP.val), d_u: dP.unit,
                          h_n: String(hP.val * sc(hP.unit) / 1000), h_u: "g",
                          q_n: String(qP.val), q_u: qP.unit };
          const bad = judgeOf(eq, mixed);
          if (bad.d || bad.h) units.push(`${p.drug}: accepts D and H in different units`);
        }

        /* swapping D and H is wrong, and is not softened into a hint */
        if (Math.abs(dP.val - hP.val) > 1e-9){
          const sw = judgeOf(eq, { d_n: String(hP.val), d_u: hP.unit,
                                   h_n: String(dP.val), h_u: dP.unit,
                                   q_n: String(qP.val), q_u: qP.unit });
          if (sw.d || sw.h) units.push(`${p.drug}: accepts H over D`);
        }

        const t = textOf(p);
        if (!t.includes(p.drug) || /undefined|NaN/.test(t)) mute.push(`${p.drug}: ${t}`);
      }
      check(`[${label}] ${d.id} every dose matches independent arithmetic`,
            !wrong.length, wrong.join('\n      '));
      check(`[${label}] ${d.id} every order can actually be filled`,
            !unsound.length, unsound.join('\n      '));
      check(`[${label}] ${d.id} stages appear only where they are needed`,
            !staging.length, staging.join('\n      '));
      check(`[${label}] ${d.id} judges units as quantities, not spellings`,
            !units.length, units.join('\n      '));
      check(`[${label}] ${d.id} every problem reads as a sentence`,
            !mute.length, mute.join('\n      '));

      /* a full run, every stage answered correctly, must reach the results
         screen — the mode is a state machine and can strand itself */
      go('run', d.id, 'dose');
      const steps = $('session.total');
      let guard = 0;
      while (guard++ < 500) {
        const pi = $('session.pi');
        if (pi >= $('session.order.length')) break;
        const gi = $('session.gi');
        if (gi >= $(`session.plan[${pi}].stages.length`)) {
          vm.runInContext('nextDoseProblem()', s); continue;
        }
        vm.runInContext(`(function(){ var g = session.plan[${pi}].stages[${gi}];
          session.fields = {};
          for (var i = 0; i < g.prompts.length; i++){ var pr = g.prompts[i];
            session.fields[pr.key + '_n'] = String(pr.val);
            session.fields[pr.key + '_u'] = pr.unit; } })()`, s);
        vm.runInContext('checkDose()', s);
        vm.runInContext('nextDoseStage()', s);
      }
      check(`[${label}] ${d.id} a perfect run finishes`,
            $('session.pi') >= $('session.order.length') && $('session.wrong') === 0,
            `stopped at problem ${$('session.pi')} with ${$('session.wrong')} missed`);
      check(`[${label}] ${d.id} a perfect run scores every prompt`,
            $('session.right') === steps, `${$('session.right')} of ${steps}`);
    }
  }
  /* A flow chart deck holds one tree and generates every prompt from it, so
     there is no second copy to compare against. These checks are about the
     walk instead: a route has to run the way blood runs, both ends have to be
     named, the decoys have to be off the route, and a clean run has to finish.
     The direction matters most — the chart is written from the heart outward
     either way, so the venous deck is correct only if the walk comes back up
     the branch, and a reversal that quietly stopped happening would teach the
     circulation backwards while every other check still passed. */
  {
    const trailsOf = vm.runInContext('flowTrails', s);
    const routesOf = vm.runInContext('flowRoutes', s);
    const nodesOf  = vm.runInContext('flowNodes', s);
    const orderOf  = vm.runInContext('routeOrder', s);
    const endsOf   = vm.runInContext('routeEnds', s);
    const roundOf  = vm.runInContext('newRound', s);
    const decoys   = vm.runInContext('DECOYS', s);
    const SRC = /\b(chapter|textbook|powerpoint|slide|canvas|the book|this deck|study guide|lecture)\b/i;

    for (const d of DECKS.filter(x => x.flow)) {
      const vessels = nodesOf(d);
      const names = vessels.map(v => v.n);
      const dupes = [...new Set(names.filter((n, i) => names.indexOf(n) !== i))];
      check(`[${label}] ${d.id} names every vessel once`, !dupes.length,
            `a repeated name makes two different routes look like one: ${dupes.join(', ')}`);
      check(`[${label}] ${d.id} starts outside its own tree`,
            !!d.flow.start && !names.includes(d.flow.start), `start is ${d.flow.start}`);
      check(`[${label}] ${d.id} declares which way blood runs`,
            d.flow.dir === 'in' || d.flow.dir === 'out', `dir is ${d.flow.dir}`);

      const sourced = vessels.filter(v => SRC.test(v.n + ' ' + (v.d || ''))).map(v => v.n);
      check(`[${label}] ${d.id} no vessel cites a source`, !sourced.length, sourced.join(', '));
      const bare = vessels.filter(v => !v.d || String(v.d).trim().split(/\s+/).length < 2).map(v => v.n);
      check(`[${label}] ${d.id} every vessel says what it is or what it feeds`,
            !bare.length, bare.join(', '));

      const routes = routesOf(d);
      check(`[${label}] ${d.id} offers enough routes to trace`, routes.length >= 6,
            `${routes.length} routes of ${trailsOf(d).length} vessels`);

      const wrongWay = [], badEnds = [], leaky = [];
      for (const t of routes) {
        const target = t[t.length - 1].n;
        const spine = t.slice(0, -1).map(v => v.n);
        const want = d.flow.dir === 'in' ? spine.slice().reverse() : spine;
        const got = orderOf(d, t);
        if (JSON.stringify(got) !== JSON.stringify(want))
          wrongWay.push(`${target}: ${got.join(' → ')}`);

        const e = endsOf(d, t);
        const ends = d.flow.dir === 'in' ? e.from === target && e.to === d.flow.start
                                         : e.from === d.flow.start && e.to === target;
        if (!ends) badEnds.push(`${target}: ${e.from} → ${e.to}`);

        /* the pool is the route plus decoys, and a decoy is never the answer */
        for (let n = 0; n < 5; n++) {
          const r = roundOf(d, t);
          const extra = r.pool.filter(x => !r.order.includes(x));
          if (extra.includes(target)) leaky.push(`${target}: offered as its own decoy`);
          if (extra.length !== decoys) leaky.push(`${target}: ${extra.length} decoys, expected ${decoys}`);
          if (r.pool.length !== r.order.length + extra.length)
            leaky.push(`${target}: pool does not add up`);
        }
      }
      check(`[${label}] ${d.id} every route runs the way blood does`,
            !wrongWay.length, wrongWay.join('\n      '));
      check(`[${label}] ${d.id} every route names both of its ends`,
            !badEnds.length, badEnds.join('\n      '));
      check(`[${label}] ${d.id} no decoy sits on the route it decoys`,
            !leaky.length, [...new Set(leaky)].join('\n      '));

      /* a clean run, always taking the right vessel, must reach the score */
      go('run', d.id, 'path');
      const ran = $('session.routes.length');
      let guard = 0;
      while (guard++ < 400 && !$('session.round === null')) {
        if ($('session.round.done')) { vm.runInContext('nextRoute()', s); continue; }
        vm.runInContext(`placeVessel(session.round.pool.indexOf(
          session.round.order[session.round.placed.length]))`, s);
      }
      check(`[${label}] ${d.id} a clean run finishes`, $('session.round === null'),
            `stopped after ${guard} moves`);
      check(`[${label}] ${d.id} a clean run takes no misses`, $('session.misses') === 0,
            `${$('session.misses')} misses over ${ran} routes`);
      check(`[${label}] ${d.id} a run traces more than one route`, ran > 1, `${ran} routes`);

      /* the chart itself has to be readable, not just quizzable */
      go('run', d.id, 'browse');
      const chart = s.__app.innerHTML;
      const absent = names.filter(n => !chart.includes(esc(n)));
      check(`[${label}] ${d.id} the chart shows every vessel`, !absent.length,
            absent.slice(0, 5).join(', '));
      check(`[${label}] ${d.id} the chart shows the heart end`,
            chart.includes(esc(d.flow.start)));

      /* ── the chart drawn as a chart ──────────────────────────────────────
         One vessel becoming the next runs straight down the page; everything
         thrown off it hangs to the side. The old nested list said the same
         thing but gave a fork and a continuation the same shape, which is the
         part that made it unreadable. */
      const chartOf = vm.runInContext('flowChart', s);
      const drawn = [...chartOf(d).matchAll(
        /<div class="crow" style="padding-left:(\d+)ch;text-indent:-(\d+)ch">([\s\S]*?)<\/div>/g)];
      const text = drawn.map(m => m[3]);
      const arrow = d.flow.dir === 'in' ? '↑' : '↓';
      const strip = l => l.replace(/<[^>]+>/g, '');
      const rows = text.filter(l => !strip(l).trim().startsWith(arrow));

      /* every row hangs by its own depth, or a wrapped line would fall back
         to the margin and lose which branch it belongs to */
      check(`[${label}] ${d.id} every row carries a hanging indent`,
            drawn.length > 0 && drawn.every(m => m[1] === m[2]),
            'a row would wrap back to the margin');
      /* and nothing is wide enough to need a sideways scroll on a laptop */
      const widest = Math.max(...text.map(l => strip(l).length));
      check(`[${label}] ${d.id} no row is absurdly wide`, widest <= 110,
            `the longest row is ${widest} characters`);
      const named = rows.map(l => strip(l)
        .replace(/^[\s│]*(?:├──|└──)?\s*/, '')
        .split(' — ')[0].trim());

      /* every vessel exactly once: a chart that repeats a branch or drops one
         is worse than no chart, because it reads as authoritative */
      const want = [d.flow.start].concat(names).sort();
      check(`[${label}] ${d.id} the chart names every vessel exactly once`,
            JSON.stringify(named.slice().sort()) === JSON.stringify(want),
            `chart has ${named.length} rows for ${want.length} vessels`);

      /* nothing but box-drawing characters and the one arrow decorate it */
      const stray = text.join('\n').replace(/<[^>]+>/g, '')
        .replace(new RegExp('[\\w\\s,.()/\'’—│├└─' + arrow + '-]', 'g'), '');
      check(`[${label}] ${d.id} the chart draws with box characters only`, !stray,
            `stray characters: ${stray}`);

      /* a vessel may continue as exactly one other vessel */
      let twoSpines = '';
      const everyNode = [{ to: d.flow.tree }].concat(nodesOf(d));
      for (const n of everyNode) {
        const conts = (n.to || []).filter(k => k.cont);
        if (conts.length > 1 && !twoSpines)
          twoSpines = `${n.n || d.flow.start} continues as ${conts.map(c => c.n).join(' and ')}`;
      }
      check(`[${label}] ${d.id} no vessel continues as two`, !twoSpines, twoSpines);

      /* the straight arrows and the spine agree: one arrow per continuation */
      const arrows = text.filter(l => strip(l).trim().startsWith(arrow)).length;
      const conts = nodesOf(d).filter(n => n.cont).length;
      check(`[${label}] ${d.id} one arrow for each continuation`, arrows === conts,
            `${arrows} arrows, ${conts} marked continuations`);

      /* territories have to fit a line and must not just repeat the name */
      let badTer = '';
      for (const n of nodesOf(d)) {
        if (!n.t) continue;
        if (n.t.length > 52) badTer = `${n.n}: "${n.t}" is ${n.t.length} characters`;
        else if (n.t.toLowerCase() === n.n.toLowerCase()) badTer = `${n.n} repeats itself`;
      }
      check(`[${label}] ${d.id} every territory fits on its line`, !badTer, badTer);

      /* ── what the accent colour means ────────────────────────────────────
         One thing, in every mode: a vessel the chart branches off from. It
         used to mark the spine instead, which told you which vessel runs down
         the middle of the page rather than which ones are the turns, and it
         left the venous chart — which has no spine — with no landmarks at all. */
      const majorOf = vm.runInContext('flowMajor', s);
      const lit = [...chartOf(d).matchAll(/<b>([^<]*)<\/b>/g)].map(m => m[1]).sort();
      const wantLit = [d.flow.start].concat(nodesOf(d).filter(majorOf).map(n => n.n))
        .map(esc).sort();
      check(`[${label}] ${d.id} the accent marks every vessel branched off from`,
            JSON.stringify(lit) === JSON.stringify(wantLit),
            `${lit.length} marked, ${wantLit.length} branch points`);
      check(`[${label}] ${d.id} and marks no twig`,
            nodesOf(d).filter(n => !(n.to || []).length)
              .every(n => !lit.includes(esc(n.n))),
            'a vessel nothing comes off is coloured like a landmark');

      /* Browse opens on the chart, and the annotated tree is still reachable */
      go('run', d.id, 'browse');
      check(`[${label}] ${d.id} browse opens on the chart`,
            s.__app.innerHTML.includes('<pre class="chart">'), 'no chart block rendered');
      s.chartView(true);
      check(`[${label}] ${d.id} and switches to what each vessel feeds`,
            s.__app.innerHTML.includes('class="flowtree"')
            && !s.__app.innerHTML.includes('<pre class="chart">'),
            'the switch did not change the view');
      s.chartView(false);

      /* and the chart comes before the drill on the deck page, because reading
         it is what you do first */
      go('deck', d.id);
      const page = s.__app.innerHTML;
      check(`[${label}] ${d.id} the chart leads the deck page`,
            page.indexOf('The Whole Chart') >= 0
            && page.indexOf('The Whole Chart') < page.indexOf('Trace the Path'),
            'the drill is listed first');


      /* ── the two chart drills ────────────────────────────────────────────
         Both blank the same vessels: the ones that go on to branch, plus the
         ones told apart only by their side. Build hands you the names, Fill
         does not, which is the whole difference between them. */
      const progressOf = id => $('load')()[id];
      const blanksOf = vm.runInContext('flowBlanks', s);
      const keyOf = vm.runInContext('vesselKey', s);
      const blanks = blanksOf(d);

      check(`[${label}] ${d.id} blanks the vessels the chart turns on`,
            blanks.length >= 15 && blanks.length < names.length,
            `${blanks.length} blanks out of ${names.length} vessels`);
      check(`[${label}] ${d.id} every branching vessel is a blank`,
            nodesOf(d).filter(n => (n.to || []).length).every(n => blanks.includes(n)),
            'a vessel that branches was left printed');
      check(`[${label}] ${d.id} the right and left pairs are blanks`,
            nodesOf(d).filter(n => /^(right|left)\b/i.test(n.n)).every(n => blanks.includes(n)),
            'a sided vessel was left printed');
      check(`[${label}] ${d.id} every twig marked ask is a blank`,
            nodesOf(d).filter(n => n.ask).every(n => blanks.includes(n)),
            'a twig the deck asks for was left printed');

      /* The carotids and the jugulars have to lead somewhere. Their branches
         are twigs, so the drills printed them and asked only which vessel the
         aorta turns into next — never which one feeds the tongue or the orbit,
         which is half of what a head and neck chart is for. */
      const headVessels = nodesOf(d).filter(n => /carotid|jugular/i.test(n.n));
      const headAndBranches = headVessels.concat(...headVessels.map(n => n.to || []));
      check(`[${label}] ${d.id} the head and neck vessels are all blanks`,
            headAndBranches.length >= 2 && headAndBranches.every(n => blanks.includes(n)),
            headAndBranches.filter(n => !blanks.includes(n)).map(n => n.n).join(', '));

      /* two blanks that take the same typed answer would make one unanswerable */
      const bySeen = new Map(); let keyClash = '';
      for (const n of blanks) {
        const k = keyOf(n.n);
        if (bySeen.has(k) && !keyClash) keyClash = `${bySeen.get(k)} and ${n.n} both answer to "${k}"`;
        bySeen.set(k, n.n);
      }
      check(`[${label}] ${d.id} no two blanks take the same answer`, !keyClash, keyClash);

      /* ---- Build the Chart: a gap for each name, and a name for each gap ---- */
      go('run', d.id, 'build');
      const slots = (s.__app.innerHTML.match(/class="cdrop[^"]*" data-slot="\d+"/g) || []).length;
      const chips = (s.__app.innerHTML.match(/class="lchip[^"]*" data-chip=/g) || []).length;
      check(`[${label}] ${d.id} build shows one gap per blank`, slots === blanks.length,
            `${slots} gaps for ${blanks.length} blanks`);
      check(`[${label}] ${d.id} build banks one name per gap`, chips === blanks.length,
            `${chips} names for ${blanks.length} gaps`);


      /* The bank sits beside the chart, not under it. A chart is taller than
         the screen, so a bank below it is one you cannot see while you work,
         and a drag cannot reach it because the page will not scroll itself. */
      check(`[${label}] ${d.id} the bank rides beside the chart`,
            s.__app.innerHTML.includes('class="chartwrap"')
            && s.__app.innerHTML.includes('class="lbank side"'),
            'the bank is still a block underneath');
      check(`[${label}] ${d.id} the bank says how many are left`,
            s.__app.innerHTML.includes(`>${blanks.length} left`),
            'no count on the bank');

      /* The bank reads alphabetically. Shuffled, finding a name among 27 is a
         search every time. Chart order is the one order that would hand over
         the answers, so it is the only one ruled out. */
      go('run', d.id, 'build');
      const banked = [...s.__app.innerHTML.matchAll(/class="lchip[^"]*" data-chip="([^"]*)"/g)]
        .map(m => m[1].replace(/&amp;/g, '&'));
      const az = banked.slice().sort((a, b) => a.localeCompare(b));
      check(`[${label}] ${d.id} the bank reads alphabetically`,
            JSON.stringify(banked) === JSON.stringify(az),
            `starts: ${banked.slice(0, 4).join(', ')}`);
      check(`[${label}] ${d.id} and is not the chart's own order`,
            JSON.stringify(banked) !== JSON.stringify(blanks.map(n => n.n)),
            'the bank hands over the chart order');
      check(`[${label}] ${d.id} the bank holds every blank once`,
            banked.length === blanks.length
            && new Set(banked).size === blanks.length
            && blanks.every(n => banked.includes(n.n)),
            `${banked.length} chips for ${blanks.length} blanks`);
      /* .lbank wraps by default, and a wrapping COLUMN with a capped height
         spills into further columns that run off the right edge — which is
         exactly the sideways scroll this bank shipped with once. One column,
         scrolled vertically, and nothing allowed to escape sideways. */
      const sideRule = (/.lbank.side{([^}]*)}/.exec(srcCss) || [])[1] || '';
      check(`[${label}] the bank is a single column`,
            /flex-wrap:s*nowrap/.test(sideRule) && /flex-direction:s*column/.test(sideRule),
            `.lbank.side reads: ${sideRule.replace(/s+/g, ' ').slice(0, 120)}`);
      check(`[${label}] and cannot scroll sideways`,
            /overflow-x:s*hidden/.test(sideRule),
            'overflow-y alone makes overflow-x compute to auto');
      /* .lbank centres its items. A COLUMN that centres content taller than
         itself pushes the overflow off both ends, and only the bottom end is
         reachable: scrollTop stops at 0, so the first names in the list sit
         above the box forever. It shipped that way — the bank opened on the
         C's with its scrollbar already at the top. */
      check(`[${label}] the bank starts its list at the top`,
            /justify-content:\s*flex-start/.test(sideRule),
            'centred overflow puts the top of the list out of reach of scrollTop 0');

      /* Two facts about one word, carried by two different things: the colour
         says where the vessel sits in the chart, the underline says you put it
         there. Colouring an answer green made it read as a third kind of
         vessel rather than as a filled gap. */
      const gotRule = (/\.chart \.got\{([^}]*)\}/.exec(srcCss) || [])[1] || '';
      const spineRule = (/\.chart \.got\.spine\{([^}]*)\}/.exec(srcCss) || [])[1] || '';
      check(`[${label}] an answered vessel is marked by an underline, not a colour`,
            /text-decoration-color:\s*var\(--good\)/.test(gotRule)
            && /color:\s*var\(--text\)/.test(gotRule),
            `.chart .got reads: ${gotRule.replace(/\s+/g, ' ').slice(0, 110)}`);
      check(`[${label}] and does not take the colour that means a landmark`,
            !/var\(--accent\)/.test(gotRule),
            'an answered vessel wears the accent, which says where a vessel sits');
      check(`[${label}] a vessel on the trunk keeps the accent once answered`,
            /color:\s*var\(--accent\)/.test(spineRule),
            `.chart .got.spine reads: ${spineRule.replace(/\s+/g, ' ').slice(0, 90)}`);
      /* and carries no underline. The accent already says what a trunk vessel
         is, and a rule under every row of the left margin reads as a second
         set of guide lines rather than as an answer. */
      check(`[${label}] and the underline is for the branches only`,
            /text-decoration:\s*none/.test(spineRule),
            'the trunk is underlined as well as accented');

      /* and a gap can be chosen first, which is what makes the drag optional */
      check(`[${label}] ${d.id} nothing is lit before a gap is chosen`,
            !/cdrop[^"]*armed/.test(s.__app.innerHTML), 'a gap is lit at rest');
      $('session.aimed = 4');
      s.render();
      check(`[${label}] ${d.id} choosing a gap lights exactly that one`,
            (s.__app.innerHTML.match(/cdrop[^"]*armed/g) || []).length === 1,
            'the wrong number of gaps lit');
      check(`[${label}] ${d.id} and the bank says it is waiting`,
            s.__app.innerHTML.includes('tap one for the lit gap'), 'the bank gave no prompt');

      /* ── the bank on a touch screen ───────────────────────────────────────
         Three things broke on a phone at once: the default was prevented on
         the way down, which kills a tap; the drag threshold was 5px, so
         ordinary finger drift started a phantom drag that ended over the word
         rather than a gap and did nothing; and touch-action:none meant a swipe
         starting on a word dragged it instead of scrolling the bank. */
      const sideChip = (/\.lbank\.side \.lchip\{([^}]*)\}/.exec(srcCss) || [])[1] || '';
      check(`[${label}] a word can be swiped past, not just dragged`,
            /touch-action:\s*pan-y/.test(sideChip),
            `.lbank.side .lchip reads: ${sideChip.replace(/\s+/g, ' ').slice(0, 90)}`);
      const wire = (/function wireChart\(d\)\{[\s\S]*?\n\}/.exec(srcCss) || [''])[0];
      check(`[${label}] a mostly vertical pull is a scroll, not a drag`,
            /dy > dx/.test(wire), 'nothing distinguishes a scroll from a drag');
      check(`[${label}] the drag threshold is past finger drift`,
            /Math\.hypot\(dx, dy\) < 1[0-9]/.test(wire),
            'a few pixels of drift would still start a drag');
      check(`[${label}] a gesture the browser takes is cleaned up`,
            /pointercancel/.test(wire), 'no pointercancel handler');
      check(`[${label}] the tap is not killed on the way down`,
            !/addEventListener\('pointerdown', e => \{\s*e\.preventDefault\(\);/.test(wire),
            'preventDefault on pointerdown kills taps and scrolling');

      /* A tap has to be a click. On a real touchscreen the browser cancels the
         pointer as soon as it claims the gesture for a scroll, so the pointerup
         the tap logic waited for never arrived: tapping a word did nothing on a
         phone while working perfectly with a mouse, and the words carried no
         click listener at all. */
      check(`[${label}] a word in the bank is clickable`,
            /chip\.addEventListener\('click'/.test(wire),
            'the only way to tap a word is a reconstructed pointer sequence');
      check(`[${label}] a press that never moved is left to the click`,
            /if \(!moved\) return;/.test(wire),
            'pointerup also handles taps, so a tap would place twice');
      check(`[${label}] the click trailing a drag is ignored`,
            /dragEndedAt/.test(wire),
            'a completed drag would place again on its trailing click');
      /* Answering rebuilds the page, so the bank is a new element every time
         and opens at the top. It shipped that way: with forty-odd names, the
         reader scrolled back down to where they were after every answer. */
      check(`[${label}] the bank keeps its place across a placement`,
            /bank\.scrollTop = session\.bankTop/.test(wire)
            && /addEventListener\('scroll'/.test(wire),
            'the bank scrolls back to the top on every answer');

      /* a name in hand must not light all 27 gaps: it says nothing about where
         that one goes, and on a phone it reads as the chart having answered */
      go('run', d.id, 'build');
      $(`session.picked = ${JSON.stringify(blanks[2].n)}`);
      s.render();
      check(`[${label}] ${d.id} a name in hand lights no gaps`,
            !/cdrop[^"]*armed/.test(s.__app.innerHTML),
            'every gap lit up at once');
      check(`[${label}] ${d.id} and the bank names what is held`,
            s.__app.innerHTML.includes(`tap a gap for ${blanks[2].n}`),
            'the bank does not say what is in hand');
      go('run', d.id, 'build');
      s.buildPlace(d, '4', blanks[4].n);
      check(`[${label}] ${d.id} a name fills the chosen gap and clears it`,
            !!$('session.placed[4]') && $('session.aimed') === null,
            `placed ${!!$('session.placed[4]')}, aim ${$('session.aimed')}`);
      /* A gap you filled has to read as yours, and a vessel on the trunk has
         to go on reading as the trunk. One class marks the answer, a second
         one on top of it marks the trunk, so both survive. */
      const marked = (html, n) =>
        new RegExp(`<span class="got(?: spine)?">${esc(n.n)}</span>`).test(html)
        && (!n.cont || html.includes(`<span class="got spine">${esc(n.n)}</span>`));
      check(`[${label}] ${d.id} a placed name reads as yours, not as the chart's`,
            marked(s.__app.innerHTML, blanks[4])
            && !s.__app.innerHTML.includes(`<b>${esc(blanks[4].n)}</b>`),
            'a placed vessel is not marked as answered');
      /* and the name-in-hand order still works */
      $(`session.picked = ${JSON.stringify(blanks[5].n)}`);
      s.buildPlace(d, '5', blanks[5].n);
      check(`[${label}] ${d.id} a name chosen first still drops into a gap`,
            !!$('session.placed[5]') && $('session.picked') === null,
            'the name-first order broke');
      check(`[${label}] ${d.id} a used name leaves the bank`,
            (s.__app.innerHTML.match(/class="lchip/g) || []).length === blanks.length - 2,
            'the bank did not shrink');
      go('run', d.id, 'build');       /* back to a clean board for the run below */
      /* a wrong drop marks the gap, keeps the answer back, and counts once */
      s.buildPlace(d, '0', blanks[1].n);
      s.buildPlace(d, '0', blanks[1].n);
      check(`[${label}] ${d.id} a wrong drop is recorded once`,
            $('session.missed.length') === 1 && $('session.score') === 0,
            `${$('session.missed.length')} misses, score ${$('session.score')}`);
      check(`[${label}] ${d.id} a wrong drop does not fill the gap`,
            !$('session.placed[0]'), 'the gap took the wrong vessel');

      /* and a clean finish from there scores everything but that one */
      for (let i = 0; i < blanks.length; i++) s.buildPlace(d, String(i), blanks[i].n);
      check(`[${label}] ${d.id} build completes and scores first tries only`,
            $('session.score') === blanks.length - 1,
            `scored ${$('session.score')} of ${blanks.length}`);
      check(`[${label}] ${d.id} build records a percentage`,
            (progressOf(d.id) || {}).buildBest === Math.round((blanks.length - 1) / blanks.length * 100),
            `recorded ${(progressOf(d.id) || {}).buildBest}`);

      /* It ends on the chart it just built, not on a list of mistakes. "You
         put the left coronary where the right coronary goes" cannot be acted
         on once the chart is gone, because it never says WHERE in the chart
         that was. The chart does, so the retries are marked in place. */
      const endScreen = s.__app.innerHTML;
      check(`[${label}] ${d.id} build ends on the finished chart`,
            endScreen.includes('<pre class="chart">')
            && endScreen.includes(esc(blanks[0].n))
            && !/Worth another look/.test(endScreen),
            'the build drill ends on a list of mistakes instead of the chart');
      check(`[${label}] ${d.id} and marks a second try where it happened`,
            endScreen.includes('class="miss"'),
            'nothing on the finished chart says which one took two goes');
      const missRule = (/\.chart \.miss\{([^}]*)\}/.exec(srcCss) || [])[1] || '';
      check(`[${label}] a second try is marked in the wrong-answer colour`,
            /text-decoration-color:\s*var\(--bad\)/.test(missRule),
            `.chart .miss reads: ${missRule.replace(/\s+/g, ' ').slice(0, 90)}`);

      /* ---- Fill in the Chart: typed, with the unit word optional ---- */
      go('run', d.id, 'fill');
      const boxes = (s.__app.innerHTML.match(/class="blank[^"]*" id="bl\d+"/g) || []).length;
      check(`[${label}] ${d.id} fill shows one box per blank`, boxes === blanks.length,
            `${boxes} boxes for ${blanks.length} blanks`);
      check(`[${label}] ${d.id} fill hands out no names`,
            !s.__app.innerHTML.includes('class="lchip'), 'the bank is showing in the typed drill');

      /* the chart already says whether it is an artery or a vein */
      const withUnit = blanks.find(n => /\s(arter(?:y|ies)|veins?)$/i.test(n.n));
      if (withUnit) {
        const i = blanks.indexOf(withUnit);
        const short = withUnit.n.replace(/\s+(arter(?:y|ies)|veins?)$/i, '');
        $(`session.typed[${i}] = ${JSON.stringify(short)}`);
        s.fillCheck(i);
        check(`[${label}] ${d.id} "${short}" answers "${withUnit.n}"`,
              !!$(`session.solved[${i}]`), 'the unit word was treated as required');
        check(`[${label}] ${d.id} a filled blank reads as yours too`,
              marked(s.__app.innerHTML, withUnit),
              'a typed answer is not marked as answered');
      }
      const wrongAt = blanks.findIndex((n, i) => !$(`session.solved[${i}]`));
      $(`session.typed[${wrongAt}] = 'not a vessel at all'`);
      s.fillCheck(wrongAt);
      check(`[${label}] ${d.id} a wrong answer marks the box and leaves it open`,
            !!$(`session.wrong[${wrongAt}]`) && !$(`session.solved[${wrongAt}]`),
            'a wrong answer was let through');

      for (let i = 0; i < blanks.length; i++) {
        if ($(`session.solved[${i}]`)) continue;
        $(`session.typed[${i}] = ${JSON.stringify(blanks[i].n)}`);
        s.fillCheck(i);
      }
      check(`[${label}] ${d.id} fill completes on typed names alone`,
            (progressOf(d.id) || {}).fillBest === 100,
            `recorded ${(progressOf(d.id) || {}).fillBest}`);

      /* the drills sit in the order they should be done */
      go('deck', d.id);
      const order = ['Build the Chart', 'Fill in the Chart', 'The Whole Chart', 'Trace the Path']
        .map(x => s.__app.innerHTML.indexOf(x));
      check(`[${label}] ${d.id} drag, then type, then the chart, then routes`,
            order.every(x => x >= 0) && order.every((x, i) => i === 0 || x > order[i - 1]),
            order.join(', '));
      go('deck', d.id);
      check(`[${label}] ${d.id} counts itself in vessels`,
            s.__app.innerHTML.includes(`${names.length} vessels`),
            'the deck header counts terms, steps or problems it does not have');
    }
  }

  /* The review sheet lists terms alphabetically, ignoring leading punctuation.
     Read the order out of the rendered table, not out of a re-sorted array. */
  for (const d of DECKS.filter(x => x.cards.length)) {
    go('run', d.id, 'browse');
    const shown = [...s.__app.innerHTML.matchAll(/<td class="t">([^<]*)</g)].map(m => m[1].trim());
    const key = t => t.toLowerCase().replace(/^[^a-z0-9]+/, '');
    const ordered = [...shown].sort((a, b) => key(a).localeCompare(key(b)));
    check(`[${label}] ${d.id} review sheet is alphabetical`,
          shown.length > 1 && JSON.stringify(shown) === JSON.stringify(ordered),
          `first few: ${shown.slice(0, 4).join(' | ')}`);
  }

  /* The fold that lets the chapter sheet show one row per term. It has to be
     loose enough to catch an article, a hyphen or a plural, and tight enough to
     leave two real meanings alone — "gene" is the unit of heredity in one
     Chapter 2 deck and the word part "producing" in another, and merging those
     would delete a definition the sheet exists to show. */
  check(`[${label}] the engine exposes the sheet fold`, typeof s.saysTheSame === 'function');
  if (typeof s.saysTheSame === 'function') {
    const folds = [
      ['surgical removal of the appendix', 'the surgical removal of the appendix'],
      ['higher than normal blood pressure', 'higher-than-normal blood pressure'],
      ['the study of all aspects of disease', 'the study of all aspects of diseases'],
      ['atrial depolarization', 'ATRIAL DEPOLARIZATION (contraction) — the first impulse recorded, begun by the SA node']
    ];
    const apart = [
      ['the fundamental physical and functional unit of heredity', 'producing'],
      ['a drug that induces sleep, such as Seconal', 'a drug that relieves convulsions, such as Dilantin'],
      ['the light striation, made of thin filaments only', 'the dark striation, the full length of the thick filaments']
    ];
    const missed = folds.filter(([a, b]) => !s.saysTheSame(a, b)).map(([a]) => a.slice(0, 40));
    const merged = apart.filter(([a, b]) => s.saysTheSame(a, b)).map(([a]) => a.slice(0, 40));
    check(`[${label}] the sheet fold catches a reworded definition`, !missed.length, missed.join(' | '));
    check(`[${label}] the sheet fold leaves two real meanings apart`, !merged.length, merged.join(' | '));
  }

  /* The whole-chapter sheet gathers every deck sharing a course and chapter.
     Three things have to hold, and none of them can be checked from the deck
     data alone — read the rendered table.
       1. nothing from the chapter is missing, or it is not a chapter sheet;
       2. nothing from OUTSIDE the chapter leaks in;
       3. the per-deck Review Sheet is untouched, because for a study guide that
          is the tested scope and the whole point was not to lose it. */
  for (const d of DECKS.filter(x => modesFor(x).includes('chapter'))) {
    /* term-bearing decks only, matching what the sheet gathers */
    const siblings = DECKS.filter(o => o.course === d.course && o.group === d.group && o.cards.length);
    go('run', d.id, 'chapter');
    const html = s.__app.innerHTML;
    const shown = [...html.matchAll(/<td class="t">([^<]*)</g)].map(m => m[1].trim());
    /* Two decks can carry the same term with different capitalisation — a word
       list saying "transverse plane" and lecture slides saying "Transverse
       plane". Identical entries merge to one row under whichever spelling came
       first, so presence is judged case-insensitively. */
    const lower = new Set(shown.map(t => t.toLowerCase()));
    const want = new Set(siblings.flatMap(o => o.cards.map(c => esc(c.term).toLowerCase())));
    const missing = [...want].filter(t => !lower.has(t));
    check(`[${label}] ${d.id} chapter sheet holds every term in ${d.group}`,
          !missing.length, `${missing.length} missing, e.g. ${missing.slice(0, 3).join(', ')}`);

    const outside = new Set(DECKS.filter(o => o.course !== d.course || o.group !== d.group)
      .flatMap(o => o.cards.map(c => esc(c.term).toLowerCase()))
      .filter(t => !want.has(t)));
    const leaked = [...lower].filter(t => outside.has(t));
    check(`[${label}] ${d.id} chapter sheet holds nothing from outside ${d.group}`,
          !leaked.length, leaked.slice(0, 3).join(', '));

    /* alphabetical, same rule as the per-deck sheet */
    const key = t => t.toLowerCase().replace(/^[^a-z0-9]+/, '');
    const ordered = [...shown].sort((a, b) => key(a).localeCompare(key(b)));
    check(`[${label}] ${d.id} chapter sheet is alphabetical`,
          JSON.stringify(shown) === JSON.stringify(ordered),
          `first few: ${shown.slice(0, 4).join(' | ')}`);

    /* every row says where it came from */
    const srcs = [...html.matchAll(/<td class="src">([\s\S]*?)<\/td>/g)];
    check(`[${label}] ${d.id} every chapter row names its source deck`,
          srcs.length === shown.length && srcs.every(m => m[1].trim()),
          `${srcs.length} source cells for ${shown.length} rows`);

    /* A–Z IS ONE ROW PER TERM. It used to key on term+def, so a word two decks
       worded slightly differently was listed twice and the sheet read as a pile
       of duplicates. Nothing may be lost to that: a definition only disappears
       when another row already says the same thing, and anything genuinely
       different has to still be on the page, stacked inside the term's row. */
    const dupTerms = shown.filter((t, i) => shown.findIndex(x => x.toLowerCase() === t.toLowerCase()) !== i);
    check(`[${label}] ${d.id} chapter sheet lists each term once`,
          !dupTerms.length, `repeated: ${[...new Set(dupTerms)].slice(0, 4).join(', ')}`);

    /* fold the deck data the way the sheet should, then hold the render to it */
    /* In the engine's own deck order. Folding is single-link, so it is not
       transitive — "atrial depolarization" matches both the long EKG wording and
       "atrial depolarization on the tracing", which do not match each other —
       and reading the decks in a different order really does give a different
       grouping. The order is fixed (study guides lead), so the sheet is stable;
       the check just has to use the same one instead of the file order. */
    const wantDefs = new Map();
    for (const o of s.chapterDecks(d)) for (const c of o.cards) {
      const k = esc(c.term).toLowerCase();
      if (!wantDefs.has(k)) wantDefs.set(k, []);
      /* grouped, and matched against every wording in a group — the same rule
         the sheet uses, so this stays a check on the render and not a rerun of
         whichever order the decks were read in */
      const kept = wantDefs.get(k);
      const group = kept.find(g => g.some(def => s.saysTheSame(def, c.def)));
      if (group) group.push(c.def); else kept.push([c.def]);
    }
    let wrongStack = '';
    for (const m of html.matchAll(/<tr>\s*<td class="t">([^<]*)<\/td>([\s\S]*?)<\/tr>/g)) {
      const term = m[1].trim().toLowerCase();
      const alts = (m[2].match(/class="alt"/g) || []).length;
      const want = (wantDefs.get(term) || []).length;
      if (alts !== want && !wrongStack)
        wrongStack = `${term}: ${alts} definition(s) shown, ${want} distinct in the decks`;
    }
    check(`[${label}] ${d.id} chapter sheet keeps every distinct definition`,
          !wrongStack, wrongStack);

    /* Grouped by deck: every card sits under its own deck's heading, alphabetical
       within the block, and nothing is merged away — a term in two decks belongs
       under both. Read the rendered table, since the grouping is a render-time
       decision the deck data says nothing about. */
    go('run', d.id, 'chapter');
    vm.runInContext('chapterOrder(true);', s);
    const grouped = s.__app.innerHTML;
    const heads = [...grouped.matchAll(/<tr class="secthead"><td colspan="2">([^<]*)</g)]
      .map(m => m[1].trim());
    check(`[${label}] ${d.id} by-deck view heads every deck in ${d.group}`,
          heads.length === siblings.length,
          `${heads.length} headings for ${siblings.length} decks`);

    /* card total must equal the sum of the decks — no merging, none dropped */
    const groupedRows = [...grouped.matchAll(/<td class="t">([^<]*)</g)].length;
    const expected = siblings.reduce((n, o) => n + o.cards.length, 0);
    check(`[${label}] ${d.id} by-deck view keeps every card from every deck`,
          groupedRows === expected, `${groupedRows} rows against ${expected} cards`);

    /* alphabetical WITHIN each block, not across the table */
    const blocks = grouped.split('<tr class="secthead">').slice(1);
    let outOfOrder = '';
    for (const b of blocks) {
      const ts = [...b.matchAll(/<td class="t">([^<]*)</g)].map(m => m[1].trim());
      const sorted = [...ts].sort((x, y) => key(x).localeCompare(key(y)));
      if (JSON.stringify(ts) !== JSON.stringify(sorted) && !outOfOrder)
        outOfOrder = `block starting "${ts[0]}" is not alphabetical`;
    }
    check(`[${label}] ${d.id} by-deck blocks are alphabetical inside`, !outOfOrder, outOfOrder);

    /* the source column is redundant once each block is headed, and dropping it
       is what buys the width back */
    check(`[${label}] ${d.id} by-deck view drops the source column`,
          !/<td class="src">/.test(grouped), 'source column still rendered under deck headings');

    /* and the deck's own review sheet still shows only its own terms */
    go('run', d.id, 'browse');
    const own = [...s.__app.innerHTML.matchAll(/<td class="t">([^<]*)</g)].map(m => m[1].trim());
    check(`[${label}] ${d.id} keeps its own Review Sheet unchanged`,
          own.length === d.cards.length,
          `review sheet shows ${own.length} of the deck's ${d.cards.length} terms`);
  }

  /* Sequence decks keep procedure order — alphabetising a procedure is wrong */
  for (const d of DECKS.filter(x => x.steps.length)) {
    go('run', d.id, 'browse');
    const nums = [...s.__app.innerHTML.matchAll(/<b>(\d+)<\/b>/g)].map(m => +m[1]);
    check(`[${label}] ${d.id} review sheet keeps step order`,
          JSON.stringify(nums) === JSON.stringify(nums.slice().sort((a, b) => a - b)),
          `got ${nums.slice(0, 6).join(',')}`);
  }

  /* A trailing "Example: …" gets its own line in Recall. Check the rendered
     markup, and confirm the definition text still arrives escaped. */
  const egCard = DECKS.flatMap(d => recallableCards(d).map(c => [d, c]))
    .find(([, c]) => /Example:/.test(c.def));
  if (egCard) {
    go('run', egCard[0].id, 'recall');
    /* force the example card to the front of the queue, then re-render */
    vm.runInContext('session.queue.unshift(DECKS.find(d=>d.id===' + JSON.stringify(egCard[0].id) +
      ').cards.find(c=>c.term===' + JSON.stringify(egCard[1].term) + ')); render();', s);
    const html = s.__app.innerHTML;
    check(`[${label}] "Example:" starts a new line in Recall`,
          /<br><span class="eg">Example:<\/span>/.test(html),
          'no line break before Example in the rendered prompt');
    check(`[${label}] definitions are still escaped`, !/<script/i.test(html), 'unescaped markup');
  }

  /* Recall shows a definition and asks for the term, so a definition describing
     a physiological event ("ventricular repolarization") is ambiguous when the
     answer is the WAVE that records it — diastole is an honest reading of the
     same words. Where the term declares its own category, the prompt must name
     it. Read the rendered prompt, not the helper, so removing the lead-in from
     the markup fails even though the helper still returns a value. */
  {
    const wants = [['ekg-basics', 'T wave', 'wave'], ['ekg-basics', 'ST segment', 'segment'],
                   ['ekg-basics', 'PR interval', 'interval'], ['ekg-basics', 'QRS complex', 'complex'],
                   ['heart-anatomy', 'Tricuspid valve', 'valve']];
    let bad = '';
    for (const [deckId, term, noun] of wants) {
      const deck = DECKS.find(x => x.id === deckId);
      const card = deck && deck.cards.find(c => c.term === term);
      if (!card) { bad = bad || `${deckId} has no card "${term}"`; continue; }
      go('run', deckId, 'recall');
      vm.runInContext(`session.queue.unshift(DECKS.find(d=>d.id===${JSON.stringify(deckId)})` +
        `.cards.find(c=>c.term===${JSON.stringify(term)})); render();`, s);
      const html = s.__app.innerHTML;
      if (!new RegExp(`<span class="asks">Which ${noun} —</span>`).test(html) && !bad)
        bad = `"${term}" prompt does not ask for a ${noun}`;
    }
    check(`[${label}] Recall names the category when the term declares one`, !bad, bad);

    /* And a card can refuse it. The prompt promises the answer is one of the
       named members of the set, which holds while the word in front of the
       tail says which member. In "Incompetent valve" that word describes the
       state a valve is in, so the term names a condition any of the four can
       have and the prompt sends the reader hunting for an answer that is not
       among them. */
    let stillAsked = '';
    for (const deck of DECKS)
      for (const card of deck.cards || []) {
        if (card.category !== false) continue;
        go('run', deck.id, 'recall');
        vm.runInContext(`session.queue.unshift(DECKS.find(d=>d.id===${JSON.stringify(deck.id)})` +
          `.cards.find(c=>c.term===${JSON.stringify(card.term)})); render();`, s);
        if (/<span class="asks">/.test(s.__app.innerHTML) && !stillAsked)
          stillAsked = `"${card.term}" still names a category`;
      }
    check(`[${label}] and a card that refuses a category is not given one`,
          !stillAsked, stillAsked);

    /* and stays quiet when it does not — a lead-in on every card would be noise */
    const plain = DECKS.find(x => x.id === 'ekg-basics').cards.find(c => c.term === 'Diastole');
    if (plain) {
      go('run', 'ekg-basics', 'recall');
      vm.runInContext('session.queue.unshift(DECKS.find(d=>d.id==="ekg-basics")' +
        '.cards.find(c=>c.term==="Diastole")); render();', s);
      check(`[${label}] Recall adds no category line where there is no category`,
            !/class="asks"/.test(s.__app.innerHTML), 'unexpected lead-in on Diastole');
    }
  }

  /* every deck/mode renders without throwing */
  for (const d of DECKS) {
    for (const m of modesFor(d)) {
      try { go('run', d.id, m); check(`[${label}] ${d.id}/${m} renders`, true); }
      catch (e) { check(`[${label}] ${d.id}/${m} renders`, false, e.message); }
    }
  }

  /* ── which gap a drop lands on ─────────────────────────────────────────────
     Chart rows sit ~25px apart and the old search took the FIRST gap within
     10px of the point, so a drop in the middle of one gap registered on the
     gap above it and a correct answer was recorded as a mistake. The stubbed
     DOM here has no layout, which is why this logic lives outside wireChart as
     a pure function: these are real boxes, made up. */
  {
    const nearest = vm.runInContext('nearestDrop', s);
    const reach = vm.runInContext('DROP_REACH', s);
    check(`[${label}] the drop search is reachable`, typeof nearest === 'function');
    /* three rows, 25px apart, the way the chart actually draws them */
    const rows = [
      { left: 343, right: 446, top: 220, bottom: 245 },
      { left: 398, right: 542, top: 245, bottom: 269 },
      { left: 398, right: 536, top: 269, bottom: 294 },
    ];
    const cases = [
      ['the middle of the third row', 440, 281, 2],
      ['the middle of the second row', 440, 257, 1],
      ['the middle of the first row', 400, 232, 0],
      /* a point inside one row is never claimed by its neighbour, which is the
         exact failure this replaces */
      ['just inside the top of the third row', 440, 271, 2],
      ['just inside the bottom of the second row', 440, 267, 1],
      /* near misses are still forgiving */
      ['a few pixels left of the first row', 337, 232, 0],
      ['a few pixels under the third row', 440, 300, 2],
      /* and a point nowhere near anything is not a drop */
      ['far below everything', 440, 420, -1],
      ['far to the right', 900, 232, -1],
    ];
    for (const [what, x, y, want] of cases)
      check(`[${label}] a drop at ${what} lands on ${want < 0 ? 'nothing' : 'row ' + want}`,
            nearest(x, y, rows) === want, `got ${nearest(x, y, rows)}`);
    check(`[${label}] the drop reach is smaller than a chart row`, reach < 25,
          `reach is ${reach}px against ~25px rows, so neighbours overlap again`);
  }

  /* The accent on a mode box says which one to do first, so a page with three
     of them says nothing. The flow decks shipped with three once, because each
     mode was added in its own pass and each one claimed to lead.

     The Chapter 7 skeletal decks are the deliberate exception: that chapter is
     tested by diagram, so both diagram modes lead there. Naming them keeps
     that call visible and still fails on any NEW page that lights two. */
  {
    const BOTH_DIAGRAMS = ['bio-ch7-3', 'bio-ch7-4'];
    const crowded = [], quiet = [];
    for (const d of DECKS) {
      go('deck', d.id);
      const lit = (s.__app.innerHTML.match(/class="mode hot"/g) || []).length;
      if (lit > 1 && !BOTH_DIAGRAMS.includes(d.id)) crowded.push(`${d.id} lights ${lit}`);
      if (lit < 2 && BOTH_DIAGRAMS.includes(d.id)) quiet.push(`${d.id} lights ${lit}`);
    }
    check(`[${label}] no deck page accents more than one mode`, !crowded.length,
          crowded.join(', '));
    check(`[${label}] the two diagram decks still lead with both`, !quiet.length,
          `${quiet.join(', ')} — if this was intended, drop it from the list`);
  }
  /* a deck is a vocabulary list, a sequence, a problem set or a flow chart,
     and must offer modes matching whichever it is */
  for (const d of DECKS) {
    const kinds = [d.cards.length > 0, d.steps.length > 0, (d.dose || []).length > 0, !!d.flow];
    check(`[${label}] ${d.id} holds terms, steps, problems or a flow chart`,
          kinds.some(Boolean), 'deck holds none of the four');
    check(`[${label}] ${d.id} holds only one of them`,
          kinds.filter(Boolean).length < 2,
          'mixing kinds makes the mode list ambiguous');
  }

  /* A deck that names `only` gets exactly those modes on its menu, in that
     order. Two ways this goes wrong and neither is visible from the deck
     data: naming a mode the deck cannot support (so the button silently
     vanishes and the deck offers less than it meant to), and leaving a card
     stranded — a `fact: true` card in a recall-only deck can never be seen,
     because Recall is the one mode that skips it. */
  for (const d of DECKS.filter(x => x.only)) {
    const could = modesFor({ ...d, only: undefined });
    const unsupported = d.only.filter(m => !could.includes(m));
    check(`[${label}] ${d.id} only names modes the deck supports`,
          !unsupported.length, `cannot offer ${unsupported.join(", ")}`);

    go('deck', d.id);
    const shown = [...s.__app.innerHTML.matchAll(/onclick="go\(.run.,.[^.]*.,.([^.]*).\)/g)]
      .map(m => m[1]);
    check(`[${label}] ${d.id} offers exactly the modes it names`,
          JSON.stringify(shown) === JSON.stringify(d.only),
          `menu shows ${shown.join(", ") || "nothing"}`);

    if (d.only.length === 1 && d.only[0] === 'recall') {
      const stranded = d.cards.filter(c => c.fact).map(c => c.term);
      check(`[${label}] ${d.id} strands no card outside its one mode`,
            !stranded.length,
            `fact cards unreachable in a recall-only deck: ${stranded.join(" | ")}`);
    }
  }

  /* ordering decks: every step must be placeable, in sequence, across all
     stages, to completion — and the pool must never exceed one stage */
  const STAGE = 6;
  for (const d of DECKS.filter(x => x.steps.length)) {
    let ok = true, detail = '', maxPool = 0;
    for (let r = 0; r < 25 && ok; r++) {
      go('run', d.id, 'order');
      let guard = 0;
      while ($('session.done') < d.steps.length && guard++ < 300) {
        const remaining = $('session.remaining');
        maxPool = Math.max(maxPool, remaining.length);
        const want = d.steps[$('session.done')];
        const at = remaining.indexOf(want);
        if (at < 0) { ok = false; detail = `step ${$('session.done') + 1} not in its stage pool`; break; }
        s.placeStep(at);
      }
      if (ok && guard >= 300) { ok = false; detail = 'did not terminate'; }
      if (ok && $('session.misses') !== 0) { ok = false; detail = 'perfect run recorded misses'; }
      if (ok && $('session.done') !== d.steps.length) {
        ok = false; detail = `placed ${$('session.done')} of ${d.steps.length}`;
      }
    }
    check(`[${label}] ${d.id} staged order playthrough (25 runs)`, ok, detail);
    check(`[${label}] ${d.id} pool never exceeds one stage`, maxPool <= STAGE,
          `saw ${maxPool} options at once`);

    /* a wrong pick must be rejected and counted, not accepted */
    go('run', d.id, 'order');
    const pool = $('session.remaining');
    const wrongAt = pool.findIndex(st => st !== d.steps[0]);
    s.placeStep(wrongAt);
    check(`[${label}] ${d.id} rejects an out-of-sequence step`,
          $('session.done') === 0 && $('session.misses') === 1,
          `done=${$('session.done')} misses=${$('session.misses')}`);
  }

  /* generated questions must have four genuinely distinct choices, and a quiz
     must never ask about the same card twice */
  /* ---------------------------------------------------------------------
     NOT DONE YET, and the biggest win left in this file's runtime.

     These rounds exist to catch shuffle-dependent faults: a pairing that is
     only wrong on some draws shows up over forty tries and not over one. But
     only the SHUFFLE needs to vary. autoQuestions recomputes the deterministic
     work on every round as well, hasFigure, termKind, answerKind and defWords
     for every card against every other card, and that is what the forty is
     actually multiplying.

     Hoisting that per-card work out of the loop, or memoising it per deck,
     should take the biggest single bite out of the suite. Measure before
     promising a number.

     Context for whoever picks this up. He asked on 2026-12-16 whether the
     suite should simply skip retired decks, since they do not change. The
     answer was no: the decks are the corpus the ENGINE is tested against, not
     the thing under test, so a change like the length band is only safe
     because it was measured over all of them. Retired decks are also still
     read, through global search and the Earlier drawer. Make it faster, do not
     make it cover less. A --current flag for the inner loop, with CI running
     everything, is the fallback if speed alone is not enough.

     Baseline to beat, measured in CI: 3m32s before the length band, 8m21s
     with it uncached, and whatever the defWords cache brings it back to.
     --------------------------------------------------------------------- */
  const ROUNDS = 40;
  let generated = 0, dupChoice = 0, interchangeable = 0, badShape = 0, sample = '';
  let quizzes = 0, quizRepeats = 0;

  for (const d of DECKS) {
    for (let r = 0; r < ROUNDS; r++) {
      for (const q of autoQuestions(d)) {
        generated++;
        if (!q.choices || q.choices.length !== 4 || !Number.isInteger(q.answer)
            || q.answer < 0 || q.answer > 3) { badShape++; continue; }
        if (new Set(q.choices).size !== 4) {
          dupChoice++;
          if (!sample) sample = `${d.id} / ${q.card.term}: ${JSON.stringify(q.choices)}`;
          continue;
        }
        outer: for (let i = 0; i < 4; i++)
          for (let j = i + 1; j < 4; j++)
            if (clashes(q.choices[i], q.choices[j])) {
              interchangeable++;
              if (!sample) sample = `${d.id} / ${q.card.term}: ${JSON.stringify(q.choices)}`;
              break outer;
            }
      }
      go('run', d.id, 'quiz');
      quizzes++;
      const seen = new Map();
      for (const q of $('session.qs')) if (q.card) seen.set(q.card, (seen.get(q.card) || 0) + 1);
      if ([...seen.values()].some(n => n > 1)) quizRepeats++;
    }
  }

  /* HAND-WRITTEN QUESTIONS ARE STORED ANSWER-FIRST. Every one of them writes
     the right answer as choices[0], so displaying them in the stored order put
     the correct answer at A in every question of every quiz — the whole deck
     was answerable without reading it. The session must shuffle them.

     Three things have to hold at once: the choices are the same set, the answer
     index still points at the same text, and the answer does not sit at A every
     time. The last one is what catches a shuffle that was never applied.

     "All of the above" is the exception and must stay at the bottom, so the
     position check ignores questions that carry one. */
  {
    /* keyed by deck as well as text — two decks ask the crenation question in
       almost the same words, and keying on the text alone crosses them */
    const stored = new Map();
    for (const d of DECKS) for (const q of (d.questions || [])) stored.set(d.id + '\n' + q.q, q);

    let seen = 0, atA = 0, wrongText = '', wrongSet = '', strayAbove = '';
    const positions = new Set();
    for (const d of DECKS) {
      if (!(d.questions || []).length) continue;
      for (let r = 0; r < 25; r++) {
        go('run', d.id, 'quiz');
        for (const q of $('session.qs')) {
          const src = q.card ? null : stored.get(d.id + '\n' + q.q);
          if (!src) continue;
          seen++;
          const pinned = src.choices.filter(c => /^(all|none|both) of the above\b/i.test(c));
          if (q.choices[q.answer] !== src.choices[src.answer] && !wrongText)
            wrongText = `${d.id}: "${q.q}" answers "${q.choices[q.answer]}", stored "${src.choices[src.answer]}"`;
          if ([...q.choices].sort().join('|') !== [...src.choices].sort().join('|') && !wrongSet)
            wrongSet = `${d.id}: "${q.q}" changed its choices`;
          if (pinned.length) {
            if (q.choices[q.choices.length - 1] !== pinned[pinned.length - 1] && !strayAbove)
              strayAbove = `${d.id}: "${q.q}" moved "${pinned[pinned.length - 1]}" off the bottom`;
          } else {
            positions.add(q.answer);
            if (q.answer === 0) atA++;
          }
        }
      }
    }
    check(`[${label}] written questions keep their answer through the shuffle`, !wrongText, wrongText);
    check(`[${label}] written questions keep their four choices`, !wrongSet, wrongSet);
    check(`[${label}] "all of the above" stays the last choice`, !strayAbove, strayAbove);
    check(`[${label}] the right answer is not always choice A`,
          seen > 200 && positions.size === 4 && atA < seen * 0.45,
          `${seen} written questions, ${atA} of them at A, positions used: ${[...positions].sort().join(',')}`);
  }

  /* Wrong answers must sit in the same subject area as the right one. Drawing
     them at random leaves three obviously irrelevant choices and the question
     answers itself. Measure it: compare how close the chosen distractors are to
     the right answer against how close an average card in the same deck is.
     Random selection makes those two numbers equal, so a real margin is the
     only thing that can produce a pass here. */
  const sim = s.similarity;
  /* Written-out figures count. This test used to look for digits only, which is
     the SAME blind spot the generator had, so it could never catch it: asked
     whether a value answer's options were all values, it agreed with the engine
     that "four to eight hours" was not a value at all. The whole point of a
     test is to hold an opinion the code does not, so the figures are recognised
     here independently rather than by importing the app's own test for one. */
  const WORDNUM = ('twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|nineteen|eighteen|' +
    'seventeen|sixteen|fifteen|fourteen|thirteen|twelve|eleven|seven|eight|three|four|five|' +
    'nine|zero|six|ten|one|two');
  const FIG = new RegExp('\\d[\\d,]*(?:\\.\\d+)?|\\b(?:' + WORDNUM + ')(?:[- ](?:one|two|three|' +
    'four|five|six|seven|eight|nine))?\\b', 'gi');
  const UNIT = /^[\s,]*(?:a|an|of|more)?\s*(?:second|minute|hour|day|week|month|year|decade|inch(?:es)?|foot|feet|centimet(?:re|er)|millimet(?:re|er)|met(?:re|er)|mm|cm|gram|kilogram|kg|mg|litre|liter|mL|pound|ounce|percent|time|degree|°\s*[FC]?|pair|molecule|beat|breath|mmHg|in\s+(?:one|two|three|four|five|six|seven|eight|nine|ten|a\s+hundred))s?\b/i;
  /* The figures in an option, by value, so "6.40" and "6.4" and "twenty-four"
     and "24" cannot slip past one another. Digits only here would call
     "eight to twelve hours" figureless, which is the original bug. */
  const W2N = {};
  'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'
    .split(' ').forEach((w, i) => (W2N[w] = i));
  'twenty thirty forty fifty sixty seventy eighty ninety'.split(' ')
    .forEach((w, i) => (W2N[w] = (i + 2) * 10));
  const valOf = t => /^\d/.test(t) ? parseFloat(t.replace(/,/g, ''))
    : String(t).toLowerCase().split(/[- ]/).reduce((a, w) => a + (W2N[w] || 0), 0);
  const numsOf = t => {
    FIG.lastIndex = 0;
    const out = [];
    for (let m; (m = FIG.exec(String(t))); ) out.push(valOf(m[0]));
    return out.join('|');
  };
  /* Does a reader see a quantity here before reading the words? A digit always.
     A written-out number when a unit of measure follows it, so that
     "connecting one bone to another" stays the prose it is — or when two of
     them form a range, a shape prose does not have ("seven to twenty minor
     calyces"). */
  const RANGE = /^\s*(?:to|or|and|through|[-–—])\s*$/;
  const quantity = t => {
    const s2 = String(t);
    if (/[A-Za-z]-?\d/.test(s2)) return false;            /* V1, C5, IL-6 — a name */
    FIG.lastIndex = 0;
    const hits = [];
    for (let m; (m = FIG.exec(s2)); ) hits.push([m[0], m.index]);
    if (hits.some(h => /^\d/.test(h[0]))) return true;
    if (hits.some(h => UNIT.test(s2.slice(h[1] + h[0].length)))) return true;
    for (let i = 0; i + 1 < hits.length; i++)
      if (RANGE.test(s2.slice(hits[i][1] + hits[i][0].length, hits[i + 1][1]))) return true;
    return false;
  };
  /* Can this option be read on its own, or only as the answer to the one
     question it was written for? Worked out here from scratch rather than by
     asking the engine, for the same reason the quantity rule is: a test that
     borrows the engine's definition can never disagree with it, which is how
     the dialysis question survived a passing suite.

     The tell is a lead-in that points back at a question: a bare verdict
     ("no, operating on the eye falls outside their scope"), a subordinating
     conjunction ("because of their size"), or a bare subject or adverb where a
     definition would name a thing ("it progresses without remission over ten
     to twenty-five years"). Two or three words are a gloss, not a clause —
     "post-" means "after, behind" and "mostly T cells" is an answer anyone can
     read — so the loose openers only count in something sentence-length. */
  const VERDICT = /^\s*(?:yes|no)\s*(?:[,;:.—–-]|$)/i;
  const SUBORD = /^\s*(?:because|since|when|whenever|while|if|unless|although|though)\b/i;
  const LOOSE = /^\s*(?:it|they|he|she|we|you|there|only|usually|often|always|never|rarely|mostly|typically)\b/i;
  const standalone = t => {
    const s2 = String(t).replace(/<[^>]+>/g, '').trim();
    if (VERDICT.test(s2)) return 'verdict';
    if (SUBORD.test(s2)) return 'clause';
    if (LOOSE.test(s2) && s2.split(/\s+/).length > 3) return 'clause';
    return 'phrase';
  };
  {
    let mixed = '', clauseQs = 0;
    for (const d of DECKS) {
      for (let r = 0; r < 6; r++) {
        for (const q of autoQuestions(d)) {
          if (!q.choices.includes(q.card.def)) continue;      /* forward only */
          const want = standalone(q.card.def);
          if (want !== 'phrase') clauseQs++;
          for (const ch of q.choices) {
            if (standalone(ch) === want || mixed) continue;
            mixed = `${d.id} / "${q.card.term}": the answer is a ${want} but ` +
                    `"${ch}" is a ${standalone(ch)}`;
          }
        }
      }
    }
    check(`[${label}] question-bound answers are still being asked`, clauseQs > 20, `only ${clauseQs}`);
    check(`[${label}] every option stands alone, or none of them does`, !mixed, mixed);
  }

  check(`[${label}] the engine exposes a similarity measure`, typeof sim === 'function');

  /* ---- value answers ----
     When the answer is a value, every wrong answer must be a value too, or the
     shape of the choices gives it away before the numbers are read. And no
     manufactured value may be a real definition anywhere in the app: a decoy
     that is quietly true is worse than no decoy at all, because it teaches a
     fact against the wrong question. */
  {
    const realDef = new Set();
    DECKS.forEach(d => (d.cards || []).forEach(c => {
      if (c.def) realDef.add(String(c.def).toLowerCase().replace(/\s+/g, ' ').replace(/[.,;]+$/, '').trim());
    }));
    let valueQs = 0, shapeMismatch = '', trueDecoy = '', sameNumbers = '';
    for (const d of DECKS) {
      for (let r = 0; r < 6; r++) {
        for (const q of autoQuestions(d)) {
          if (!q.choices.includes(q.card.def)) continue;      /* forward only */
          if (!s.valueAnswer(q.card.def)) continue;
          valueQs++;
          for (const ch of q.choices) {
            if (ch === q.card.def) continue;
            if (!numsOf(ch) && !shapeMismatch)
              shapeMismatch = `${d.id} / "${q.card.term}": wrong answer "${ch}" carries no figure`;
            if (numsOf(ch) === numsOf(q.card.def) && !sameNumbers)
              sameNumbers = `${d.id} / "${q.card.term}": option "${ch}" repeats the right answer's figures`;
          }
        }
      }
    }
    /* The "never true somewhere else" guarantee belongs on the MANUFACTURED
       sets, so it is checked against valueDecoys directly rather than against
       whatever a question ended up offering. A value answer may now fall back
       to sibling definitions out of the deck when its figures cannot be moved
       three distinct ways — "99.9% of the sequence is identical between any two
       people" offered against "3.2 billion bits of information" is two real
       facts about the genome, one of which answers the question, which is how
       every other question in the app works. Reading the assembled choices
       instead called that a broken guarantee. */
    const norm = x => String(x).toLowerCase().replace(/\s+/g, ' ').replace(/[.,;]+$/, '').trim();
    for (const d of DECKS) {
      for (const c of (d.cards || [])) {
        if (!c.def || !s.valueAnswer(c.def)) continue;
        for (let r = 0; r < 4 && !(trueDecoy && sameNumbers); r++) {
          for (const made of (s.valueDecoys(c.def, 3) || [])) {
            if (realDef.has(norm(made)) && !trueDecoy)
              trueDecoy = `${d.id} / "${c.term}": manufactured "${made}" is a real definition elsewhere`;
            if (numsOf(made) === numsOf(c.def) && !sameNumbers)
              sameNumbers = `${d.id} / "${c.term}": manufactured "${made}" repeats the answer's figures`;
          }
        }
      }
    }
    check(`[${label}] value answers are actually being asked`, valueQs > 40, `only ${valueQs}`);
    check(`[${label}] a value answer's wrong answers are values too`, !shapeMismatch, shapeMismatch);

    /* The same rule again, judged independently of what the engine thinks a
       value is. This is the check that would have caught the dialysis question:
       "four to eight hours" against three paragraphs about kidney function. */
    {
      let mixed = '', quantityQs = 0;
      for (const d of DECKS) {
        for (let r = 0; r < 6; r++) {
          for (const q of autoQuestions(d)) {
            if (!q.choices.includes(q.card.def)) continue;      /* forward only */
            const want = quantity(q.card.def);
            if (want) quantityQs++;
            for (const ch of q.choices) {
              if (quantity(ch) === want || mixed) continue;
              mixed = `${d.id} / "${q.card.term}": answer ${want ? 'is' : 'is not'} a quantity ` +
                      `but "${ch}" ${want ? 'is not' : 'is'}`;
            }
          }
        }
      }
      check(`[${label}] quantity answers are being asked`, quantityQs > 40, `only ${quantityQs}`);
      check(`[${label}] every option is a quantity, or none of them is`, !mixed, mixed);
    }
    check(`[${label}] no manufactured value repeats the right answer's figures`, !sameNumbers, sameNumbers);
    check(`[${label}] no manufactured value is true somewhere else`, !trueDecoy, trueDecoy);
  }
  if (typeof sim === 'function') {
    let chosenSum = 0, chosenN = 0, poolSum = 0, poolN = 0, tooClose = '';
    for (const d of DECKS) {
      if (d.cards.length < 6) continue;
      for (let r = 0; r < 12; r++) {
        for (const q of autoQuestions(d)) {
          /* forward questions only — there the choices are definitions */
          if (!q.choices.includes(q.card.def)) continue;
          for (const ch of q.choices) {
            if (ch === q.card.def) continue;
            const v = sim(q.card.def, ch);
            chosenSum += v; chosenN++;
            /* A value answer's decoys share every word with it on purpose —
               only the figure moves, which is the whole point of them. The
               similarity measure drops short tokens, so "7.35 to 7.45" and
               "7.25 to 7.35" both reduce to the words around the numbers and
               score 1.00. Different figures are a different claim, so they are
               never arguable and this test does not apply to them. */
            if (v > 0.75 && numsOf(ch) === numsOf(q.card.def) && !tooClose)
              tooClose = `${d.id} / "${q.card.term}": a wrong choice scores ${v.toFixed(2)}`;
          }
        }
      }
      for (const a of d.cards) for (const b of d.cards) {
        if (a === b) continue;
        poolSum += sim(a.def, b.def); poolN++;
      }
    }
    const chosen = chosenSum / chosenN, baseline = poolSum / poolN;
    check(`[${label}] distractors are drawn from the right answer's subject area`,
          chosenN > 100 && chosen > baseline * 1.5,
          `chosen ${chosen.toFixed(3)} vs deck average ${baseline.toFixed(3)} over ${chosenN} choices`);
    check(`[${label}] no distractor is close enough to be arguable`, !tooClose, tooClose);
  }

  /* Similarity of MEANING is not enough on its own. A combining form and a
     fact card's topic sentence can both score near zero against the answer and
     be ranked alike, which is how "ather/o" came to be offered against "What
     the cardiovascular system does": nobody needs to know what fatty matter
     means to pick the only combining form on the list. So the four choices
     have to be the same KIND of thing — the part of an answer a reader can see
     without knowing it. */
  {
    const termKind = vm.runInContext('termKind', s);
    let mixed = '', topic = '';
    for (const d of DECKS) {
      if (!(d.cards || []).length) continue;
      const topics = new Set(d.cards.filter(c => c.fact).map(c => c.term));
      for (const q of autoQuestions(d)) {
        if (!/^Which term means/.test(q.q)) continue;
        if (new Set(q.choices.map(termKind)).size > 1 && !mixed)
          mixed = `${d.id}: ${q.choices.join(' / ')}`;
        const t = q.choices.find(c => topics.has(c));
        if (t && !topic) topic = `${d.id}: "${t}" offered as a term`;
      }
    }
    check(`[${label}] every choice is the same kind of thing as the answer`,
          !mixed, mixed);
    /* A fact card's term is a topic, not a term. It is already barred from
       being ASKED in this direction; it must not be a wrong answer either. */
    check(`[${label}] and no topic is offered as a term`, !topic, topic);
  }

  /* Score colour. The design promise is that a badge never looks worse for a
     higher score — the failure mode of per-band gradients, where 79 is the
     brightest amber and 80 the darkest green. Check the ramp itself rather than
     a handful of samples. */
  {
    const scoreHue = s.$('typeof scoreHue === "function" ? scoreHue : null');
    const scoreItem = s.$('typeof scoreItem === "function" ? scoreItem : null');
    check(`[${label}] the score colour ramp is reachable`, !!scoreHue && !!scoreItem);
    if (scoreHue && scoreItem) {
      let backwards = '';
      for (let i = 0; i < 1000; i++) {
        const a = scoreHue(i / 10), b = scoreHue((i + 1) / 10);
        if (b < a - 1e-9 && !backwards)
          backwards = `${(i / 10).toFixed(1)}% is hue ${a.toFixed(1)} but ${
            ((i + 1) / 10).toFixed(1)}% is ${b.toFixed(1)}`;
      }
      check(`[${label}] a higher score never gets a worse colour`, !backwards, backwards);

      /* The letter-grade thresholds have to land in the right family, or the
         scale is smooth but says the wrong thing. Hue rises red -> green. */
      const band = (lo, hi, want, name) => {
        const h = scoreHue(lo);
        check(`[${label}] ${name} sits in the right colour range`,
              h >= want[0] && h <= want[1], `${lo}% is hue ${h.toFixed(1)}, wanted ${want.join('-')}`);
        return hi;
      };
      band(50, 60, [20, 48], 'a failing score');      /* red */
      band(65, 70, [48, 80], 'a D');                  /* orange */
      band(75, 80, [78, 112], 'a C');                 /* amber */
      band(85, 90, [112, 150], 'a B');                /* yellow-green */
      band(95, 100, [148, 160], 'an A');              /* green */
      check(`[${label}] the ramp is clamped at both ends`,
            scoreHue(-40) === scoreHue(0) && scoreHue(140) === scoreHue(100));

      /* A badge modifier must not collide with a class that already means
         something else. "badge score" picked up `.score`, the results screen's
         big centred number — 34px of padding and a 54px font — and every check
         here still passed, because none of them can see layout. Compare the
         names instead: a modifier used on a badge must have no bare rule of its
         own, only rules qualified by .badge. */
      /* Seed a score and a match time first. Without them neither badge
         renders, and this check quietly inspected a page that contained none of
         the classes it exists to police — it passed with the collision put back
         deliberately. Restore the store afterwards. */
      const snap = s.$('load')();
      /* The probe has to be a deck the home screen renders. A finished one now
         lives in the archive, where a score badge never appears, so seeding it
         would leave this inspecting a page with none of the classes it exists
         to police — passing while proving nothing. */
      const probe = DECKS.find(d => d.cards.length && d.current)
        || DECKS.find(d => d.cards.length);
      s.$('record')(probe.id, { recallBest: 72, quizBest: 91, matchBest: 40 });
      go('home');
      const mods = new Set();
      for (const m of s.__app.innerHTML.matchAll(/class="badge ([^"]+)"/g))
        for (const t of m[1].trim().split(/\s+/)) if (t) mods.add(t);
      check(`[${label}] the seeded scores are on the page to be checked`,
            /<div class="scores">/.test(s.__app.innerHTML),
            `saw badge modifiers: ${[...mods].join(', ')}, but no score line`);
      /* Only an UNQUALIFIED rule is dangerous: `.score{...}` matches any badge
         carrying that modifier, while `.sect .now{...}` cannot reach one unless
         the badge sits inside a .sect. So require the class to start a selector
         rather than merely appear in one. */
      const collide = [...mods].filter(t =>
        new RegExp(`(^|[}\\n])\\s*\\.${t}\\s*[{,]`).test(srcCss));
      check(`[${label}] badge modifiers do not collide with other classes`,
            !collide.length,
            collide.map(t => `.${t} is styled outside .badge`).join('; '));

      /* Every percentage carries a hue; the match TIME must not, since lower is
         better there and the same ramp would read backwards. */
      const markup = scoreItem('Recall', 72);
      check(`[${label}] a score carries its hue and its number`,
            /class="sc"/.test(markup) && /--sh:/.test(markup) && /72%/.test(markup),
            markup);
      const home = s.__app.innerHTML;
      const timed = /<span class="sc">Match \d+s<\/span>/.exec(home);
      check(`[${label}] a match time renders to be checked`, !!timed, 'no match time found');
      check(`[${label}] the match time is not on the score scale`,
            !timed || !/--sh:/.test(timed[0]), timed && timed[0]);
      /* The line only exists when there is something on it — an empty div
         would leave a gap under the title of every untouched deck. */
      const fresh = DECKS.find(d => d.cards.length && !s.$('load()')[d.id]);
      if (fresh) {
        const card = (home.split(tagOf(fresh))[1] || '').split('</button>')[0];
        check(`[${label}] an unattempted deck shows no score line`,
              !/class="scores"/.test(card), `${fresh.title} draws an empty line`);
      }
      s.$('save')(snap);
      go('home');
    }
  }

  /* A note that flags a discrepancy must open with the CORRECT fact, not with
     the mistake it is flagging. All three of these used to open by quoting the
     error and only corrected it a clause later; read at speed, straight after
     answering, that lands as "this card is wrong" — which is how a correct
     calibration card came within an inch of being deleted.

     Notes that merely cite the course notes approvingly are not affected; the
     trigger is a note that says something is mistaken. */
  {
    const flags = /flagged because|cannot be right|mistyped|conflat|merging the two/i;
    const opensOnError = /^\s*(the (lecture |course )?notes|your notes)\b/i;
    const bad = [];
    for (const d of DECKS)
      for (const c of d.cards || [])
        if (flags.test(c.note || '') && opensOnError.test(c.note))
          bad.push(`${d.id} / ${c.term}`);
    check(`[${label}] a note flagging a mistake leads with the correct fact`,
          !bad.length, bad.join('; ') + ' — opens by quoting the error');
  }

  /* A comma in a term means "either of these names counts" — which is how
     "Cell body, soma" accepts each half. That convention breaks on a name that
     simply contains a comma: "Hand, foot and mouth disease" splits into "Hand"
     and "foot and mouth disease", and typing Hand is then marked correct.

     Both cards shaped like this are `fact: true` today, so Recall never asks
     them and nothing is wrong on screen. This is the guard for the day one of
     them stops being a fact card. The tell is a comma sitting in a phrase that
     also contains "and" or "&" — a list of alternative NAMES does not read that
     way. Fix such a card by rewording it so the comma goes, not by leaving it. */
  {
    const suspicious = DECKS.flatMap(d => (d.cards || [])
      .filter(c => !c.fact && /,/.test(c.term) && /\sand\s|\s&\s/.test(c.term))
      .map(c => `${d.id}: "${c.term}"`));
    check(`[${label}] no typed term splits a single name on its comma`,
          !suspicious.length,
          suspicious.join('; ') + ' — a fragment of this would be marked correct');
  }

  /* Aliases. A card whose note says "Also called X" while Recall marks X wrong
     is the app teaching a name and then refusing it — which is exactly what it
     did for a term the course notes write as "free (apical) surface". Drive the
     real judge, so this tests what a typed answer actually gets, not what the
     alias list looks like. */
  {
    const judge = vm.runInContext('typeof judge === "function" ? judge : null', s);
    check(`[${label}] the answer matcher is reachable`, !!judge);
    if (judge) {
      let rejected = '', clash = '', n = 0;
      for (const d of DECKS) {
        for (const c of d.cards || []) {
          for (const a of c.also || []) {
            n++;
            if (judge(a, c, d) !== 'exact' && !rejected)
              rejected = `${d.id}: "${a}" is listed on ${c.term} but marked wrong`;
            /* two cards in one deck must never answer to the same typed word,
               or whichever is asked first silently accepts the other's answer */
            const other = (d.cards || []).find(o => o !== c &&
              [o.term, ...(o.also || [])].some(t => t.toLowerCase() === a.toLowerCase()));
            if (other && !clash)
              clash = `${d.id}: "${a}" answers both ${c.term} and ${other.term}`;
          }
        }
      }
      check(`[${label}] some cards declare aliases`, n > 0, `${n} found`);
      check(`[${label}] every declared alias is accepted as an answer`, !rejected, rejected);
      check(`[${label}] no alias answers to two cards in one deck`, !clash, clash);

      /* And the aliases actually cover what the cards claim: a note saying
         "Also called X" has to be backed by an alias, or the card goes on
         teaching a name Recall rejects.

         EVERY deck, not just the current ones. This was scoped to current
         chapters on the reasoning that finished ones are frozen, but a card
         that marks you wrong for typing the name it just taught is a defect
         rather than a change of scope — and the retired decks are still there
         to be revised from. Nicholas asked for them to be swept too. */
      const stated = /\b(?:also called|also known as|older name:)\s+([^.—;]+)/i;
      const behind = [];
      for (const d of DECKS) {
        for (const c of d.cards || []) {
          const m = stated.exec((c.note || '') + ' ' + (c.def || ''));
          if (!m) continue;
          /* "Also called a decubitus ulcer or bedsore" names TWO aliases, and
             "Also called liver spots, though they have nothing to do with the
             liver" names one and then keeps talking. Split on the separators and
             keep the fragments short enough to be a name rather than prose. */
          for (const raw of m[1].split(/\s+or\s+|,/)) {
            const alias = raw.trim().replace(/^(a|an|the)\s+/i, '');
            if (!alias || alias.split(/\s+/).length > 4) continue;
            if (judge(alias, c, d) !== 'exact') behind.push(`${d.id} / ${c.term}: "${alias}"`);
          }
        }
      }
      check(`[${label}] a card that names an alias accepts it`, !behind.length,
            behind.join('; '));
    }
  }

  /* True/False. Two things can quietly ruin this mode. A "false" statement whose
     definition would honestly describe the term is not false at all, so the
     answer key is wrong. And a run that comes out all-true or all-false is
     guessable without reading anything. Generate many rounds and check both. */
  {
    const tfStatements = vm.runInContext('typeof tfStatements === "function" ? tfStatements : null', s);
    const conflicts = vm.runInContext('conflicts', s);
    check(`[${label}] the true/false generator exists`, typeof tfStatements === 'function');
    if (typeof tfStatements === 'function') {
      let bogus = '', trues = 0, total = 0, empty = '';
      const sim = s.similarity, related = [];
      for (const d of DECKS.filter(x => x.cards.length >= 4)) {
        for (let r = 0; r < 25; r++) {
          const st = tfStatements(d);
          if (!st.length && !empty) empty = `${d.id} generated nothing`;
          for (const q of st) {
            total++;
            if (q.answer) { trues++; if (q.def !== q.card.def && !bogus) bogus = `${d.id}/${q.card.term}: "true" statement is not the card's own definition`; }
            else {
              /* the wrong definition must not also fit the term */
              if (conflicts(q.def, q.card.def) && !bogus)
                bogus = `${d.id}/${q.card.term}: "false" statement uses a definition that also fits`;
              if (q.def === q.card.def && !bogus)
                bogus = `${d.id}/${q.card.term}: "false" statement uses the card's own definition`;
              if (!q.actually && !bogus) bogus = `${d.id}/${q.card.term}: false statement has no attributed source`;
              related.push(sim(q.card.def, q.def));
            }
          }
        }
      }
      check(`[${label}] every true/false deck produces statements`, !empty, empty);
      check(`[${label}] ${total} true/false statements are correctly keyed`, !bogus, bogus);
      /* roughly balanced — a 50/50 coin over thousands of draws should land far
         inside these bounds, and a stuck generator lands outside immediately */
      const share = trues / total;
      check(`[${label}] true and false are roughly balanced`, share > 0.4 && share < 0.6,
            `${(share * 100).toFixed(1)}% of statements are true`);
      /* and the wrong definitions come from the same subject area, as with
         quiz distractors — otherwise every false one is obvious */
      const avg = related.reduce((a, b) => a + b, 0) / related.length;
      let poolAvg = 0, n = 0;
      for (const d of DECKS.filter(x => x.cards.length >= 6))
        for (const a of d.cards) for (const b of d.cards) { if (a !== b) { poolAvg += sim(a.def, b.def); n++; } }
      check(`[${label}] false statements are drawn from the right subject area`,
            avg > (poolAvg / n) * 1.5,
            `chosen ${avg.toFixed(3)} vs deck average ${(poolAvg / n).toFixed(3)}`);
    }
  }

  check(`[${label}] ${generated} questions well formed`, badShape === 0, `${badShape} malformed`);
  check(`[${label}] no repeated answer choice`, dupChoice === 0, `${dupChoice} hits, e.g. ${sample}`);
  check(`[${label}] no interchangeable choices`, interchangeable === 0, `${interchangeable} hits, e.g. ${sample}`);
  check(`[${label}] ${quizzes} quizzes ask each card at most once`, quizRepeats === 0, `${quizRepeats} repeated`);

  /* the heartbeat animation: every rhythm must render at every point in the
     cycle without throwing, and every trace must be a valid path */
  for (const d of DECKS.filter(x => x.beat)) {
    const rhythms = vm.runInContext('RHYTHMS.length', s);
    check(`[${label}] ${d.id} defines rhythms`, rhythms >= 10, `only ${rhythms}`);
    let broke = '', badPath = '';
    for (let r = 0; r < rhythms; r++) {
      for (const t of [0, 0.1, 0.3, 0.5, 0.7, 0.95]) {
        try {
          go('run', d.id, 'beat');
          vm.runInContext(`session.playing=false; session.rhythm=${r}; session.t=${t}; render();`, s);
          const html = s.__app.innerHTML;
          if (!/class="ecgtrace/.test(html) && !broke) broke = `rhythm ${r} at t=${t}: no trace rendered`;
        } catch (e) { if (!broke) broke = `rhythm ${r} at t=${t}: ${e.message}`; }
      }
      const p = vm.runInContext(`RHYTHMS[${r}].path`, s);
      /* a path must start with a move and contain only finite numbers */
      if (!/^M[\d.]/.test(p.trim()) && !badPath) badPath = `rhythm ${r} path does not start with M`;
      if (/NaN|undefined|Infinity/.test(p) && !badPath) badPath = `rhythm ${r} path contains NaN/undefined`;
    }
    check(`[${label}] ${d.id} every rhythm renders across the cycle`, !broke, broke);
    check(`[${label}] ${d.id} every rhythm trace is a valid path`, !badPath, badPath);

    /* the conduction walkthrough only runs for sinus rhythms */
    const sinus = vm.runInContext('RHYTHMS.filter(r=>r.sinus).length', s);
    check(`[${label}] ${d.id} sinus rhythms carry the conduction walkthrough`, sinus === 3, `got ${sinus}`);
    const phases = vm.runInContext('BEAT.length', s);
    check(`[${label}] ${d.id} the beat has its phases`, phases === 7, `got ${phases}`);
    /* phases must be ordered and cover the whole cycle */
    const ts = vm.runInContext('JSON.stringify(BEAT.map(p=>p.t))', s);
    const arr = JSON.parse(ts);
    check(`[${label}] ${d.id} phases ascend from 0`,
          arr[0] === 0 && arr.every((v, i) => i === 0 || v > arr[i - 1]), ts);
  }

  /* ---- the rhythm traces are reference images, so measure them -------------
     These are shown beside a definition as "this is what it looks like", which
     makes them teaching material rather than decoration. Parse each path, find
     the R peaks, and check the drawing actually shows what the label claims:
     the right rate, the right regularity, and P waves only where P waves exist.

     WINDOW must match the figure stated in index.html's trace comment. It is
     what turns a complex count into BPM, and getting it wrong is not cosmetic —
     at 3 s the same unchanged traces put sinus tachycardia at exactly 100 for a
     rhythm defined as "above 100", and ventricular tachycardia at 140 against
     its own stated 150–250. */
  {
    const RHYTHMS = vm.runInContext('typeof RHYTHMS !== "undefined" ? RHYTHMS : null', s);
    check(`[${label}] rhythm traces are defined`, Array.isArray(RHYTHMS));
    if (Array.isArray(RHYTHMS)) {
      const WINDOW = 2.5;
      const pts = d => {
        const t = d.match(/[A-Za-z]|-?\d*\.?\d+/g) || [];
        const out = []; let i = 0, cmd = '', cur = [0, 0];
        const n = () => parseFloat(t[i++]);
        while (i < t.length) {
          if (/^[A-Za-z]$/.test(t[i])) cmd = t[i++];
          if (cmd === 'M' || cmd === 'L') { cur = [n(), n()]; out.push(cur); }
          else if (cmd === 'H') { cur = [n(), cur[1]]; out.push(cur); }
          else if (cmd === 'V') { cur = [cur[0], n()]; out.push(cur); }
          else if (cmd === 'Q') {   /* P and T waves are quadratics */
            const p0 = cur, c = [n(), n()], p1 = [n(), n()];
            for (let k = 1; k <= 12; k++) {
              const u = k / 12, v = 1 - u;
              out.push([v*v*p0[0] + 2*v*u*c[0] + u*u*p1[0], v*v*p0[1] + 2*v*u*c[1] + u*u*p1[1]]);
            }
            cur = p1;
          } else i++;
        }
        return out;
      };
      /* R peaks: upward vertices well clear of baseline, merged at 30 units so a
         ventricular ectopic's two humps count as one beat while PAT's genuinely
         separate beats (44 apart) stay separate */
      const peaks = p => {
        const raw = [];
        for (let i = 1; i < p.length - 1; i++) {
          const [x, y] = p[i];
          if (60 - y >= 12 && y <= p[i-1][1] && y <= p[i+1][1]) raw.push({ x, h: 60 - y });
        }
        const out = [];
        for (const q of raw) {
          const last = out[out.length - 1];
          if (last && q.x - last.x < 30) { if (q.h > last.h) out[out.length - 1] = q; }
          else out.push(q);
        }
        return out;
      };
      const cv = a => {
        if (a.length < 2) return 0;
        const m = a.reduce((x, y) => x + y, 0) / a.length;
        return m ? Math.sqrt(a.reduce((n, v) => n + (v - m) ** 2, 0) / a.length) / m : 0;
      };
      const by = name => RHYTHMS.find(r => r.name === name);
      const rateOf = r => {
        const R = peaks(pts(r.path));
        return { bpm: Math.round(R.length / WINDOW * 60), R,
                 cv: cv(R.slice(1).map((p, i) => p.x - R[i].x)) };
      };

      /* stated rate vs drawn rate — skip A-fib, whose figure is the ATRIAL rate */
      let offRange = '';
      for (const r of RHYTHMS) {
        if (r.id === 'afib' || !/\d/.test(r.rate)) continue;
        const { bpm } = rateOf(r);
        const span = /(\d+)\s*[–-]\s*(\d+)/.exec(r.rate);
        const below = /below\s*(\d+)/i.exec(r.rate);
        const above = /above\s*(\d+)/i.exec(r.rate);
        let ok = true;
        if (span) ok = bpm >= +span[1] && bpm <= +span[2];
        else if (below) ok = bpm < +below[1];
        else if (above) ok = bpm > +above[1];
        if (!ok && !offRange) offRange = `${r.name} draws ~${bpm} BPM against "${r.rate}"`;
      }
      check(`[${label}] every trace draws the rate its label claims`, !offRange, offRange);

      /* irregularly irregular is THE sign of A-fib */
      const afib = by('Atrial fibrillation');
      if (afib) check(`[${label}] the A-fib trace is irregularly irregular`,
                      rateOf(afib).cv > 0.15,
                      `R-R variation is only ${rateOf(afib).cv.toFixed(3)} — reads as regular`);

      /* sinus rhythms are regular by definition */
      let notRegular = '';
      for (const id of ['nsr', 'brady', 'tachy']) {
        const r = RHYTHMS.find(x => x.id === id);
        if (r && rateOf(r).cv > 0.05 && !notRegular)
          notRegular = `${r.name} varies by ${rateOf(r).cv.toFixed(3)}`;
      }
      check(`[${label}] the sinus traces are regular`, !notRegular, notRegular);

      /* no P waves in ventricular tachycardia — the impulse never reaches the
         atria in an organised way, and their absence is a recognition point */
      const vt = by('Ventricular tachycardia');
      if (vt) {
        const small = pts(vt.path).filter((p, i, a) =>
          i > 0 && i < a.length - 1 && 60 - p[1] >= 2 && 60 - p[1] <= 9 &&
          p[1] <= a[i-1][1] && p[1] <= a[i+1][1]);
        check(`[${label}] the ventricular tachycardia trace shows no P waves`,
              small.length === 0, `${small.length} P-sized bumps drawn`);
      }

      /* a card pointing at a rhythm that does not exist loses its picture
         silently, which is exactly the kind of thing nobody notices */
      const missing = DECKS.flatMap(d => d.cards.filter(c => c.trace)
        .filter(c => !RHYTHMS.some(r => r.name === c.trace))
        .map(c => `${d.id} / "${c.term}" → "${c.trace}"`));
      check(`[${label}] every card trace names a real rhythm`, !missing.length, missing.join(', '));

      /* and the picture actually reaches the screen in Recall */
      const traced = DECKS.flatMap(d => d.cards.filter(c => c.trace && !c.fact).map(c => [d, c]))[0];
      if (traced) {
        go('run', traced[0].id, 'recall');
        vm.runInContext(`session.queue.unshift(DECKS.find(d=>d.id===${JSON.stringify(traced[0].id)})` +
          `.cards.find(c=>c.term===${JSON.stringify(traced[1].term)})); render();`, s);
        check(`[${label}] Recall draws the trace for a rhythm card`,
              /class="ecg cardtrace"/.test(s.__app.innerHTML) && /<path d="M/.test(s.__app.innerHTML),
              'no tracing rendered beside the definition');
      }
    }
  }

  /* Name the Rhythm. The whole mode rests on the tracing being on screen and
     the choices being real alternatives, so check both from the rendered page —
     a question with the right answer but no picture is not this mode at all. */
  for (const d of DECKS.filter(x => modesFor(x).includes('trace'))) {
    go('run', d.id, 'trace');
    const html = s.__app.innerHTML;
    check(`[${label}] ${d.id} trace mode draws a tracing`,
          /class="ecg cardtrace"/.test(html) && /<path d="M/.test(html),
          'no tracing rendered');
    const choices = [...html.matchAll(/onclick="answerTrace\((\d)\)"[\s\S]*?<span>([^<]*)</g)]
      .map(m => m[2].trim());
    check(`[${label}] ${d.id} offers four distinct rhythms`,
          choices.length === 4 && new Set(choices).size === 4, choices.join(' | '));
    /* every choice must be a real card in the deck, not a stray string */
    const terms = new Set(d.cards.map(c => esc(c.term)));
    check(`[${label}] ${d.id} every choice names a deck card`,
          choices.every(c => terms.has(c)), choices.filter(c => !terms.has(c)).join(', '));

    /* a full run must be answerable and must score */
    const n = vm.runInContext('session.qs.length', s);
    check(`[${label}] ${d.id} asks about every traced rhythm`,
          n === d.cards.filter(c => c.trace).length, `${n} questions`);
    let guard = 0;
    while (vm.runInContext('session.i < session.qs.length', s) && guard++ < 40) {
      s.answerTrace(vm.runInContext('session.qs[session.i].answer', s));
      s.nextTrace();
    }
    check(`[${label}] ${d.id} a perfect run scores every rhythm`,
          vm.runInContext('session.score', s) === n,
          `${vm.runInContext('session.score', s)} of ${n}`);
  }

  /* Spot the Segment. The mode is only worth anything if the highlighted band
     lands on the feature it names, and that cannot be eyeballed from the deck
     data — the band comes from ECG_PARTS while the wave comes from pqrst().
     Sample the drawn path inside each band and check the shape is right:
     a wave must leave the baseline, a segment must stay on it. */
  for (const d of DECKS.filter(x => modesFor(x).includes('parts'))) {
    const PARTS = vm.runInContext('ECG_PARTS', s);
    const W = vm.runInContext('PARTW', s);
    const path = vm.runInContext(`"M0,60 " + pqrst(0, ${W}) + pqrst(${W}, ${W})`, s);
    /* sample the polyline, including the quadratic P and T humps */
    const pts = [];
    {
      const t = path.match(/[A-Za-z]|-?\d*\.?\d+/g);
      let i = 0, cmd = '', cur = [0, 0];
      const num = () => parseFloat(t[i++]);
      while (i < t.length) {
        if (/^[A-Za-z]$/.test(t[i])) cmd = t[i++];
        if (cmd === 'M' || cmd === 'L') { cur = [num(), num()]; pts.push(cur); }
        else if (cmd === 'Q') {
          const p0 = cur, c = [num(), num()], p1 = [num(), num()];
          for (let k = 1; k <= 12; k++) {
            const u = k / 12, v = 1 - u;
            pts.push([v*v*p0[0] + 2*v*u*c[0] + u*u*p1[0], v*v*p0[1] + 2*v*u*c[1] + u*u*p1[1]]);
          }
          cur = p1;
        } else i++;
      }
    }
    const excursion = (from, to) => {
      const inBand = pts.filter(p => p[0] >= from * W - 0.5 && p[0] <= to * W + 0.5);
      return inBand.length ? Math.max(...inBand.map(p => Math.abs(p[1] - 60))) : -1;
    };
    let wrong = '';
    for (const p of PARTS) {
      const e = excursion(p.from, p.to);
      if (e < 0) { wrong = wrong || `${p.term}: band covers no part of the trace`; continue; }
      /* a segment is flat baseline; a wave or interval must contain a deflection */
      const flat = /segment$/i.test(p.term);
      if (flat && e > 3 && !wrong) wrong = `${p.term} is a segment but its band covers a ${e.toFixed(0)}-unit deflection`;
      if (!flat && !/point$/i.test(p.term) && e < 6 && !wrong)
        wrong = `${p.term} should contain a deflection but its band is flat`;
    }
    check(`[${label}] ${d.id} each highlight sits on the feature it names`, !wrong, wrong);

    /* the P wave must fall inside the PR interval, and QRS and T inside QT —
       an interval is its parts plus the segment between them */
    const by = t => PARTS.find(p => p.term === t);
    const inside = (a, b) => by(a) && by(b) && by(a).from >= by(b).from - 1e-9 && by(a).to <= by(b).to + 1e-9;
    check(`[${label}] ${d.id} the P wave sits inside the PR interval`, inside('P wave', 'PR interval'));
    check(`[${label}] ${d.id} the QRS and T wave sit inside the QT interval`,
          inside('QRS complex', 'QT interval') && inside('T wave', 'QT interval'));

    go('run', d.id, 'parts');
    const html = s.__app.innerHTML;
    check(`[${label}] ${d.id} parts mode draws a highlighted tracing`,
          /class="parthi"/.test(html) && /class="ecgtrace"/.test(html), 'no highlight rendered');
    const n = vm.runInContext('session.qs.length', s);
    let guard = 0;
    while (vm.runInContext('session.i < session.qs.length', s) && guard++ < 40) {
      s.answerParts(vm.runInContext('session.qs[session.i].answer', s));
      s.nextParts();
    }
    check(`[${label}] ${d.id} a perfect run scores every segment`,
          vm.runInContext('session.score', s) === n && n >= 4, `${vm.runInContext('session.score', s)} of ${n}`);
  }

  /* Labelled anatomical figures.

     The drawing is now a licensed medical illustration rather than something I
     authored, so the old point-in-path check is gone with it: that artwork is
     Inkscape output using relative commands and arc segments, and a parser
     good enough to test it honestly would be a bigger and more fragile thing
     than the check is worth. Label placement was verified by rendering the
     figure with its dots and looking at it, which is the only way anyone could
     have judged it anyway.

     What IS worth holding down mechanically is everything around it: labels
     that collide, a leader pointing nowhere, a missing explanation, a round
     that cannot be played — and the attribution, which is a licence
     obligation and the one thing here with consequences outside the app. */
  /* ---- Name the Highlighted Part ----
     The professor tests this chapter by showing a coloured-in region and asking
     for its name, which runs opposite to the figure mode above. Each region
     names an id or a class in the artwork; the whole question rests on that
     target existing and on the highlight rule reaching it. A region that lights
     nothing still renders a plausible-looking question, so it has to be caught
     here rather than noticed. */
  for (const d of DECKS.filter(x => x.region)) {
    const art = vm.runInContext(`REGIONS[${JSON.stringify(d.region.name)}].art`, s);
    check(`[${label}] ${d.id} the region artwork exists`, !!art, d.region.name);
    if (!art) continue;
    const items = d.region.items;

    /* A labelled diagram answers its own question. */
    check(`[${label}] ${d.id} the region artwork carries no baked-in labels`,
          !/<text[\s>]/.test(art), 'the artwork already names the structures');

    /* Four choices are offered, so there must be four things to choose from. */
    check(`[${label}] ${d.id} has enough regions for a four-way question`,
          items.length >= 4, `only ${items.length}`);

    /* The target must exist in the artwork, as an id or as a class — those are
       exactly what the highlight rule selects. */
    const missing = items.filter(p => {
      if (art.includes('id="' + p.id + '"')) return false;
      /* A class attribute may hold several names — Illustrator leaves its own
         .st0-style classes in place — and CSS matches a TOKEN, not the whole
         attribute. Testing for class="X" exactly said the spine's regions were
         missing when the highlight rule finds them perfectly well. */
      const q = '"' + p.id + '"', mid = ' ' + p.id + '"', pre = '"' + p.id + ' ';
      return !(art.includes(q) || art.includes(mid) || art.includes(pre));
    });
    check(`[${label}] ${d.id} every region names something in the artwork`,
          !missing.length, missing.map(p => p.id).join(', '));

    /* Two regions sharing a target would light together; two sharing a name
       would put the same answer in the list twice. */
    check(`[${label}] ${d.id} no two regions share a target`,
          new Set(items.map(p => p.id)).size === items.length, 'duplicate id');
    check(`[${label}] ${d.id} no two regions share a name`,
          new Set(items.map(p => p.name)).size === items.length, 'duplicate name');

    check(`[${label}] ${d.id} every region carries an explanation`,
          items.every(p => p.about && p.about.length > 15), 'a region has no explanation');

    go('run', d.id, 'region');
    const html = s.__app.innerHTML;

    check(`[${label}] ${d.id} the region figure renders`, /<svg/.test(html), 'no artwork drawn');

    /* The rule must select the element AND its descendants: some targets are a
       group whose child paths each carry their own fill, and a fill on the
       parent does not override that. Dropping the descendant halves of this
       selector would light nothing for the skeleton. */
    const rule = (/<style>([^<]*)<\/style>/.exec(html) || [])[1] || '';
    check(`[${label}] ${d.id} the highlight rule reaches descendants`,
          / \*\{|\ \*,/.test(rule) || /#[^,]+ \*/.test(rule),
          `rule was: ${rule.slice(0, 90)}`);
    check(`[${label}] ${d.id} the highlight rule beats the artwork's own fill`,
          /fill:[^;]*!important/.test(rule), 'without !important an inline fill wins');

    /* Four buttons, one right answer, and the right answer among them. */
    const btns = (html.match(/<button class="choice /g) || []).length;
    check(`[${label}] ${d.id} the question offers four choices`, btns === 4, `got ${btns}`);
    const answer = vm.runInContext('session.choices[session.answer]', s);
    const target = vm.runInContext('session.order[session.i]', s);
    check(`[${label}] ${d.id} the marked answer is the highlighted region`,
          answer === (items.find(p => p.id === target) || {}).name,
          `marked ${answer} for ${target}`);

    /* Distractors must come from this diagram, so a wrong answer is always a
       structure that really does sit near the right one. */
    const names = new Set(items.map(p => p.name));
    const choices = vm.runInContext('JSON.stringify(session.choices)', s);
    check(`[${label}] ${d.id} every choice is a region of this diagram`,
          JSON.parse(choices).every(c => names.has(c)), choices);

    /* Attribution is a licence obligation, not a courtesy. */
    const credit = (/<p class="figcredit">([\s\S]*?)<\/p>/.exec(html) || [])[1] || '';
    check(`[${label}] ${d.id} the diagram names its source`,
          /commons\.wikimedia\.org|href=/.test(credit) && credit.replace(/<[^>]*>/g, '').trim().length > 20,
          'no attribution rendered beneath the figure');
    if (!/public domain|CC0/i.test(credit))
      check(`[${label}] ${d.id} a licensed diagram links its licence`,
            /creativecommons\.org/.test(credit), 'licence link missing');

    /* The professor's emphasis is carried by position: this mode goes first,
       ahead of Recall, and wears the accent border. */
    go('deck', d.id);
    const modes = s.__app.innerHTML;
    const first = (/<button class="mode([^"]*)" onclick="go\('run','[^']*','([^']*)'\)/.exec(modes) || []);
    check(`[${label}] ${d.id} a diagram mode comes first`,
          first[2] === 'label' || first[2] === 'region', `first was ${first[2]}`);
    check(`[${label}] ${d.id} the diagram mode is marked out`, /hot/.test(first[1] || ''), 'no accent border');
  }

  /* ---- LABELLED FIGURES ---------------------------------------------------

     A deck may carry several. `label` is the first, kept so decks written
     before this still work, and `labels` holds the rest; each becomes its own
     entry in the deck menu.

     The checks that matter here are about PROPORTIONS and TIMING, because both
     broke the moment figures stopped being inline SVG. An SVG carries a viewBox
     and lays out instantly. A raster carries neither a viewBox nor any size
     until the browser decodes it — so it needs data-w/data-h to avoid being
     squashed to a square, and it needs a re-layout on load or the first,
     uncached paint measures zero height and silently drops every pin. Cached,
     it looks perfect, which is exactly how that would have shipped. */
  for (const d of DECKS.filter(x => x.label || (x.labels || []).length)) {
    const figs = [].concat(d.label || [], d.labels || []);
    for (const f of figs) {
      const q = JSON.stringify(f.name);
      const art = vm.runInContext(`REGIONS[${q}] && REGIONS[${q}].art`, s);
      check(`[${label}] ${d.id}/${f.name} the artwork exists`, !!art, f.name);
      if (!art) continue;

      const ratio = vm.runInContext(`figRatio(REGIONS[${q}].art)`, s);
      check(`[${label}] ${d.id}/${f.name} the artwork declares its proportions`,
            !!ratio, 'no viewBox and no data-w/data-h, so the figure renders squashed');

      if (/^<img/.test(String(art).trim()))
        check(`[${label}] ${d.id}/${f.name} a raster figure lays out again once it loads`,
              /bitmap\.addEventListener\('load'/.test(srcCss),
              'without this the first uncached paint drops every pin');

      const off = f.items.filter(p => !(p.x >= 1 && p.x <= 99 && p.y >= 1 && p.y <= 99));
      check(`[${label}] ${d.id}/${f.name} every pin sits on the figure`,
            !off.length, off.map(p => p.id).join(', '));
      check(`[${label}] ${d.id}/${f.name} every pin carries an explanation`,
            f.items.every(p => p.about && p.about.length > 15), 'a pin has no explanation');
      check(`[${label}] ${d.id}/${f.name} every pin is in a group`,
            f.items.every(p => p.group), 'a pin with no group cannot be put on a screen');
      const ids = f.items.map(p => p.id);
      check(`[${label}] ${d.id}/${f.name} pin ids are unique`,
            new Set(ids).size === ids.length, 'a duplicate id would make two slots one');
    }

    /* One mode, however many figures. A dozen near-identical rows in the deck
       menu would bury every other mode, so the figures live behind a switcher
       inside the mode instead. */
    go('deck', d.id);
    const menu = s.__app.innerHTML;
    check(`[${label}] ${d.id} the figures share a single mode`,
          (menu.match(/'label(:[0-9]+)?'\)/g) || []).length === 1,
          'expected exactly one label mode entry in the deck menu');

    if (figs.length > 1) {
      /* Each figure needs a tab, or it cannot be reached at all. */
      go('run', d.id, 'label');
      const run = s.__app.innerHTML;
      const tabs = (run.match(/class="lfigtab/g) || []).length;
      check(`[${label}] ${d.id} every figure has a switcher tab`,
            tabs === figs.length, `${tabs} tabs for ${figs.length} figures`);
      check(`[${label}] ${d.id} every figure is named for its tab`,
            figs.every(f => f.title && f.title.length > 2),
            'a figure with no title would show as "Figure n"');

      /* Progress must count every figure, not just the one on screen. */
      const total = figs.reduce((n, f) => n + f.items.length, 0);
      check(`[${label}] ${d.id} progress spans all the figures`,
            run.includes('/' + total) || run.includes('0/' + total),
            `session bar should count to ${total}`);
    }
  }


  for (const d of DECKS.filter(x => x.figure)) {
    /* a figure entry carries its artwork, caption and credit — the drawing is
       the `art` field, not the entry itself */
    const svg = vm.runInContext(`FIGURES[${JSON.stringify(d.figure.name)}].art`, s);
    check(`[${label}] ${d.id} the ${d.figure.name} figure exists`, !!svg);
    if (!svg) continue;
    const P = d.figure.parts;

    check(`[${label}] ${d.id} the figure carries no baked-in labels`,
          !/<text[s>]/.test(svg), 'the artwork already names the structures');

    /* dots are 5.2% of figure WIDTH, so centres must be that far apart in
       width-relative units or they overlap on screen */
    const box = /viewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(svg);
    const ratio = box ? Number(box[2]) / Number(box[1]) : 1;
    let tooClose = '';
    for (let i = 0; i < P.length; i++) for (let j = i + 1; j < P.length; j++) {
      const dx = P[i].x - P[j].x, dy = (P[i].y - P[j].y) * ratio;
      const gap = Math.hypot(dx, dy);
      if (gap < 5.2 && !tooClose) tooClose = `${P[i].id} and ${P[j].id} are ${gap.toFixed(2)}% apart`;
    }
    check(`[${label}] ${d.id} no two labels overlap`, !tooClose, tooClose);

    /* every label must sit on the figure, and any leader must land on it too */
    const off = P.filter(p => p.x < 2 || p.x > 98 || p.y < 2 || p.y > 98)
      .concat(P.filter(p => p.to && (p.to[0] < 2 || p.to[0] > 98 || p.to[1] < 2 || p.to[1] > 98)));
    check(`[${label}] ${d.id} every label and leader stays on the figure`,
          !off.length, off.map(p => p.id).join(', '));

    /* a leader that ends where it starts points at nothing */
    const stub = P.filter(p => p.to && Math.hypot(p.x - p.to[0], p.y - p.to[1]) < 2);
    check(`[${label}] ${d.id} no leader is a stub`, !stub.length, stub.map(p => p.id).join(', '));

    check(`[${label}] ${d.id} every label carries an explanation`,
          P.every(p => p.about && p.about.length > 15), 'a label has no explanation');

    go('run', d.id, 'figure');
    const html = s.__app.innerHTML;
    /* The dots are positioned in percentages of the container, so the container
       must have the artwork's own aspect ratio. Get that wrong and the SVG
       letterboxes inside the box while every label stays put — the whole set
       slides off the drawing by the size of the gap, which is exactly what
       happened when a second figure with a different shape arrived. */
    const boxAspect = (/class="figure" style="aspect-ratio:([\d.]+)\/([\d.]+)"/.exec(html) || []).slice(1);
    check(`[${label}] ${d.id} the figure box matches the artwork's aspect ratio`,
          boxAspect.length === 2 && box &&
          Math.abs(Number(boxAspect[0]) / Number(boxAspect[1]) - Number(box[1]) / Number(box[2])) < 0.001,
          `box ${boxAspect.join(':')} against viewBox ${box ? box[1] + ':' + box[2] : '?'}`);

    check(`[${label}] ${d.id} the figure renders with its dots`,
          /<svg/.test(html) && (html.match(/class="dot /g) || []).length === P.length,
          'figure or dots missing');
    check(`[${label}] ${d.id} leaders render for the labels that declare one`,
          (html.match(/<line x1=/g) || []).length === P.filter(p => p.to).length,
          'leader count does not match');

    /* Credit is a test rather than a good intention, because for a licensed
       figure it is an obligation. Every figure must name its source; one that
       is NOT public domain must additionally link the licence it is used
       under, since that is what the licence itself asks for. */
    const credit = (/<p class="figcredit">([\s\S]*?)<\/p>/.exec(html) || [])[1] || '';
    check(`[${label}] ${d.id} the diagram names its source`,
          /commons\.wikimedia\.org|href=/.test(credit) && credit.replace(/<[^>]*>/g, '').trim().length > 20,
          'no attribution rendered beneath the figure');
    if (!/public domain/i.test(credit))
      check(`[${label}] ${d.id} a licensed diagram links its licence`,
            /creativecommons\.org\/licenses/.test(credit),
            'figure is not public domain but carries no licence link');

    let guard = 0;
    while ($('session.i') < P.length && guard++ < 40) {
      s.pickPart($('session.order[session.i]')); s.nextPart();
    }
    check(`[${label}] ${d.id} a perfect round scores every structure`,
          $('session.score') === P.length, `${$('session.score')} of ${P.length}`);
  }

  /* electrode-placement decks: every electrode must be reachable, uniquely
     positioned, and inside the figure */
  for (const d of DECKS.filter(x => x.chest)) {
    const es = d.electrodes || [];
    check(`[${label}] ${d.id} has all 10 electrodes`, es.length === 10, `found ${es.length}`);
    check(`[${label}] ${d.id} has 4 limb + 6 chest`,
          es.filter(e => e.limb).length === 4 && es.filter(e => !e.limb).length === 6,
          `${es.filter(e => e.limb).length} limb / ${es.filter(e => !e.limb).length} chest`);
    check(`[${label}] ${d.id} electrode ids unique`,
          new Set(es.map(e => e.id)).size === es.length, 'duplicate id');
    const bad = es.filter(e => !(e.x > 2 && e.x < 98 && e.y > 2 && e.y < 98) || !e.landmark);
    check(`[${label}] ${d.id} electrodes positioned and described`, bad.length === 0,
          bad.map(e => e.id).join(', '));
    /* Dots are 5.2% of figure WIDTH, so centres must sit at least that far
       apart in width-relative units. y is a % of height, and the figure is
       200x240, so a vertical 1% spans 1.2x what a horizontal 1% does.
       Scale-free: holds at every screen size, which fixed px would not. */
    const DOT = 5.2;
    let tooClose = '';
    for (let i = 0; i < es.length; i++) for (let j = i + 1; j < es.length; j++) {
      const dx = es[i].x - es[j].x, dy = (es[i].y - es[j].y) * 1.2;
      const gap = Math.hypot(dx, dy);
      if (gap < DOT && !tooClose) tooClose = `${es[i].id}/${es[j].id} only ${gap.toFixed(2)}% apart`;
    }
    check(`[${label}] ${d.id} no overlapping electrode dots`, !tooClose, tooClose);

    /* a full placement round scores every electrode */
    go('run', d.id, 'chest');
    let guard = 0;
    while ($('session.i') < es.length && guard++ < 40) {
      s.pickLead($('session.order[session.i]')); s.nextLead();
    }
    check(`[${label}] ${d.id} placement playthrough scores 10/10`,
          $('session.score') === es.length, `scored ${$('session.score')}`);
  }

  /* hand-written questions */
  let badWritten = 0;
  for (const d of DECKS) for (const q of d.questions || []) {
    if (!q.choices || q.choices.length !== 4 || !Number.isInteger(q.answer)
        || q.answer < 0 || q.answer > 3 || new Set(q.choices).size !== 4) badWritten++;
  }
  check(`[${label}] hand-written questions well formed`, badWritten === 0, `${badWritten} bad`);

  /* Recall shows the definition and asks you to type the term, so a card whose
     "term" is really a question stub ("Where protein synthesis happens") is
     unanswerable there. Those must be marked `fact: true`, which keeps them in
     flashcards and matching but takes them out of Recall. */
  /* Two shapes give a topic heading away. A question word or a trailing "?" is
     unambiguous. The "<heading> of <thing>" form needs a curated first-word
     list, not a general "X of Y" rule — "Conservation of energy" and "Citric
     acid cycle" are real names, so a blanket rule would force bad renames.
     This list grew from a manual audit; topic-vs-term stays a judgment call. */
  const STUB = /^(where|how|what|which|why|when)\b|\?$|^(size|parts|forms|uses|steps|inputs|products|order|reasons|types|kinds|causes|effects|purpose|number|control|structure|role|function|nature|storage) of\b/i;
  let stubbed = '';
  for (const d of DECKS) for (const c of recallableCards(d)) {
    if (STUB.test(c.term) && !stubbed) stubbed = `${d.id} / "${c.term}" — mark it fact: true`;
  }
  check(`[${label}] no question-stub terms reach Recall`, !stubbed, stubbed);

  /* Recall makes you type the term, so a compound list is a punishing answer.
     An "&" (or " and ") marks a term whose parts are all needed — "Pores,
     channels & carriers" — and only the first comma-piece is ever accepted,
     which no one could guess. Those belong in flashcards/matching, not Recall.
     Commas ALONE are different: they list alternative forms of one term
     ("mega-, megalo-"), and any single form is accepted, so they are fine. */
  const unwieldy = [];
  for (const d of DECKS) for (const c of recallableCards(d)) {
    if (/&| and /.test(c.term))
      unwieldy.push(`${d.id} / "${c.term}" — compound list, mark it fact: true`);
    else if (c.term.length > 40 && /,/.test(c.term))
      unwieldy.push(`${d.id} / "${c.term}" (${c.term.length} chars)`);
  }
  check(`[${label}] no compound-list Recall answers`, !unwieldy.length, unwieldy.join('\n      '));

  /* Decks are allowed — encouraged, even — to cover the same ground in their own
     words, so shared terms generally may differ. The chest leads are the one
     exception: the six placements were copied verbatim into the test review so
     both decks teach the same landmarks, and two decks quietly disagreeing about
     where V4 goes is the kind of thing you only discover in a lab practical. */
  const leadDef = t => (DECKS.find(d => d.id === 'ekg-leads') || { cards: [] })
    .cards.find(c => c.term === t);
  const drift = [];
  for (const c of (DECKS.find(d => d.id === 'ekg-test-review') || { cards: [] }).cards) {
    if (!/^V[1-6]$/.test(c.term)) continue;
    const src = leadDef(c.term);
    if (!src) drift.push(`${c.term} is missing from ekg-leads`);
    else if (src.def !== c.def) drift.push(`${c.term}: "${c.def}" vs ekg-leads "${src.def}"`);
  }
  check(`[${label}] the two decks agree on where the chest leads go`,
        !drift.length, drift.join('\n      '));

  /* A Recall definition must not contain its own answer. "Lead II strip"
     defined with "Lead II" in the prompt, or "Large square" defined as "five
     large squares = 1.0 second", is a typing exercise rather than a test.

     Unlike the trailing-trivia heuristics below, this one is safe because it is
     narrow: it looks for the WHOLE term, not any word of it, and strips the
     redundant category tail first so "Tricuspid valve" is judged on
     "Tricuspid" alone. Run across every deck it flagged five cards, all of
     them real leaks and none of them defensible. Detail that only makes sense
     once you have named the thing belongs in `note`, which shows after
     answering. */
  const TAIL = /\s+(regions?|cavit(?:y|ies)|planes?|tissues?|glands?|cells?|diseases?|disorders?|syndromes?|systems?|mutations?|transmission|orders?|directives?|valves?)$/i;
  const leaks = [];
  for (const d of DECKS) for (const c of recallableCards(d)) {
    const def = c.def.toLowerCase();
    /* comma-separated alternatives are each answerable, so each must stay hidden */
    for (const form of c.term.split(',').map(x => x.replace(TAIL, '').trim())) {
      if (form.length > 3 && def.includes(form.toLowerCase())) {
        leaks.push(`${d.id} / "${c.term}" — the definition contains "${form}"`);
        break;
      }
    }
  }
  check(`[${label}] no definition gives away its own answer`, !leaks.length,
        leaks.join('\n      '));

  /* Two more ways a definition can hand over the answer, both found by reading
     rather than by this suite, which is why they are here now.

     ONE: an `also` form is an accepted answer, so a definition that contains
     one can be read straight off. "CAM" defined as "complementary alternative
     medicine, treatment offered alongside..." lets you type the alias without
     knowing anything. The fix is never to drop the `also` — a reader who
     types the real synonym deserves the mark — but to keep the synonym out of
     the definition. Detail like that belongs in `note`.

     TWO: a definition can spell the term out in pieces. "Gastroenterology"
     defined as "the study of the stomach and intestines, built from gastr/o,
     enter/o and -ology" never contains the word, so the check above passes,
     yet the parts assemble it in front of you. Catching it means looking for
     cited word parts whose letters sit inside the term.

     Both are scoped to the current term and later. Older decks carry a
     backlog of the first kind — 33 cards across Term 1 — and finished
     chapters are left as they are, the same convention the choices auditor
     uses. The rule is that the count goes down, never up. */
  const liveDeck = d => (Number(d.termNo) || 1) >= TERM_REAL;
  const letters = s => String(s).toLowerCase().replace(/[^a-z]/g, '');
  const aliasLeaks = [], partLeaks = [];
  for (const d of DECKS.filter(liveDeck)) for (const c of recallableCards(d)) {
    const def = c.def.toLowerCase();
    for (const alt of (c.also || [])) {
      const form = alt.replace(TAIL, '').trim();
      if (form.length > 3 && def.includes(form.toLowerCase())) {
        aliasLeaks.push(`${d.id} / "${c.term}" — the definition contains the accepted alias "${alt}"`);
        break;
      }
    }
    /* a cited word part is one written with a slash, or led by a hyphen */
    const cited = [...c.def.matchAll(/[A-Za-z]{2,}\/[A-Za-z]+|(?:^|[\s(])-[A-Za-z]{3,}/g)]
      .map(m => letters(m[0])).filter(p => p.length >= 4);
    const term = letters(c.term);
    const spelling = cited.filter(p => term.includes(p));
    if (spelling.length)
      partLeaks.push(`${d.id} / "${c.term}" — the definition spells it out as ${spelling.join(' + ')}`);
  }
  check(`[${label}] no definition contains an accepted alias`, !aliasLeaks.length,
        aliasLeaks.join('\n      '));
  check(`[${label}] no definition spells out its own term in word parts`, !partLeaks.length,
        partLeaks.join('\n      '));

  /* No automated check for "definition trails off into trivia". Flagging a
     semicolon with a long tail was tried and over-fired badly: "pelvic cavity —
     the space formed by the hip bones; contains reproductive and excretory
     organs" is a two-part definition, and the transport cards deliberately read
     category; mechanism; example. Whether a trailing clause helps identify the
     term is a judgment call, and a check that forces rewrites of good
     definitions to stay green is worse than no check. Detail that genuinely
     does not belong in the prompt goes in `note`, which shows after answering. */

  /* This app is shared with classmates, so nothing on a card may address the
     one person who built it. "Your notes say…", "worth checking your slides",
     or a `source` naming a file path on somebody's disk all read as noise to
     everyone else — and a source line is displayed on every deck screen.
     Second person is fine in the ordinary instructional sense ("you judge a
     segment by its shape"); what is banned is pointing at private material. */
  const PRIVATE = /\byour (?:notes?|slides?|chapter|study guide|instructor|course materials)\b|\bin your \w+ notes\b|Notes\/TERM|Assets\//i;
  const personal = [];
  for (const d of DECKS) {
    if (PRIVATE.test(d.source || '')) personal.push(`${d.id} source: "${d.source}"`);
    for (const c of d.cards) {
      if (PRIVATE.test(c.note || '')) personal.push(`${d.id} / "${c.term}" note`);
      if (PRIVATE.test(c.def)) personal.push(`${d.id} / "${c.term}" definition`);
    }
    for (const q of d.questions || [])
      if (PRIVATE.test(q.why || '') || PRIVATE.test(q.q || ''))
        personal.push(`${d.id} question: "${String(q.q).slice(0, 40)}…"`);
  }
  check(`[${label}] nothing addresses one reader's private material`, !personal.length,
        personal.join('\n      '));

  /* A note is read by every classmate, and it is the one place on a card where
     it is easy to slip out of teaching and into bookkeeping. "The study guide
     lists this one twice, so this card carries both halves" explains the deck
     to someone who has never seen how the deck was built and cannot act on the
     answer either way. Nicholas asked for these to be barred outright: a note
     must be about the material, not about the artefact or about a document
     only some readers hold.

     Deck notes are exempt. "This deck only covers the slides" is orientation
     that every reader needs before they start, and it is about coverage rather
     than construction. Sources are exempt too, since a card may fairly say the
     textbook and the slides disagree — both are documents the whole class has. */
  const META = [
    [/\bthis (card|deck)\b/i, "talks about itself"],
    [/\b(these|those) (cards|decks)\b/i, "talks about the deck"],
    [/\bboth halves\b/i, "describes how the card was assembled"],
    [/\bcarr(ies|y) both\b/i, "describes how the card was assembled"],
    [/\blists? (this|it)( one)? twice\b/i, "bookkeeping about the source"],
    [/\bdefines? (this|it) twice\b/i, "bookkeeping about the source"],
    [/\bthe (study guide|shared notes|test review)\b/i, "points at a document not every reader holds"],
    [/\bshared (class )?notes\b/i, "points at a document not every reader holds"],
    [/\b(accepted|answered) here\b/i, "describes what the app will mark right"],
    [/\bare accepted\b/i, "describes what the app will mark right"],
    [/\bthe quiz (format|needs)\b/i, "describes the quiz rather than the material"],
  ];
  const meta = [];
  for (const d of DECKS) {
    const flag = (where, text) => {
      if (!text) return;
      for (const [re, why] of META)
        if (re.test(text)) { meta.push(`${d.id} / ${where} — ${why}: "${text.slice(0, 90)}…"`); return; }
    };
    for (const c of d.cards) flag(`"${c.term}" note`, c.note);
    for (const q of d.questions || []) flag(`question "${String(q.q).slice(0, 34)}…"`, q.why);
  }
  check(`[${label}] no note explains the deck instead of the material`, !meta.length,
        meta.join('\n      '));

  /* A definition has to define. "Torticollis — wryneck" renames the term with a
     word just as obscure, and a reader who did not know the first will not know
     the second either; Nicholas hit exactly that card mid-study and called it
     nonsensical, which it was.

     The rule is narrow on purpose, because most one-word definitions in this app
     are correct. A word part IS its gloss — arthr/o means joint and there is
     nothing to add — and an abbreviation IS its expansion. So both are exempt,
     and what is left is ordinary terms, where one word is never enough. Two is
     the floor rather than something more ambitious: "Clavicle — the collarbone"
     is a good card, and a rule that forced it to grow would be churn.

     FACT CARDS ARE EXEMPT TOO, added 2026-12-01. The defect this rule exists to
     catch is a TERM glossed with another name, where the reader who did not know
     the first will not know the second. A fact card has no term — it has a
     question — and the answer to a question is sometimes one word. "What the
     sodium-potassium pump requires a constant supply of" is answered by "ATP",
     and there is nothing to add to that.

     The rule did fire on nine such cards in the nervous system decks, and the
     expansions written to satisfy it were padding. His instruction: "if an
     answer is one word and it's the correct answer, then you can just leave it,
     adding more words to an answer that only needs one word is doing work we
     don't need to." */
  const partLike = t => /\/|^-|-$/.test(t);
  const abbrevLike = t => { const first = String(t).split(',')[0].trim();
    return first.length <= 5 && !/\s/.test(first); };
  const thin = [];
  for (const d of DECKS) for (const c of d.cards) {
    if (c.fact || partLike(c.term) || abbrevLike(c.term)) continue;
    if (String(c.def).trim().split(/\s+/).length < 2)
      thin.push(`${d.id} / "${c.term}" — defined only as "${c.def}"`);
  }
  check(`[${label}] no definition merely renames its term`, !thin.length,
        thin.join('\n      '));

  /* No deck may define the same term twice, and no two Recall cards may reduce
     to the same typed answer — "DNA" and "DNA", or two terms differing only in
     a parenthetical. Either way the second card is unanswerable: whatever you
     type is graded against one card while the other still waits in the queue. */
  const collisions = [];
  for (const d of DECKS) {
    const byTerm = {}, byTyped = {};
    for (const c of d.cards) {
      const t = c.term.toLowerCase();
      if (byTerm[t]) collisions.push(`${d.id} defines "${c.term}" twice`);
      byTerm[t] = 1;
      if (c.fact) continue;
      const typed = c.term.toLowerCase().replace(/\(.*?\)/g, '').replace(/[^a-z0-9]/g, '');
      if (byTyped[typed]) collisions.push(`${d.id}: "${byTyped[typed]}" and "${c.term}" take the same answer`);
      byTyped[typed] = c.term;
    }
  }
  check(`[${label}] no duplicate or colliding terms in a deck`, !collisions.length,
        collisions.join('\n      '));

  /* Plural tolerance must never let one typed answer satisfy two cards. If two
     terms in a deck collapse to the same singular, the second is unanswerable —
     the same trap the duplicate check above exists to prevent. */
  {
    const dp = w => w.replace(/ies$/, 'y').replace(/(ss|[sxz]|ch|sh)es$/, '$1').replace(/([^s])s$/, '$1');
    /* top-level `const` in a vm script never lands on the context object */
    const alternatives = vm.runInContext('alternatives', s);
    const normalize = vm.runInContext('normalize', s);
    const merged = [];
    for (const d of DECKS) {
      const seen = new Map();
      for (const c of recallableCards(d)) {
        for (const a of alternatives(c)) {
          const k = dp(normalize(a));
          if (!k) continue;
          if (seen.has(k) && seen.get(k) !== c.term)
            merged.push(`${d.id}: "${seen.get(k)}" and "${c.term}" both answer to "${k}"`);
          seen.set(k, c.term);
        }
      }
    }
    check(`[${label}] no two cards collapse to the same plural form`, !merged.length,
          merged.join('\n      '));
  }

  /* The answer the app displays must always be accepted when typed back. This
     is the invariant that a comma in a term name ("Pores, channels & carriers")
     used to break, trapping the card in an unclearable loop. */
  let unacceptable = '';
  for (const d of DECKS) for (const c of d.cards) {
    if (judge(c.term, c) !== 'exact' && !unacceptable) unacceptable = `${d.id} / "${c.term}"`;
  }
  check(`[${label}] every card accepts its own term`, !unacceptable, unacceptable);

  /* spelling is graded strictly — one wrong letter is wrong */
  const card = (deck, term) => DECKS.find(d => d.id === deck).cards.find(c => c.term === term);
  const spelling = [
    ['mt1-roots', 'abdomin/o', 'abdomino', 'exact'],
    ['mt1-roots', 'abdomin/o', 'ABDOMIN O', 'exact'],
    ['mt1-suffixes', '-algia', 'algia', 'exact'],
    ['mt1-suffixes', '-ac, -al, -ar, -ary, -ic, -ous', '-al', 'exact'],
    ['mt1-terms', 'hemorrhage', 'hemorage', 'wrong'],
    ['mt1-terms', 'appendectomy', 'appendecomy', 'wrong'],
    ['mt1-prefixes', 'hyper-', 'hypo-', 'wrong'],
    ['mt1-suffixes', '-ostomy', '-otomy', 'wrong'],
    ['mt1-terms', 'hypertension', 'hypotension', 'wrong'],
    ['bio-ch3', 'Metaphase', 'Anaphase', 'wrong'],
    ['mt1-roots', 'gastr/o', '', 'wrong'],
    /* "valve" is redundant when the definition already says valve, so the bare
       name counts — same rule that lets "Hypogastric" stand for the region.
       The four valve names stay distinct, so nothing else claims them. */
    ['heart-anatomy', 'Tricuspid valve', 'Tricuspid', 'exact'],
    ['heart-anatomy', 'Mitral valve', 'Mitral', 'exact'],
    ['heart-anatomy', 'Aortic valve', 'Aortic', 'exact'],
    ['heart-anatomy', 'Mitral valve', 'Tricuspid', 'wrong'],
    /* Plural and singular are the same word — an inflection, not a misspelling.
       Strict spelling still decides everything else. */
    ['bio-ch4', 'Enzyme', 'enzymes', 'exact'],
    ['bio-ch4', 'Enzyme', 'Enzyme', 'exact'],
    ['bio-ch4', 'Enzyme', 'enzime', 'wrong'],
    ['bio-ch4', 'Enzyme', 'enzymess', 'wrong'],
    ['mt1-terms', 'hemorrhage', 'hemorages', 'wrong'],
    ['heart-anatomy', 'Pulmonary veins', 'pulmonary vein', 'exact'],
    /* Vertical/horizontal and Y/X name the same two lines, so either is taken.
       Crossing them is still wrong — vertical is Y, and X is the horizontal one. */
    ['ekg-basics', 'Vertical axis, Y axis', 'Y axis', 'exact'],
    ['ekg-basics', 'Vertical axis, Y axis', 'Vertical axis', 'exact'],
    ['ekg-basics', 'Vertical axis, Y axis', 'X axis', 'wrong'],
    ['ekg-basics', 'Horizontal axis, X axis', 'X axis', 'exact'],
    ['ekg-basics', 'Horizontal axis, X axis', 'Y axis', 'wrong'],
  ];
  const deckOf = id => DECKS.find(d => d.id === id);
  for (const [deck, term, typed, want] of spelling) {
    const got = judge(typed, card(deck, term), deckOf(deck));
    check(`[${label}] spelling "${typed}" vs ${term}`, got === want, `wanted ${want}, got ${got}`);
  }

  /* A term ending in a category word accepts the short form, but only when no
     other card in the deck answers to it. */
  const shortCases = [
    /* redundant: the definition already says "region" / "plane" */
    ['mt2-overview', 'Hypogastric region', 'Hypogastric', 'exact'],
    ['mt2-overview', 'Hypogastric region', 'Hypogastric region', 'exact'],
    ['mt2-overview', 'Umbilical region', 'Umbilical', 'exact'],
    ['mt2-overview', 'Iliac regions', 'Iliac', 'exact'],
    ['mt2-overview', 'Sagittal plane', 'Sagittal', 'exact'],
    /* NOT redundant: the definition never uses the category word */
    ['mt2-overview', 'Genetic mutation', 'Genetic', 'wrong'],
    ['mt2-overview', 'Genetic disorder', 'Genetic', 'wrong'],
    ['mt2-overview', 'Adipose tissue', 'Adipose', 'wrong'],
    ['mt2-overview', 'Organic disorder', 'Organic', 'wrong'],
    /* redundant, but the short form is another card — still blocked */
    ['mt2-overview', 'Dorsal cavity', 'Dorsal', 'wrong'],
    ['mt2-overview', 'Ventral cavity', 'Ventral', 'wrong'],
    ['mt2-overview', 'Parietal peritoneum', 'Parietal', 'wrong'],
    /* still strict on actual spelling */
    ['mt2-overview', 'Hypogastric region', 'Hypergastric', 'wrong'],
    ['mt2-overview', 'Epigastric region', 'Hypogastric', 'wrong'],
    /* a fraction glyph is typeable as ASCII, and the bare word is NOT enough */
    ['ekg-basics', 'Sensitivity ½', 'Sensitivity 1/2', 'exact'],
    ['ekg-basics', 'Sensitivity ½', 'sensitivity 1/2', 'exact'],
    ['ekg-basics', 'Sensitivity ½', 'Sensitivity ½', 'exact'],
    ['ekg-basics', 'Sensitivity ½', 'Sensitivity', 'wrong'],
    ['ekg-basics', 'Sensitivity ½', 'Sensitivity 2', 'wrong'],
    ['ekg-basics', 'Sensitivity 2', 'Sensitivity 2', 'exact'],
    ['ekg-basics', 'Sensitivity 2', 'Sensitivity 1/2', 'wrong'],
  ];

  /* A fraction must carry meaning, not vanish. Dropping the glyph from the term
     must NOT still be accepted — that is exactly how "Sensitivity ½" came to
     accept a bare "sensitivity" while rejecting the correct "Sensitivity 1/2". */
  let swallowed = '';
  for (const d of DECKS) for (const c of recallableCards(d)) {
    if (!/[½¼¾⅓⅔]/.test(c.term)) continue;
    const stripped = c.term.replace(/[½¼¾⅓⅔]/g, '').trim();
    if (stripped && judge(stripped, c, d) === 'exact' && !swallowed)
      swallowed = `${d.id} / "${c.term}" also accepts "${stripped}" — the fraction is being ignored`;
  }
  check(`[${label}] a fraction in a term is not ignored`, !swallowed, swallowed);
  for (const [deck, term, typed, want] of shortCases) {
    const c = card(deck, term);
    if (!c) { check(`[${label}] short form: ${term} exists`, false, 'card missing'); continue; }
    const got = judge(typed, c, deckOf(deck));
    check(`[${label}] short form "${typed}" vs ${term} -> ${want}`, got === want, `got ${got}`);
  }

  /* The invariant that matters: every displayed answer is still accepted, and
     no short form silently answers a DIFFERENT card in the same deck. */
  let hijack = '';
  for (const d of DECKS) for (const c of recallableCards(d)) {
    const sf = /\s+(regions?|cavit(?:y|ies)|planes?|tissues?|glands?|cells?|diseases?|disorders?|syndromes?|systems?|mutations?|transmission|orders?|directives?)$/i.exec(c.term);
    if (!sf) continue;
    const short = c.term.slice(0, sf.index).trim();
    if (judge(short, c, d) !== 'exact') continue;          /* not accepted anyway */
    const other = d.cards.find(o => o !== c && judge(short, o, d) === 'exact');
    if (other && !hijack)
      hijack = `${d.id}: "${short}" answers both "${c.term}" and "${other.term}"`;
  }
  check(`[${label}] no short form answers two cards`, !hijack, hijack);

  /* the short form is only accepted when the definition supplies the word */
  let notRedundant = '';
  for (const d of DECKS) for (const c of recallableCards(d)) {
    const sf = /\s+(regions?|cavit(?:y|ies)|planes?|tissues?|glands?|cells?|diseases?|disorders?|syndromes?|systems?|mutations?|transmission|orders?|directives?)$/i.exec(c.term);
    if (!sf) continue;
    const short = c.term.slice(0, sf.index).trim();
    const supplied = c.def.toLowerCase().includes(sf[1].toLowerCase().slice(0, 5));
    if (!supplied && judge(short, c, d) === 'exact' && !notRedundant)
      notRedundant = `${d.id}: "${c.term}" accepts "${short}" but its definition never says "${sf[1]}"`;
  }
  check(`[${label}] short form only where the definition repeats the word`,
        !notRedundant, notRedundant);
  /* ── Word parts say which kind of part they want ───────────────────────────
     A combining form, a suffix and a prefix all answer to a one-word gloss.
     "sugar" is glyc/o, and gluc/o sits two cards away meaning glucose, so a
     prompt that only says "sugar" has more than one defensible answer typed
     into it. The shape of the term declares the kind, and Recall now says it.
     The kind is part of the answer's form, not part of its meaning, so saying
     it removes an ambiguity from the question without giving the card away. */
  {
    const askFor = vm.runInContext('askFor', s);
    const partKind = vm.runInContext('partKind', s);
    check(`[${label}] the word-part detector is reachable`,
          typeof askFor === 'function' && typeof partKind === 'function');

    const kinds = [
      ['glyc/o', 'combining form'], ['abdomin/o', 'combining form'],
      ['periton/eo', 'combining form'], ['chol/e', 'combining form'],
      ['-algia', 'suffix'], ['-pathy', 'suffix'], ['-ac', 'suffix'],
      ['ab-', 'prefix'], ['dextro-', 'prefix'], ['oto-', 'prefix'],
      /* a slash inside running text is punctuation, not a combining form */
      ['Electrocardiogram (ECG/EKG)', null], ['ST elevation / depression', null],
      ['Mitral valve', null], ['Hypogastric region', null], ['90/10', null],
    ];
    for (const [token, want] of kinds)
      check(`[${label}] "${token}" reads as ${want || 'not a word part'}`,
            partKind(token) === want, `got ${partKind(token)}`);

    /* a term listing two kinds has no single name for what it wants */
    const mixed = DECKS.flatMap(d => d.cards || [])
      .find(c => c.term === 'pneum/o, pneumon/o, pneu-');
    if (mixed) check(`[${label}] a term spanning two kinds asks for a word part`,
                     askFor(mixed) === 'word part', `got ${askFor(mixed)}`);

    /* Every word-part card is labelled, unless its own definition already names
       the kind — "the suffix meaning disease" would otherwise stutter. */
    let unlabelled = '', mislabelled = '', labelled = 0;
    const shapeOf = term => {
      const seen = [...new Set(term.split(/\s*,\s*/).map(t => {
        t = t.trim();
        if (!t || /\s/.test(t)) return null;
        if (/^-[a-z]+$/i.test(t)) return 'suffix';
        if (/^[a-z]+-$/i.test(t)) return 'prefix';
        if (/^[a-z]+(?:\/[a-z]+)+$/.test(t)) return 'combining form';
        return null;
      }).filter(Boolean))];
      return seen.length === 0 ? null : seen.length === 1 ? seen[0] : 'word part';
    };
    for (const d of DECKS) for (const c of recallableCards(d)) {
      const want = shapeOf(c.term);
      const got = askFor(c);
      if (!want) {
        /* and nothing that is not a word part may claim to be one */
        if (/combining form|^suffix$|^prefix$|word part/.test(got || '') && !mislabelled)
          mislabelled = `${d.id} / "${c.term}" is not a word part but asks for a ${got}`;
        continue;
      }
      const names = want.split(' ').pop();
      if (got === want) { labelled++; continue; }
      if (got === null && String(c.def).toLowerCase().includes(names)) continue;
      if (!unlabelled) unlabelled = `${d.id} / "${c.term}" (${c.def}) asks for ${got}, wanted ${want}`;
    }
    check(`[${label}] every word part says which kind it wants`, !unlabelled, unlabelled);
    check(`[${label}] nothing else claims to be a word part`, !mislabelled, mislabelled);
    check(`[${label}] the labelling reaches the whole terminology course`,
          labelled > 380, `only ${labelled} cards labelled`);

    /* and it has to reach the screen, not just the helper */
    go('run', 'm160-ch14-parts', 'recall');
    $("session.queue = session.queue.filter(c => c.term === 'glyc/o')");
    $('session.total = 1'); s.render();
    const page = s.document.getElementById('app').innerHTML;
    check(`[${label}] Recall prints the kind before the definition`,
          page.includes('Which combining form') && page.includes('sugar'),
          page.slice(0, 200));
    check(`[${label}] and asks for it in the input`,
          page.includes('Type the combining form'), 'placeholder unchanged');
  }

  /* ── Two cards, one question ───────────────────────────────────────────────
     Some definitions are carried by more than one term in the same deck:
     "mouth" is both stomat/o and or/o, "bone" is four roots. The prompt in
     Recall IS the definition, so each of them answers it, and marking the
     other one wrong would be the app being wrong rather than the student. */
  {
    const twins = [
      ['m160-ch14-parts', 'stomat/o', 'or/o', 'twin'],
      ['m160-ch14-parts', 'or/o', 'stomat/o', 'twin'],
      ['m160-ch14-parts', 'cheil/o', 'labi/o', 'twin'],
      ['mtref-roots', 'oste/o', 'oss/i', 'twin'],
      ['mtref-prefixes', 'end-', 'endo-', 'twin'],
      /* its own term still grades as a plain hit, not a twin */
      ['m160-ch14-parts', 'stomat/o', 'stomat/o', 'exact'],
      /* a different meaning is still wrong: sugar is not glucose */
      ['m160-ch14-parts', 'glyc/o', 'gluc/o', 'wrong'],
      ['m160-ch14-parts', 'gluc/o', 'glyc/o', 'wrong'],
      /* same definition, but the prompt tells them apart: one asks for a
         combining form and the other for a suffix */
      ['mt2-parts', 'path/o', '-pathy', 'wrong'],
      ['mt2-parts', '-pathy', 'path/o', 'wrong'],
    ];
    for (const [deck, term, typed, want] of twins) {
      const c = card(deck, term);
      if (!c) { check(`[${label}] twin: ${deck} / ${term} exists`, false, 'card missing'); continue; }
      const got = judge(typed, c, deckOf(deck));
      check(`[${label}] "${typed}" against ${term} -> ${want}`, got === want, `got ${got}`);
    }

    /* The invariant: no card in any deck can be marked wrong for a term that
       answers its question just as well. */
    const askFor = vm.runInContext('askFor', s);
    let punished = '', pairs = 0;
    for (const d of DECKS) {
      /* grouped rather than compared pair by pair: every card against every
         other card in 144 decks is minutes of work for a handful of hits */
      const groups = new Map();
      for (const c of recallableCards(d)) {
        const k = String(c.def).toLowerCase() + ' | ' + (askFor(c) || '');
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(c);
      }
      for (const cs of groups.values()) {
        if (cs.length < 2) continue;
        for (const c of cs) for (const o of cs) {
          if (o === c) continue;
          pairs++;
          if (judge(o.term, c, d) === 'wrong' && !punished)
            punished = `${d.id}: "${o.term}" answers "${c.def}" but is wrong on ${c.term}`;
        }
      }
    }
    check(`[${label}] a term is never wrong for answering its own prompt`, !punished, punished);
    check(`[${label}] there are shared definitions to protect`, pairs > 20, `${pairs} pairs`);

    /* and a twin has to count in a run, not just grade kindly */
    go('run', 'm160-ch14-parts', 'recall');
    $("session.queue = session.queue.filter(c => c.term === 'stomat/o')");
    $('session.total = 1'); $("session.typed = 'or/o'");
    s.checkRecall();
    check(`[${label}] a twin scores as correct`,
          $('session.right') === 1 && $('session.wrong') === 0,
          `right ${$('session.right')}, wrong ${$('session.wrong')}`);
    check(`[${label}] and the page says so`,
          s.document.getElementById('app').innerHTML.includes('carries the same meaning'),
          'no twin line shown');
  }

  /* ── Matching with twin definitions ────────────────────────────────────────
     Two tiles reading "mouth" used to make the pairing a coin flip: the grid
     held the same objects in both columns, so a correct pick could land on the
     other card's id and score a miss. */
  {
    go('run', 'm160-ch14-parts', 'match');
    const shared = $('session.left.some(x => session.right.includes(x))');
    check(`[${label}] the two columns no longer share objects`, !shared);

    $('session.pool = []');
    $("session.round = [{ term: 'stomat/o', def: 'mouth' }, { term: 'or/o', def: 'mouth' }]");
    $("session.left = session.round.map(c => ({ term: c.term, def: c.def, id: c.term }))");
    $("session.right = session.left.map(x => ({ ...x })).reverse()");
    $('session.matched = 0'); $('session.wrong = 0'); $('session.total = 2');
    $('session.sel = null'); $('session.selItem = null');
    s.pick('L', 0);           /* stomat/o */
    s.pick('R', 0);           /* the "mouth" tile dealt from or/o */
    check(`[${label}] a twin definition pairs with either term`,
          $('session.matched') === 1 && $('session.wrong') === 0,
          `matched ${$('session.matched')}, misses ${$('session.wrong')}`);
    check(`[${label}] and consumes one tile from each column`,
          $('session.left.filter(x => x.done).length') === 1 &&
          $('session.right.filter(x => x.done).length') === 1,
          'the wrong number of tiles went done');
    s.pick('L', 1); s.pick('R', 1);
    check(`[${label}] leaving the other pair to finish the round`,
          $('session.matched') === 2 && $('session.wrong') === 0,
          `matched ${$('session.matched')}, misses ${$('session.wrong')}`);
  }


  /* full playthroughs terminate and reach a result */
  for (const [deck, mode] of [['bio-ch3', 'recall'], ['ekg-basics', 'quiz'], ['ekg-leads', 'chest']]) {
    try {
      go('run', deck, mode);
      let guard = 0;
      if (mode === 'recall') {
        while ($('session.queue.length') && guard++ < 500) {
          $('session.typed = session.queue[0].term'); s.checkRecall(); s.nextRecall();
        }
      } else if (mode === 'quiz') {
        while ($('session.i < session.qs.length') && guard++ < 200) {
          s.answer($('session.qs[session.i].answer')); s.nextQ();
        }
      } else {
        while ($('session.i < session.order.length') && guard++ < 50) {
          s.pickLead($('session.order[session.i]')); s.nextLead();
        }
      }
      check(`[${label}] ${deck}/${mode} playthrough terminates`, guard < 500, `guard hit ${guard}`);
    } catch (e) {
      check(`[${label}] ${deck}/${mode} playthrough terminates`, false, e.message);
    }
  }


  /* ── Saving your place ─────────────────────────────────────────────────────
     Recall and Flashcards are the only two modes that remember where a round
     got to. Both are long and strictly sequential, so losing a half-finished
     one costs real work, and a browser that discards a backgrounded tab used
     to do exactly that without anyone touching anything.

     The round is thrown away here the way a discarded tab throws it away: by
     nulling `session` and entering the mode again. Everything that comes back
     has to come back through the store, so these checks exercise the real pack
     and unpack rather than a copy of the session object.

     The thing most worth guarding is CARD IDENTITY. What is written out is
     positions in d.cards, not cards, because the first-attempt tally is a Set
     of card objects: hand it a JSON copy and it stops recognising the card on
     screen, and a second attempt scores as a first. A round that merely looks
     right can be wrong in exactly that way, so the restored queue is checked
     against the deck's own card objects and the tally is made to refuse a card
     it already saw. */
  {
    const PLACE = 'cvs-place-v1';
    const raw = () => $(`localStorage.getItem(${JSON.stringify(PLACE)})`);
    const wipe = () => $(`localStorage.removeItem(${JSON.stringify(PLACE)})`);
    const placeFor = (id, mode) => {
      const r = raw();
      return r ? (JSON.parse(r)[`${id}:${mode}`] || null) : null;
    };
    const resumed = () => /class="redo"/.test(s.__app.innerHTML);

    /* Derived, not named, so this holds against any deck file. Needs enough
       recallable cards that a few answers still leave a queue behind. */
    const d = DECKS.find(x => recallableCards(x).length >= 10
      && !(x.only && !x.only.includes('recall'))
      && !(x.only && !x.only.includes('learn')));
    check(`[${label}] a deck exists to test resuming on`, !!d,
          'no deck has 10 recallable cards and both card modes');

    if (d) {
      const D = `DECKS.find(x => x.id === ${JSON.stringify(d.id)})`;
      const answer = right => {
        const term = $('session.queue[0].term');
        $(`session.typed = ${JSON.stringify(right ? term : 'definitely not the answer')}`);
        s.checkRecall(); s.nextRecall();
        return term;
      };
      const snap = () => JSON.stringify({
        right: $('session.right'), wrong: $('session.wrong'), total: $('session.total'),
        left: $('session.queue.length'), head: $('session.queue[0].term'),
        missed: $('session.missed.length'), seen: $('session.attempted.size'),
      });

      /* ---- Recall ---- */
      wipe();
      go('run', d.id, 'recall');
      check(`[${label}] a round nobody has answered leaves no place behind`,
            raw() === null, 'arriving in the mode already wrote a place');
      check(`[${label}] a fresh round offers no Start over`, !resumed(),
            'Start over rendered on a round that was not resumed');

      answer(true); const missedTerm = answer(false); answer(true); answer(false);
      const want = snap();
      check(`[${label}] answering a card saves the place`, !!placeFor(d.id, 'recall'),
            'four answered cards stored nothing');

      /* positions, not words: no card's term may appear in what was written */
      {
        const blob = JSON.stringify((placeFor(d.id, 'recall') || {}).s || {});
        const leaked = d.cards.find(c => blob.includes(c.term));
        check(`[${label}] a saved place holds positions, not card text`, !leaked,
              leaked ? `"${leaked.term}" was written into the store` : '');
        check(`[${label}] every saved position is a whole number`,
              (JSON.parse(blob).q || []).every(i => Number.isInteger(i)),
              `queue stored as ${JSON.stringify((JSON.parse(blob).q || []).slice(0, 6))}`);
      }

      /* the tab goes away, the store does not */
      $('session = null');
      go('run', d.id, 'recall');
      check(`[${label}] a discarded Recall round comes back as it was`, snap() === want,
            `${snap()}  !=  ${want}`);
      check(`[${label}] a resumed round offers Start over`, resumed(),
            'no Start over on a round that was picked up');
      check(`[${label}] the restored queue holds the deck's own cards`,
            $(`session.queue.every(c => ${D}.cards.includes(c))`),
            'a queue entry came back as a copy, so notes and twins would differ');
      check(`[${label}] the first-attempt tally holds the deck's own cards`,
            $(`[...session.attempted].every(c => ${D}.cards.includes(c))`),
            'Set identity broke, so an answered card could score twice');
      check(`[${label}] a miss keeps the answer it was missed on`,
            $('session.missed[0].a') === missedTerm,
            `${$('session.missed[0].a')} != ${missedTerm}`);

      /* the identity guarantee, stated as behaviour */
      {
        const seenAlready = $('session.attempted.has(session.queue[0])');
        const before = `${$('session.right')}/${$('session.wrong')}`;
        $('session.typed = session.queue[0].term');
        s.checkRecall();
        const moved = `${$('session.right')}/${$('session.wrong')}` !== before;
        check(`[${label}] a card attempted before the reload cannot score again`,
              seenAlready ? !moved : moved,
              seenAlready ? `the tally moved from ${before} on a card already attempted`
                          : 'a card never attempted failed to score');
      }

      s.startOver();
      check(`[${label}] Start over erases the place`, !placeFor(d.id, 'recall'),
            'the place survived Start over');
      check(`[${label}] Start over deals a whole clean round`,
            $('session.right') === 0 && $('session.wrong') === 0
            && $('session.queue.length') === recallableCards(d).length,
            `${$('session.queue.length')} of ${recallableCards(d).length} cards, `
            + `${$('session.right')} already right`);
      check(`[${label}] the round Start over deals offers no Start over`, !resumed(),
            'a fresh round claims to have been resumed');

      /* ---- Flashcards ---- */
      wipe();
      go('run', d.id, 'learn');
      check(`[${label}] an ungraded Flashcards round leaves no place behind`,
            raw() === null, 'arriving in the mode already wrote a place');
      s.flip();
      check(`[${label}] turning one card over is not a place worth keeping`,
            raw() === null, 'a flip with no grade was stored');
      s.grade(true); s.flip(); s.grade(false); s.flip(); s.grade(true);
      const lsnap = () => JSON.stringify({
        got: $('session.mastered.size'), again: $('session.seenAgain.size'),
        left: $('session.queue.length'), head: $('session.queue[0].term'),
        total: $('session.total'),
      });
      const lwant = lsnap();
      $('session = null');
      go('run', d.id, 'learn');
      check(`[${label}] a discarded Flashcards round comes back as it was`,
            lsnap() === lwant, `${lsnap()}  !=  ${lwant}`);
      check(`[${label}] a resumed Flashcards round offers Start over`, resumed(),
            'no Start over on a round that was picked up');
      check(`[${label}] mastered holds the deck's own cards`,
            $(`[...session.mastered].every(c => ${D}.cards.includes(c))`),
            'mastered came back holding copies');
      check(`[${label}] a card sent round again is still kept out of mastered`,
            $('[...session.seenAgain].every(c => !session.mastered.has(c))'),
            'a card that needed a second look counted as got on the first try');

      /* finishing is not a place: the round is over, there is nothing to resume */
      {
        let guard = 0;
        while ($('session.queue.length') && guard++ < 3000){ s.flip(); s.grade(true); }
        check(`[${label}] the resumed round plays through to its result`,
              guard < 3000 && /class="score"/.test(s.__app.innerHTML),
              `guard hit ${guard}`);
        check(`[${label}] finishing a round clears its place`,
              !placeFor(d.id, 'learn'), `left behind: ${raw()}`);
      }

      /* ---- only these two modes ----
         Stated as a check because the saving is wired per mode by hand. A quiz
         runs to the end in one sitting, Match is raced against the clock it
         scores you on, and Beat is a player: none of them has a place to keep,
         and a later change that saved one everywhere would pass every check
         above. */
      {
        wipe();
        const other = DECKS.find(x => x.cards.length >= 4
          && !(x.only && !x.only.includes('quiz')));
        if (other) {
          go('run', other.id, 'quiz');
          s.answer($('session.qs[session.i].answer')); s.nextQ();
          check(`[${label}] a quiz saves no place`, raw() === null,
                `quiz wrote ${raw()}`);
        }
        const matchable = DECKS.find(x => x.cards.length >= 4
          && !(x.only && !x.only.includes('match')));
        if (matchable) {
          go('run', matchable.id, 'match');
          check(`[${label}] Match saves no place`, raw() === null, `match wrote ${raw()}`);
        }
      }

      /* ---- the chapter reset takes half-finished rounds with it ----
         Erasing a chapter's scores and leaving the round that was feeding one
         standing would resume into progress toward a score no longer there. */
      wipe();
      go('run', d.id, 'recall');
      answer(true); answer(true); answer(true);
      check(`[${label}] a place exists before the reset`, !!placeFor(d.id, 'recall'),
            'nothing stored to reset');
      $(`dropPlaces([${JSON.stringify(d.id)}])`);
      check(`[${label}] resetting a chapter's scores drops its saved rounds`,
            !placeFor(d.id, 'recall'), 'the place survived the reset');

      /* ---- a deck that has changed since ----
         The signature is the whole guard, since a position only means anything
         against the list it was taken from and these decks get edited between
         sittings. Tested on deck-shaped objects rather than by editing a real
         deck, because a mutation that outlived a thrown check would corrupt
         every deck assertion after it. */
      {
        const sig = c => $('deckSig')({ cards: c });
        const base = [{ term: 'alpha' }, { term: 'beta' }];
        check(`[${label}] a renamed card changes the signature`,
              sig(base) !== sig([{ term: 'alpha' }, { term: 'gamma' }]), 'signature held');
        check(`[${label}] a reordered deck changes the signature`,
              sig(base) !== sig([{ term: 'beta' }, { term: 'alpha' }]), 'signature held');
        check(`[${label}] an added card changes the signature`,
              sig(base) !== sig(base.concat({ term: 'gamma' })), 'signature held');
        check(`[${label}] a card newly marked a fact changes the signature`,
              sig(base) !== sig([{ term: 'alpha' }, { term: 'beta', fact: true }]),
              'signature held, so a card that left Recall would stay in a resumed queue');
        check(`[${label}] the same deck keeps its signature`,
              sig(base) === sig([{ term: 'alpha' }, { term: 'beta' }]),
              'signature is not stable, so no place would ever be resumed');
      }

      /* ---- a store that has been edited by hand ----
         localStorage is a text field anyone can open, and the engine reads it
         on the way into a mode. Every one of these has to land on a clean
         round rather than a thrown error or a half-built one. */
      {
        const good = $(`deckSig(${D})`);
        const place = body => `{"${d.id}:recall":{"sig":"${good}","at":1,"s":${body}}}`;
        const cases = [
          ['a signature from another deck',
           `{"${d.id}:recall":{"sig":"nope","at":1,"s":{"q":[0]}}}`],
          ['text that is not JSON at all', 'not json'],
          ['a position past the end of the deck',
           place('{"q":[99999],"seen":[],"miss":[],"total":5,"right":0,"wrong":0,"typed":"","verdict":null}')],
          ['an empty queue', place('{"q":[],"seen":[],"miss":[],"total":0}')],
          ['a fraction where a position belongs',
           place('{"q":[1.5],"seen":[],"miss":[],"total":5}')],
          ['a negative position', place('{"q":[-2],"seen":[],"miss":[],"total":5}')],
          ['a tally bigger than the deck',
           place('{"q":[0,1],"seen":[],"miss":[],"total":5,"right":9999,"wrong":0,"typed":"","verdict":null}')],
          ['a verdict the judge never returns',
           place('{"q":[0,1],"seen":[],"miss":[],"total":5,"right":0,"wrong":0,"typed":"","verdict":"<img onerror=x>"}')],
          ['a queue that is not a list', place('{"q":"all of them","total":5}')],
        ];
        for (const [name, body] of cases) {
          $(`localStorage.setItem(${JSON.stringify(PLACE)}, ${JSON.stringify(body)})`);
          $('session = null');
          let threw = null;
          try { go('run', d.id, 'recall'); } catch (e) { threw = e.message; }
          const sound = !threw
            && $('session.queue.length') > 0
            && $('session.right') <= $('session.total')
            && $('session.wrong') <= $('session.total')
            && !/onerror/.test(s.__app.innerHTML);
          check(`[${label}] a store holding ${name} still deals a sound round`,
                sound, threw || 'the round that came back was not sound');
        }
      }


      /* ---- the deck menu says a round is waiting ----
         The saving was invisible before this: you left a round, came back to
         a page of identical mode cards, and had to enter one on faith. The
         menu now marks the mode and offers the way out of it without going
         in first.

         Two things to hold. The menu must not advertise a resume the mode
         would then refuse, which is why it asks by building the session
         rather than reading the stored count. And the mode card stops being
         one button and becomes a container, because Start over cannot be a
         button nested inside a button, so the list of ways into a mode must
         still be exactly one per mode. */
      {
        const runs = () => [...s.__app.innerHTML
          .matchAll(/onclick="go\('run','[^']*','([^']*)'\)"/g)].map(m => m[1]);
        const tags = () => (s.__app.innerHTML.match(/class="resumetag"/g) || []).length;

        wipe();
        go('deck', d.id);
        const clean = runs();
        check(`[${label}] a deck with nothing saved marks no mode`,
              tags() === 0 && !/class="modereset"/.test(s.__app.innerHTML),
              'the menu marked a round that does not exist');

        go('run', d.id, 'recall');
        answer(true); answer(true); answer(true); answer(true);
        const stoppedAt = `${$('session.total') - $('session.queue.length')} of ${$('session.total')}`;
        go('deck', d.id);

        const tag = (/class="resumetag">([^<]*)</.exec(s.__app.innerHTML) || [, ''])[1];
        check(`[${label}] the menu marks the mode holding a round`, tags() === 1,
              `${tags()} modes marked`);
        check(`[${label}] the mark says Resume and where the round stopped`,
              /Resume/.test(tag) && tag.includes(stoppedAt),
              `reads "${tag}", round stopped at ${stoppedAt}`);
        check(`[${label}] the marked mode offers Start over on the menu`,
              /class="modereset"/.test(s.__app.innerHTML), 'no way to discard it');
        check(`[${label}] marking a mode does not change which modes are offered`,
              JSON.stringify(runs()) === JSON.stringify(clean),
              `${runs().join(', ')}  !=  ${clean.join(', ')}`);
        check(`[${label}] a marked mode still has exactly one way into it`,
              runs().filter(m => m === 'recall').length === 1,
              'the card offers the mode more than once');
        check(`[${label}] no button is nested inside a button`,
              !/<button[^>]*>(?:(?!<\/button>)[\s\S])*<button/.test(s.__app.innerHTML),
              'a nested button would swallow one of the two controls');

        /* the menu must never promise what the mode will refuse */
        check(`[${label}] the menu's claim and the mode agree`,
              (() => {
                go('run', d.id, 'recall');
                const real = `${$('session.total') - $('session.queue.length')} of ${$('session.total')}`;
                return tag.includes(real);
              })(), `menu said "${tag}"`);

        /* discarding from the menu */
        go('deck', d.id);
        $(`forgetPlace(${JSON.stringify(d.id)}, 'recall')`);
        check(`[${label}] discarding from the menu unmarks the mode`, tags() === 0,
              'the mark survived');
        check(`[${label}] discarding from the menu stays on the deck page`,
              $('view.screen') === 'deck', `landed on ${$('view.screen')}`);
        go('run', d.id, 'recall');
        check(`[${label}] and the mode then deals a clean round`,
              $('session.right') === 0 && !$('session.resumed'),
              'the discarded round came back anyway');

        /* both modes can be marked at once, and a finished one is not */
        wipe();
        go('run', d.id, 'recall'); answer(true);
        go('run', d.id, 'learn'); s.flip(); s.grade(true);
        go('deck', d.id);
        check(`[${label}] two saved rounds mark two modes`, tags() === 2,
              `${tags()} marked`);
        go('run', d.id, 'learn');
        let g = 0;
        while ($('session && session.queue.length') && g++ < 3000){ s.flip(); s.grade(true); }
        go('deck', d.id);
        check(`[${label}] a round played to the end is no longer marked`, tags() === 1,
              `${tags()} still marked after finishing one`);

        /* every mode card reads from the top, whether or not it carries a
           round. A button centres its content, so a taller neighbour used to
           float the short cards' text against its middle. */
        check(`[${label}] mode cards align their text to the top`,
              /\.mode\{[^}]*flex-direction:column[^}]*justify-content:flex-start/.test(srcCss),
              'a mode card still centres its content vertically');
      }

      wipe();
    }
  }

  /* Put the term back, in case the home checks borrowed a populated one. The
     next caller gets the sandbox in the state the data describes, not the
     state these checks found convenient. */
  vm.runInContext(`TERM_NOW = ${TERM_REAL}; session = null; archive = null;`, s);
}

/* ------------------------------------------- heart contraction geometry ---
   The chambers squeeze by CSS transform, which no amount of running the engine
   can check. So sample the chamber paths, apply the transforms the stylesheet
   declares, and measure the result: the squeeze must be big enough to actually
   read as a contraction, and the contracted chambers must stay inside the
   outline and on their own side of the septum. Scaling a chamber about its own
   centre tears a gap down the midline, which is what kept the old animation too
   subtle to see — this is the check that says so out loud.                  */
/* -------------------------------------------------------------- terms */
/* The term structure is built well before it is needed, so nothing on the page
   exercises it today — which is exactly why it needs testing. These checks
   simulate the rollover: they push the existing classes back a term, declare a
   new current term, and then assert the three rules he set. A finished term
   leaves the home page entirely, it is reachable only through the drawer, and
   it takes its whole self with it including the study guides. */
function terms(s, label) {
  const c = (n, ok, why) => check(`[${label}] terms: ${n}`, ok, why);
  const D = s.DECKS;

  c('every deck names the term it was taken in',
    D.every(d => Number.isFinite(Number(d.termNo)) && Number(d.termNo) >= 1),
    D.filter(d => !Number.isFinite(Number(d.termNo))).map(d => d.id).slice(0, 5).join(', ') || 'bad value');
  c('the current term is declared in the data, not the engine',
    Number.isFinite(Number(s.window.CURRENT_TERM)), `got ${s.window.CURRENT_TERM}`);
  c('every deck is in the current term or earlier',
    D.every(d => Number(d.termNo) <= Number(s.window.CURRENT_TERM)),
    'a deck claims a term that has not started yet');

  /* Course names carry an ampersand, and the page escapes it. Comparing raw
     names against rendered HTML silently never matches — which would have made
     the negative check below pass no matter what the page did. */
  const esc = t => String(t).replace(/[&<>"]/g, ch =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));

  /* ---- the rollover ---- */
  const was = D.map(d => d.termNo);
  const moved = D[0].course;                       /* one class stays current */
  D.forEach(d => { d.termNo = d.course === moved ? 2 : 1; });
  s.$('TERM_NOW = 2; session = null; archive = null; screenHome();');
  const home = s.__app.innerHTML;

  c('the label names the term the page is showing', home.includes('Term 2'), 'label did not follow');
  const gone = [...new Set(D.filter(d => d.termNo === 1).map(d => d.course))];
  c('a finished term leaves the home page',
    gone.every(name => !home.includes(`<span class="cname">${esc(name)}`)),
    'a past class still has a section on the home page');
  c('a finished term is offered at the foot of the page',
    home.includes('Earlier terms') && home.includes('data-term="1"'), 'no way through to it');

  /* ---- and is reachable, whole, through the drawer ---- */
  s.$('archive = { term: 1 }; screenHome();');
  const drawer = s.__app.innerHTML;
  c('the drawer holds every class of that term',
    gone.every(name => drawer.includes(esc(name))), 'a class is missing from the term drawer');
  const inTerm = D.filter(d => d.termNo === 1);
  c('and every deck of them, study guides included',
    inTerm.every(d => drawer.includes(`archiveGo('${d.id}')`)),
    `${inTerm.filter(d => !drawer.includes(`archiveGo('${d.id}')`)).length} decks unreachable`);
  c('a study guide from a finished term is still marked as one',
    !inTerm.some(d => d.exam) || drawer.includes('ditem exam'), 'guides lost their mark');

  /* ---- search still crosses terms, and says so ---- */
  const word = (inTerm.find(d => d.cards.length) || { cards: [{ term: '' }] }).cards[0].term;
  s.$(`archive = null; session = { q: ${JSON.stringify(String(word).slice(0, 12))} }; screenHome();`);
  const found = s.__app.innerHTML;
  c('a search still reaches a finished term', found.includes('termtag'),
    'last term became unfindable, not just tucked away');

  D.forEach((d, i) => { d.termNo = was[i]; });
  s.$('TERM_NOW = Number(window.CURRENT_TERM) || 1; session = null; archive = null; screenHome();');
}

/* ------------------------------------------------------------- themes */
/* Eleven palettes, each with a night set and a day set. Three things have to
   hold for every one of them, and two of the three have already gone wrong
   once in this app, which is why they are tested rather than trusted.

   The menu hard-codes its swatch colours, because a theme it is not wearing
   has no custom properties to read — so that copy can drift from the
   stylesheet. Signal colours have to stay readable on the card they sit on.
   And the accent has to stay clear of the study-guide colour around the wheel:
   two warm colours at similar chroma read as one smear, which is the mistake
   that produced "ketchup and mustard" the first time round. */
function themes(html, label) {
  const c = (n, ok, why) => check(`[${label}] themes: ${n}`, ok, why);

  const at = html.indexOf('const PALETTES = [');
  const lit = at < 0 ? '' : html.slice(at, html.indexOf('\n];', at));
  const list = [...lit.matchAll(/\{\s*id:'([a-z]*)',[\s\S]*?light:\s*\{([^}]*)\}\s*\}/g)].map(m => {
    const chunk = m[0];
    const grab = which => {
      const seg = new RegExp(`${which}:\\s*\\{([^}]*)\\}`).exec(chunk);
      const out = {};
      if (seg) [...seg[1].matchAll(/(\w+):\s*'(#[0-9a-f]{6})'/g)].forEach(x => { out[x[1]] = x[2]; });
      return out;
    };
    return { id: m[1], dark: grab('dark'), light: grab('light') };
  });
  c('the menu offers a good spread of palettes', list.length >= 8, `found ${list.length}`);

  const block = (id, mode) => {
    const sel = id === ''
      ? (mode === 'dark' ? ':root\\{' : 'html\\[data-mode="light"\\]\\{')
      : (mode === 'dark' ? `html\\[data-theme="${id}"\\]\\{`
                         : `html\\[data-theme="${id}"\\]\\[data-mode="light"\\]\\{`);
    const m = new RegExp(sel + '([^}]*)\\}').exec(html);
    return m ? m[1] : null;
  };
  const varOf = (txt, name) => {
    const m = new RegExp(`--${name}:\\s*(#[0-9a-f]{3,8})`).exec(txt || '');
    return m ? m[1] : null;
  };
  const lum = h => { const t = h.length === 4
      ? h.slice(1).split('').map(x => x + x) : h.slice(1).match(/\w\w/g);
    const v = t.map(x => parseInt(x, 16) / 255)
      .map(u => u <= .03928 ? u / 12.92 : ((u + .055) / 1.055) ** 2.4);
    return .2126 * v[0] + .7152 * v[1] + .0722 * v[2]; };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + .05) / (y + .05); };
  const hue = h => { const [r, g, b] = h.slice(1).match(/\w\w/g).map(x => parseInt(x, 16) / 255);
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
    if (!d) return 0;
    const x = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return ((x * 60) + 360) % 360; };
  const apart = (a, b) => { const d = Math.abs(hue(a) - hue(b)) % 360; return Math.min(d, 360 - d); };
  const chroma = h => { const v = h.slice(1).match(/\w\w/g).map(x => parseInt(x, 16) / 255);
    return Math.max(...v) - Math.min(...v); };
  /* What makes two colours smear into one is chroma, not hue. Measured against
     the two pairings this app has already judged by eye: the one he rejected
     sat 34° apart with chroma 0.60/0.78, and the one he chose sits 38° apart
     with chroma 0.60/0.64 — all but identical in hue, and told apart only by
     how loud the second colour is. A hue threshold cannot separate those two,
     so it would be fitted to noise. Nearly the same hue is still wrong however
     quiet both are, which is what caught Espresso's caramel beside its tan at
     5° apart. */
  const smears = (a, b) => apart(a, b) < 20
    || (apart(a, b) < 45 && Math.max(chroma(a), chroma(b)) > 0.72);

  let missing = '', drift = '', faint = '', smear = '', unreadable = '';
  for (const p of list) {
    for (const mode of ['dark', 'light']) {
      const b = block(p.id, mode);
      if (!b) { if (!missing) missing = `${p.id || 'default'} has no ${mode} block`; continue; }
      /* the menu's copy must say what the stylesheet says */
      for (const [k, hex] of Object.entries(p[mode])) {
        const real = varOf(b, k === 'bg' ? 'bg' : k);
        if (real && real !== hex && !drift)
          drift = `${p.id || 'default'} ${mode} ${k}: menu ${hex}, stylesheet ${real}`;
      }
      const card = varOf(b, 'card'), accent = varOf(b, 'accent'),
            warn = varOf(b, 'warn'), now = varOf(b, 'now');
      if (!card || !accent || !warn || !now) continue;
      for (const [name, col] of [['accent', accent], ['guide', warn], ['progress', now]])
        if (ratio(col, card) < 4.5 && !faint)
          faint = `${p.id || 'default'} ${mode} ${name} is ${ratio(col, card).toFixed(1)}:1 on its card`;
      if (smears(accent, warn) && !smear)
        smear = `${p.id || 'default'} ${mode}: accent ${accent} sits ${apart(accent, warn).toFixed(0)}°`
              + ` from guide ${warn}, at chroma ${chroma(accent).toFixed(2)}/${chroma(warn).toFixed(2)}`;
      /* Buttons filled with a signal colour carry a fixed text colour, which
         only works while night signals stay light and day signals stay dark. */
      const on = mode === 'dark' ? '#04161c' : '#ffffff';
      for (const [name, col] of [['accent', accent], ['progress', now]])
        if (ratio(on, col) < 4 && !unreadable)
          unreadable = `${p.id || 'default'} ${mode}: text on a ${name}-filled button is ${ratio(on, col).toFixed(1)}:1`;
    }
  }
  c('every palette has both a night and a day set', !missing, missing);
  c('the menu swatches match the stylesheet', !drift, drift);
  c('every signal colour is readable on its card', !faint, faint);
  c('no accent smears into the study-guide colour', !smear, smear);
  c('text stays readable on a colour-filled button', !unreadable, unreadable);
  c('nothing still keys light mode off data-theme', !/data-theme="light"/.test(html),
    'data-theme holds the palette now; light lives on data-mode');
}

/* ------------------------------------------------------- input font size */
/* iOS zooms the page in when a text field smaller than 16px takes focus, and
   never zooms back out, which left the back button off the edge of the screen
   after every typed answer. It is a WebKit behaviour, so no iPhone browser
   escapes it. Every class used on an <input> here has to carry at least 16px.
   The sizes look arbitrary from the CSS alone, so without this check trimming
   one back to 15px looks harmless. */
function inputFontSize(html, label) {
  const classes = new Set();
  [...html.matchAll(/<input[^>]*\bclass="([^"]+)"/g)].forEach(m =>
    m[1].split(/\s+/).filter(Boolean).forEach(c => classes.add(c)));
  check(`[${label}] every input carries a class`, classes.size > 0, 'found no classed inputs');

  classes.forEach(c => {
    /* the rule that sets a size for this class on its own, not in combination */
    const rule = new RegExp(`\\.${c}\\{([^}]*)\\}`).exec(html);
    if (!rule) return;            /* a modifier class like .num carries no size */
    const size = /font-size:\s*([\d.]+)px/.exec(rule[1]);
    if (!size) return;
    check(`[${label}] .${c} inputs are 16px or larger`, parseFloat(size[1]) >= 16,
          `${size[1]}px — iOS will zoom the page in when this field is focused`);
  });
}

function heartGeometry(html, label) {
  const pathOf = re => { const m = re.exec(html); return m ? m[1] : null; };
  const chamber = cls => pathOf(new RegExp(`class="ch ${cls}"\\s+d="([^"]+)"`));
  const myo = pathOf(/class="myo" d="([\s\S]+?)"/);
  check(`[${label}] heart has a myocardium behind the chambers`, !!myo,
        'without it a shrinking cavity just exposes the page background');
  /* the chambers must be wrapped in one group, or the outline stays put while
     the chambers move and the heart visibly comes apart */
  const body = /<g class="heartbody">([\s\S]*?)<\/g>\s*<g class="leaders"/.exec(html);
  check(`[${label}] outline, chambers and conduction share one moving group`, !!body);
  if (body) {
    for (const part of ['class="chambers"', 'class="outline"', 'class="conduct"'])
      check(`[${label}] ${part} rides inside .heartbody`, body[1].includes(part));
  }
  /* the impulse dot sits over the SVG as HTML, so it needs the same transform */
  const bodyScale = /\.heart\.x-ventricles \.heartbody[^{]*\{transform:(scale\([^)]+\))\}/.exec(html);
  check(`[${label}] the body squeezes during ventricular contraction`, !!bodyScale);
  if (bodyScale)
    check(`[${label}] the impulse dot is carried by the same squeeze`,
          new RegExp(`\\.heart\\.x-ventricles[^{]*\\.track[^{]*\\{transform:${
            bodyScale[1].replace(/[.()]/g, '\\$&')}\\}`).test(html)
          || /\.heart\.x-ventricles \.heartbody,\.heart\.x-ventricles \.track\{transform:/.test(html),
          'dot would drift off the apex mid-contraction');
  check(`[${label}] reduced motion cancels the squeeze`,
        /prefers-reduced-motion[\s\S]{0,600}\.heartbody[\s\S]{0,200}transform:none/.test(html));

  if (!chamber('vent-l') || !myo) return;

  const sample = d => {
    const toks = d.match(/[A-Za-z]|-?\d*\.?\d+/g);
    const pts = []; let i = 0, cur = [0, 0], start = [0, 0], cmd = '';
    const n = () => parseFloat(toks[i++]);
    while (i < toks.length) {
      if (/^[A-Za-z]$/.test(toks[i])) cmd = toks[i++];
      if (cmd === 'M') { cur = [n(), n()]; start = cur; pts.push(cur); }
      else if (cmd === 'L') { cur = [n(), n()]; pts.push(cur); }
      else if (cmd === 'H') { cur = [n(), cur[1]]; pts.push(cur); }
      else if (cmd === 'V') { cur = [cur[0], n()]; pts.push(cur); }
      else if (cmd === 'C') {
        const p0 = cur, p1 = [n(), n()], p2 = [n(), n()], p3 = [n(), n()];
        for (let k = 1; k <= 40; k++) {
          const t = k / 40, u = 1 - t;
          pts.push([u*u*u*p0[0] + 3*u*u*t*p1[0] + 3*u*t*t*p2[0] + t*t*t*p3[0],
                    u*u*u*p0[1] + 3*u*u*t*p1[1] + 3*u*t*t*p2[1] + t*t*t*p3[1]]);
        }
        cur = p3;
      } else if (/^[Zz]$/.test(cmd)) { pts.push(start); cur = start; }
      else return pts;
    }
    return pts;
  };
  const box = p => ({ x0: Math.min(...p.map(a => a[0])), x1: Math.max(...p.map(a => a[0])),
                      y0: Math.min(...p.map(a => a[1])), y1: Math.max(...p.map(a => a[1])) });
  /* transform-box:fill-box — the origin is a fraction of the element's own box */
  const scaled = (pts, ox, oy, sx, sy) => {
    const b = box(pts);
    const cx = b.x0 + (b.x1 - b.x0) * ox, cy = b.y0 + (b.y1 - b.y0) * oy;
    return pts.map(([x, y]) => [cx + (x - cx) * sx, cy + (y - cy) * sy]);
  };
  const wall = sample(myo);
  const inside = ([x, y]) => {
    let hit = false;
    for (let i = 0, j = wall.length - 1; i < wall.length; j = i++) {
      const [xi, yi] = wall[i], [xj, yj] = wall[j];
      if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) hit = !hit;
    }
    return hit;
  };
  /* read the declared scales rather than restating them, so the test tracks the
     stylesheet instead of drifting from it */
  const scaleOf = sel => {
    const m = new RegExp(`\\.heart\\.${sel}[^{]*\\{[^}]*?transform:scale\\(([\\d.]+),\\s*([\\d.]+)\\)`)
      .exec(html);
    return m ? [parseFloat(m[1]), parseFloat(m[2])] : null;
  };
  const STATES = [
    ['atrial contraction',      'x-atria .atria-l',            ['atria-l', 'atria-r'], .25],
    ['ventricular contraction', 'x-ventricles .vent-l',        ['vent-l', 'vent-r'],   .25],
    ['ventricular relaxation',  'x-ventricles-relax .vent-l',  ['vent-l', 'vent-r'],   0],
  ];
  for (const [name, sel, chambers, minShrink] of STATES) {
    const sc = scaleOf(sel);
    check(`[${label}] ${name} declares a scale`, !!sc, sel);
    if (!sc) continue;
    for (const c of chambers) {
      const rest = sample(chamber(c));
      const left = c.endsWith('-l');
      const pts = scaled(rest, left ? 1 : 0, 1, sc[0], sc[1]);
      const b = box(pts);
      check(`[${label}] ${c} stays inside the outline during ${name}`,
            pts.filter(p => !inside(p)).length <= 2, `${pts.filter(p => !inside(p)).length} points escape`);
      check(`[${label}] ${c} stays on its side of the septum during ${name}`,
            left ? b.x1 <= 150.5 : b.x0 >= 149.5, `x ${b.x0.toFixed(1)}–${b.x1.toFixed(1)}`);
      check(`[${label}] ${c} respects the valve plane during ${name}`,
            c.startsWith('atria') ? b.y1 <= 119.5 : b.y0 >= 118.5, `y ${b.y0.toFixed(1)}–${b.y1.toFixed(1)}`);
      if (minShrink) {
        /* the septal edge is what gaps open from — it must not move at all */
        const edge = left ? b.x1 : b.x0;
        const gap = Math.abs(edge - (left ? box(rest).x1 : box(rest).x0));
        check(`[${label}] ${c} keeps its septal edge glued during ${name}`, gap <= 0.5,
              `pulls ${gap.toFixed(1)} units off the septum`);
        const r = box(rest);
        const drop = 1 - ((b.x1-b.x0)*(b.y1-b.y0)) / ((r.x1-r.x0)*(r.y1-r.y0));
        check(`[${label}] ${c} squeeze is visible, not subtle, during ${name}`, drop >= minShrink,
              `cavity area only drops ${(drop*100).toFixed(0)}%, want ${(minShrink*100)}%+`);
      }
    }
  }
}

/* ------------------------------------------------------------------ run */
const srcHtml = read('index.html');
const decksSrc = read('decks.js');
const srcInline = inlineScripts(srcHtml);
check('index.html has exactly one inline script', srcInline.length === 1, `found ${srcInline.length}`);

suite(boot(decksSrc, srcInline[0], 'source'), 'source', srcHtml);
terms(boot(decksSrc, srcInline[0], 'terms'), 'source');
heartGeometry(srcHtml, 'source');
inputFontSize(srcHtml, 'source');
themes(srcHtml, 'source');

/* build.ps1 prints a card count from a regex over decks.js, because PowerShell
   cannot evaluate the deck data. That count has been wrong twice — once missing
   `{ fact: true, term: ... }` cards, once missing the JSON-quoted `"term":`
   form. Run the build's own pattern here, where the real total is known, so the
   next card style that slips past it fails the suite instead of quietly
   under-reporting. Keep this pattern identical to the one in build.ps1. */
{
  const BUILD_PATTERN = /[\{,]\s*"?term"?\s*:/g;
  const counted = (decksSrc.match(BUILD_PATTERN) || []).length;
  const bootstrapped = boot(decksSrc, srcInline[0], 'count');
  const actual = bootstrapped.DECKS.reduce((n, d) => n + (d.cards || []).length, 0);
  check('build.ps1 counts every card', counted === actual,
        `build.ps1 would report ${counted}, decks actually hold ${actual} — update the regex in build.ps1 AND here`);
}

/* tools-deck-edit.js keeps an edit inside one deck by finding deck boundaries
   in the raw text: a deck object is the only thing written at zero indent.
   That is a formatting assumption, and if it ever stops holding the tool would
   go on splicing against a wrong range instead of failing. Check here that the
   text scan still finds the same decks, in the same order, as evaluating the
   file does. */
{
  const { index } = require('../tools-deck-edit.js');
  const byText = index(decksSrc).map(d => d.id);
  const byParse = boot(decksSrc, srcInline[0], 'index').DECKS.map(d => d.id);
  check('tools-deck-edit.js finds every deck in decks.js',
        byText.length === byParse.length,
        `text scan found ${byText.length}, parsing found ${byParse.length}`);
  const off = byText.findIndex((id, i) => id !== byParse[i]);
  check('tools-deck-edit.js reads decks in file order', off === -1,
        off === -1 ? '' : `position ${off} is ${byText[off]} by text and ${byParse[off]} by parse`);
}

/* The editor's whole job is refusing an anchor that is not in the deck being
   edited, which is how seven court questions once landed in an M160 study
   guide. Prove it refuses, rather than trusting that it does. Every edit here
   is a dry run, and the last check confirms the file on disk never moved. */
{
  const { edit, index, counts, parse: parseDecks } = require('../tools-deck-edit.js');
  const all = index(decksSrc);
  const mine = all[0], other = all[1];
  const sig = fs.readFileSync(path.join(ROOT, 'decks.js'));

  const refuses = (name, fn, want) => {
    let msg = null;
    try { fn(); } catch (e) { msg = e.message; }
    check(`tools-deck-edit.js refuses ${name}`, msg !== null && msg.includes(want),
          msg === null ? 'it allowed it' : `said: ${msg}`);
  };

  /* An anchor that is unique in decks.js but belongs to another deck. */
  refuses('an anchor from another deck', () => edit({
    id: mine.id,
    change: d => d.after(`  id: '${other.id}',`, 'x'),
    dry: true,
  }), `is not in deck ${mine.id}`);

  /* An anchor that repeats inside the deck names nothing in particular. */
  refuses('an anchor that appears twice', () => edit({
    id: mine.id,
    change: d => d.after('term:', 'x'),
    dry: true,
  }), `in deck ${mine.id}`);

  /* A declared total that the edit does not reach. */
  const was = counts(parseDecks(decksSrc).find(d => d.id === mine.id));
  refuses('a total it did not reach', () => edit({
    id: mine.id,
    change: d => d.cards("    { term: 'Scratch', def: 'test' },\n"),
    cards: was.cards + 99,
    dry: true,
  }), `expected ${was.cards + 99}`);

  refuses('a change that changes nothing', () => edit({
    id: mine.id, change: () => {}, dry: true,
  }), `left deck ${mine.id} alone`);

  /* And it does do the work when the edit is sound. */
  let ok = null;
  try {
    ok = edit({
      id: mine.id,
      change: d => d.cards("    { term: 'Scratch', def: 'test' },\n"),
      cards: was.cards + 1,
      dry: true,
    });
  } catch (e) { ok = { cards: `threw: ${e.message}` }; }
  check('tools-deck-edit.js adds a card to the deck it was given',
        ok.cards === `${was.cards} -> ${was.cards + 1}`, `reported ${ok.cards}`);

  check('tools-deck-edit.js wrote nothing on a dry run',
        fs.readFileSync(path.join(ROOT, 'decks.js')).equals(sig), 'decks.js moved');
}

/* decks.js is written by hand over months, so it drifts: the flags landed in
   three different places, a third of the arrays closed without a comma, one
   deck was written with JSON-quoted keys. None of it changes what the app
   does, which is why it went unnoticed. Hold the file to one shape here so it
   cannot drift again. */
{
  const { format, complaints } = require('../tools-format-decks.js');
  check('decks.js is in house format', format(decksSrc) === decksSrc,
        'run node tools-format-decks.js');
  const notes = complaints(decksSrc);
  check('no deck needs a hand fix', notes.length === 0, notes.join('\n      '));
}

/* The word-part reference is generated, and the generator has to be re-runnable
   without consequence - adding a chapter means running it again, and anything
   it changes on a no-op run is noise hiding the real diff.

   Both halves of this went unnoticed for months. The generator appended the
   three decks at the end of the array instead of returning them to where it
   found them, so every run moved them from the middle of the file to the bottom
   and shifted 158 decks; and it emitted its own field order, which the
   formatter disagreed with, so a rebuild left decks.js failing its own format
   check. The content check below already existed and passed throughout, because
   neither fault touched a card.

   build() takes the text and returns the text, writing nothing, so this asserts
   the whole thing against the committed file without a temp copy. */
{
  const { build } = require('../tools-build-word-part-reference.js');
  let rebuilt = null, err = null;
  try { rebuilt = build(decksSrc).text; } catch (e) { err = e.message; }
  check('the word-part generator still runs', !err, err);
  if (rebuilt !== null) {
    check('rebuilding the word-part reference changes nothing',
          rebuilt === decksSrc,
          'run node tools-build-word-part-reference.js — decks.js and the generator disagree');
  }
}

/* The bundle is what actually gets served — test it too, and confirm it is not
   stale, since forgetting to run build.ps1 would silently ship old code. */
const bundlePath = path.join(ROOT, 'docs', 'index.html');
if (!fs.existsSync(bundlePath)) {
  check('docs/index.html exists (run build.ps1)', false, 'bundle missing');
} else {
  const bundle = read('docs/index.html');
  const parts = inlineScripts(bundle);
  check('docs/index.html has two inline scripts', parts.length === 2, `found ${parts.length}`);
  if (parts.length === 2) suite(boot(parts[0], parts[1], 'bundle'), 'bundle', bundle);
  heartGeometry(bundle, 'bundle');
  inputFontSize(bundle, 'bundle');
  themes(bundle, 'bundle');

  /* Reproduce exactly what build.ps1 would emit and compare the whole file.
     Comparing only the script contents would miss edits to the CSS or markup,
     which are just as capable of going stale. */
  const needle = '<script src="decks.js"></script>';
  const at = srcHtml.indexOf(needle);
  check('index.html has the decks.js script tag', at >= 0, 'build.ps1 would fail too');
  if (at >= 0) {
    const expected = srcHtml.slice(0, at) + '<script>\n' + decksSrc + '\n</script>'
                   + srcHtml.slice(at + needle.length);
    check('docs/index.html is up to date with index.html + decks.js',
          lf(expected).trim() === lf(bundle).trim(),
          'source changed since the last build — run build.ps1 and commit docs/index.html');
  }
  check('bundle references no external files', !/<script[^>]*\bsrc=/.test(bundle)
        && !/<link[^>]*\bhref=/.test(bundle), 'bundle must be self-contained');
}

/* ---------------------------------------------------------------- report */
console.log('');
if (failures.length) {
  console.log(`FAILED  ${failures.length} check(s), ${pass} passed\n`);
  failures.forEach(f => console.log('  x ' + f));
  process.exit(1);
}
console.log(`PASSED  all ${pass} checks`);
