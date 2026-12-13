// APP-128: readable article UI for research pages (/p), long research notes in shelf detail, and library/Agents cards.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { ArticleView } from "../src/server/articles.ts";
import type { PageRecord } from "../src/store/page-doc.ts";
import type { ItemLife, ShelfItem } from "../src/generated/types.ts";
import { typedPage, type PageShelf } from "../src/server/page/typed.ts";
import { card, libraryPage, type Ctx } from "../src/server/page/views.ts";
import { additionsHtml, captionProse, noteParts, reportPage } from "../src/server/page/render.ts";

const NOW = Date.parse("2026-12-12T20:00:00Z");

const SAMPLE_ARTICLE: ArticleView = {
  title: "Can you undo a sent email?",
  summary: "You have a few seconds to stop an email while it waits in the queue.",
  markdown: `# Can you undo a sent email?

## Where the button belongs

Assistant spotted a useful detail in [Superhuman Docs](https://docs.example.com/undo).

![Queue diagram](https://assets.example.com/queue.png)
![Blocked remote](https://evil.example.com/track.png)

## What happens to a scheduled email?

Writer checked [Mail Help](https://help.example.com/scheduled) and [bad](javascript:alert(1)).

<script>alert("xss")</script>`,
  updatedAt: "2026-12-12T18:30:00Z",
  changes: "Assistant added the placement example; Writer split out scheduled sends.",
  contributors: ["researcher", "assistant", "writer"],
  additions: [
    { by: "assistant", at: "2026-12-11T10:00:00Z", text: "Put the undo button beside queue status." },
    { by: "owner", at: "2026-12-12T12:00:00Z", text: "Check mobile tap target for <b>cancel</b>." },
  ],
};

function researchRecord(): PageRecord {
  return {
    id: "01JARTICLE0000000000000001",
    type: "research",
    title: "Raw send cancellation study",
    answer: "Original short answer from the worker.",
    provider: "codex",
    ticket: "FIN-42",
    version: 2,
    visibility: "private",
    publishedAt: "2026-12-10T10:00:00Z",
    updatedAt: "2026-12-12T17:00:00Z",
    doc: {
      type: "research",
      title: "Raw send cancellation study",
      answer: "Original short answer from the worker.",
      provider: "codex",
      body: {
        findings: [
          { claim: "Web queue holds mail 5 to 30 seconds.", evidence: "Verified in settings.", source: 0 },
          { claim: "Scheduled mail returns to drafts.", evidence: "Observed on cancel.", source: 0 },
        ],
        unknowns: "Where the mobile composer puts a canceled scheduled send.",
        sources: [{ title: "Mail Help", url: "https://help.example.com/mail" }],
        figures: [{ image: "https://assets.example.com/queue.png", caption: "Composer queue state" }],
      },
    },
  };
}

function pageShelf(article?: ArticleView): PageShelf {
  return {
    csrf: "csrf-token",
    back: "/shelf/?board=b1",
    owner: "owner",
    ticketHref: (k) => `https://hive.example.com/app/t/${k}`,
    article,
    research: {
      chosen: true,
      boards: [{ id: "b1", name: "Design research" }],
      total: 1,
      uses: [{
        by: "writer",
        at: "2026-12-12T15:00:00Z",
        again: false,
        work: { ticket: "FIN-50", url: "https://work.example.com/composer" },
        note: "Used for cancel button copy.",
        page: { version: 2, currentVersion: 2, stale: false, findings: [{ index: 1, currentIndex: 1 }] },
      }],
    },
  };
}

function baseCtx(articles?: ReadonlyMap<string, ArticleView>): Ctx {
  return {
    base: "/shelf",
    csrf: "csrf-token",
    now: NOW,
    owner: "owner",
    back: "/shelf/?view=all",
    q: { view: "all" },
    rail: { counts: { suggested: 0, kept: 2, tossed: 0 }, boards: [], projects: [] },
    ticketHref: (k) => `https://hive.example.com/app/t/${k}`,
    agents: [{ handle: "researcher", janitor: false, waiting: 0 }],
    articles,
  };
}

const LIFE: ItemLife = { state: "unused", derived: "unused", works: 0, again: false };

function makeNote(id: string, text: string, picture?: { id: string; url: string; mime: string; bytes: number }): ShelfItem {
  return {
    id,
    kind: "idea",
    state: "kept",
    visibility: "shared",
    text,
    savers: [{ by: "researcher", at: "2026-12-11T10:00:00Z", for: [] }],
    enrichment: { state: "pending" },
    tags: [],
    createdAt: "2026-12-11T10:00:00Z",
    updatedAt: "2026-12-11T10:00:00Z",
    ...(picture ? { picture } : {}),
  } as ShelfItem;
}

test("typed research page with article renders readable prose, escapes hostile content, and preserves anchors/controls/citations", () => {
  const html = typedPage(researchRecord(), "/shelf", "https://hive.example.com/app/t/FIN-42", pageShelf(SAMPLE_ARTICLE));
  assert.match(html, /<h1>Can you undo a sent email\?<\/h1>/);
  assert.match(html, /<p class="article-intro">You have a few seconds to stop an email while it waits in the queue\.<\/p>/);
  // One labelled byline, directly under the title and before the dek, the meta and every control; the provider moves
  // out of the header meta (APP-144). The cover follows straight on in the column, with no byline beside its caption.
  assert.match(html, /<h1>Can you undo a sent email\?<\/h1><p class="article-byline"><span class="credit">Research by <strong>researcher<\/strong><\/span>.*Written with <strong>Codex<\/strong>.*Notes from <strong>assistant and writer<\/strong><\/span><\/p><p class="article-intro">/);
  assert.ok(html.indexOf('class="article-byline"') < html.indexOf('class="shelf-save"'));
  assert.match(html, /<section class="article-col"><figure><img src="https:\/\/assets\.example\.com\/queue\.png"/);
  assert.equal(html.match(/class="article-byline"/g)?.length, 1);
  assert.doesNotMatch(html, /<div class="meta"><span>Codex<\/span>/);
  assert.match(html, /class="md article-prose"/);
  assert.match(html, /<h3>Where the button belongs<\/h3>/);
  assert.match(html, /href="https:\/\/docs\.example\.com\/undo"/);
  // Original page figure is allowed; unlisted remote image and script/javascript link are neutralized.
  assert.match(html, /<img src="https:\/\/assets\.example\.com\/queue\.png"/);
  assert.doesNotMatch(html, /<img[^>]*evil\.example\.com/);
  assert.match(html, /\[image: Blocked remote\]/);
  assert.doesNotMatch(html, /<script>alert/);
  assert.doesNotMatch(html, /href="javascript:/);
  // What changed + accessible toggle to original data & additions.
  const toggle = '<summary class="kit-button article-toggle" data-style="secondary" data-size="compact">';
  assert.ok(html.includes(`<details class="article-changes">${toggle}<span class="when-closed">What changed</span><span class="when-open">Hide what changed</span></summary>`));
  assert.ok(html.includes(`<details class="article-original">${toggle}<span class="when-closed">Show original research &amp; additions</span><span class="when-open">Hide original research &amp; additions</span></summary>`));
  assert.match(html, /<section class="article-original-body" aria-labelledby="article-original-title"><h2 class="article-original-title" id="article-original-title">Original research &amp; additions<\/h2>/);
  // History comes after the original, quietly.
  assert.ok(html.indexOf('class="article-changes"') > html.indexOf('class="article-original"'));
  // The cover is shown once: its Markdown reference in the prose is dropped.
  assert.equal(html.match(/<img src="https:\/\/assets\.example\.com\/queue\.png"/g)?.length, 1);
  assert.match(html, /Put the undo button beside queue status\./);
  assert.match(html, /<strong>You<\/strong>/);
  assert.match(html, /&lt;b&gt;cancel&lt;\/b&gt;/);
  // Preserved original anchors, deep links, controls, boards, unknowns, sources, footer.
  assert.match(html, /<li id="f-1">/);
  assert.match(html, /<li id="f-2">/);
  assert.match(html, /Finding <a href="#f-2">02<\/a>/);
  assert.match(html, /Back to the shelf/);
  assert.match(html, /Remove from shelf/);
  assert.match(html, /href="\/shelf\/\?board=b1">Design research<\/a>/);
  assert.match(html, /Still to check/);
  assert.match(html, /Visible to shelf readers/);

  // Without article, original typed research layout is unchanged.
  const plain = typedPage(researchRecord(), "/shelf", null, pageShelf(undefined));
  assert.match(plain, /<h1>Raw send cancellation study<\/h1>/);
  assert.doesNotMatch(plain, /article-reader/);
});

test("cards in library and Agents show useful title, dek, attribution, preserved picture, and cleaned long-note fallback", () => {
  const longText = "# Send cancellation\n\n- Queue holds mail for 5 to 30 seconds before dispatch.\n- Scheduled sends return to drafts instead of sending.";
  const withArticleNoPic = makeNote("01JNOTE0000000000000000001", longText);
  const withArticleAndPic = makeNote("01JNOTE0000000000000000002", longText, { id: "pic1", url: "/f/existing.png", mime: "image/png", bytes: 1024 });
  const longNoArticle = makeNote("01JNOTE0000000000000000003", longText);
  const shortNoArticle = makeNote("01JNOTE0000000000000000004", "Short reminder");

  const articles = new Map<string, ArticleView>([
    [withArticleNoPic.id, SAMPLE_ARTICLE],
    [withArticleAndPic.id, SAMPLE_ARTICLE],
  ]);
  const ctx = baseCtx(articles);

  const c1 = card(ctx, withArticleNoPic, LIFE);
  assert.match(c1, />Can you undo a sent email\?<\/a>/);
  assert.match(c1, /You have a few seconds to stop an email/);
  assert.match(c1, /Research by researcher · Updated with notes from assistant and writer/);
  assert.doesNotMatch(c1, /researcher&#39;s note|researcher's note/);

  const c2 = card(ctx, withArticleAndPic, LIFE);
  assert.match(c2, /<img src="\/shelf\/f\/existing\.png"/, "preserves existing picture");
  assert.match(c2, />Can you undo a sent email\?<\/a>/);
  assert.match(c2, /<p class="card-dek">You have a few seconds to stop an email/);
  assert.match(c2, /<p class="card-attr">Research by researcher · Updated with notes from assistant and writer<\/p>/);

  const c3 = card(ctx, longNoArticle, LIFE);
  assert.match(c3, />Send cancellation<\/a>/);
  assert.match(c3, /Queue holds mail for 5 to 30 seconds/);
  assert.match(c3, /By researcher ·/);
  assert.doesNotMatch(c3, /researcher&#39;s note|researcher's note/);

  const c4 = card(ctx, shortNoArticle, LIFE);
  assert.match(c4, /researcher&#39;s note/);

  // Agents view reuses card(), so long notes and articles render identically there too.
  const agentHtml = libraryPage(ctx, { kind: "agent", agent: "researcher", hand: false }, {
    kind: "agent",
    hand: null,
    data: {
      week: { handle: "researcher", janitor: false, found: [withArticleNoPic, longNoArticle], foundTotal: 2, handedTo: 0, used: { items: 0, works: 0 }, passed: 0, passedTo: [], waiting: 0 },
      handedTo: [],
      passedOn: [],
      found: [withArticleNoPic, longNoArticle],
      works: [],
      knows: [],
      lives: new Map([[withArticleNoPic.id, LIFE], [longNoArticle.id, LIFE]]),
    },
  }, null);
  assert.match(agentHtml, />Can you undo a sent email\?<\/a>/);
  assert.match(agentHtml, />Send cancellation<\/a>/);
  assert.doesNotMatch(agentHtml, /researcher&#39;s note|researcher's note/);
});

test("shelf detail renders readable article and long-note Markdown with accessible toggle to original note and additions", () => {
  const longText = "# Send cancellation\n\nQueue holds mail for 5 to 30 seconds. See [docs](https://docs.example.com/q) and ![nope](https://evil.example.com/x.png).";
  const noteWithArticle = makeNote("01JNOTE0000000000000000010", longText);
  const longNoteOnly = makeNote("01JNOTE0000000000000000011", longText);

  const ctx = baseCtx(new Map([[noteWithArticle.id, SAMPLE_ARTICLE]]));
  const openArticle = libraryPage(ctx, { kind: "all", state: "", q: "", topic: "", saver: "", type: "", source: "" }, {
    kind: "all",
    view: { kind: "all", state: "", q: "", topic: "", saver: "", type: "", source: "" },
    data: { items: [noteWithArticle], lives: new Map([[noteWithArticle.id, LIFE]]), total: 1, counts: { all: 1, new: 0, again: 0, unused: 1, done: 0 }, topics: [], projects: [] },
    extras: { savers: ["researcher"], types: [], sources: [] },
  }, { item: noteWithArticle, life: LIFE, uses: [], usesTotal: 0 });
  assert.match(openArticle, /<h2 id="dt-title">Can you undo a sent email\?<\/h2>/);
  assert.match(openArticle, /class="md article-prose"/);
  assert.match(openArticle, /Original note &amp; additions/);
  assert.match(openArticle, /<pre class="orig-note"># Send cancellation/);
  assert.match(openArticle, /Put the undo button beside queue status\./);
  assert.doesNotMatch(openArticle, /<img[^>]*evil\.example\.com/);

  const openLongNote = libraryPage(baseCtx(), { kind: "all", state: "", q: "", topic: "", saver: "", type: "", source: "" }, {
    kind: "all",
    view: { kind: "all", state: "", q: "", topic: "", saver: "", type: "", source: "" },
    data: { items: [longNoteOnly], lives: new Map([[longNoteOnly.id, LIFE]]), total: 1, counts: { all: 1, new: 0, again: 0, unused: 1, done: 0 }, topics: [], projects: [] },
    extras: { savers: ["researcher"], types: [], sources: [] },
  }, { item: longNoteOnly, life: LIFE, uses: [], usesTotal: 0 });
  assert.match(openLongNote, /<h2 id="dt-title">Send cancellation<\/h2>/);
  assert.match(openLongNote, /href="https:\/\/docs\.example\.com\/q"/);
  assert.match(openLongNote, /\[image: nope\]/);
  assert.match(openLongNote, />Original note<\/summary>/);
  assert.match(openLongNote, /<pre class="orig-note"># Send cancellation/);
});

test("noteParts extracts clean heading and dek for multiline and single-paragraph long notes", () => {
  const multi = noteParts("## **Heading** with [link](https://example.com)\n- First bullet point\n- Second bullet point");
  assert.equal(multi.long, true);
  assert.equal(multi.title, "Heading with link");
  assert.equal(multi.dek, "First bullet point Second bullet point");

  const para = noteParts("First sentence explains the whole pattern clearly. " + "More detail follows here. ".repeat(6));
  assert.equal(para.long, true);
  assert.equal(para.title, "First sentence explains the whole pattern clearly.");
  assert.ok(para.dek.startsWith("More detail follows here."));
});

test("CSS uses local serif tokens and no remote imports or URLs", () => {
  for (const name of ["shelf.css", "typed.css"]) {
    const css = readFileSync(new URL(`../src/server/page/assets/${name}`, import.meta.url), "utf8");
    assert.match(css, /--font-serif:/, `${name} defines local serif token`);
    assert.doesNotMatch(css, /@import|https?:\/\//i, `${name} has no remote imports or URLs`);
  }
});

test("page previews use authenticated shelf media and never fetch an external figure on a board", () => {
  const ctx = { ...baseCtx(), mediaBases: ["https://example.org/shelf"] };
  const id = "01JZZZZZZZZZZZZZZZZZZZZZZZ";
  const page: ShelfItem = { ...makeNote(id, "Reference"), kind: "page", title: "Research", images: ["https://elsewhere.example/shelf/m/" + id] };
  assert.doesNotMatch(card(ctx, page, LIFE), /<img |elsewhere/);
  page.images!.push("https://example.org/shelf/m/" + id);
  assert.ok(card(ctx, page, LIFE).includes('src="/shelf/m/' + id + '"'));
});

// ---------------------------------------------------------------- APP-144: reader fixes from the APP-125 audits

test("APP-144: each figure shows once with one caption, even when the article Markdown also references it; anchors stay", () => {
  const rec = researchRecord();
  const body = (rec.doc as any).body;
  body.figures = [
    { image: "https://assets.example.com/queue.png", caption: "Composer queue state" },
    { image: "https://assets.example.com/drafts.png", caption: "Scheduled send back in drafts" },
  ];
  const article: ArticleView = { ...SAMPLE_ARTICLE, markdown: "Lead.\n\n![Drafts](https://assets.example.com/drafts.png)\n\nAgain ![Drafts](https://assets.example.com/drafts.png) here.\n\n![Queue](https://assets.example.com/queue.png)" };
  const html = typedPage(rec, "/shelf", null, pageShelf(article));
  assert.equal(html.match(/<img src="https:\/\/assets\.example\.com\/drafts\.png"/g)?.length, 1);
  assert.equal(html.match(/Scheduled send back in drafts/g)?.length, 1);
  assert.match(html, /<figure class="article-figure"><img src="https:\/\/assets\.example\.com\/drafts\.png" alt="Drafts"[^>]*><figcaption>Scheduled send back in drafts<\/figcaption><\/figure>/);
  assert.equal(html.match(/<img src="https:\/\/assets\.example\.com\/queue\.png"/g)?.length, 1, "cover once");
  assert.equal(html.match(/Composer queue state/g)?.length, 2, "cover caption and alt only");
  assert.match(html, /<li id="f-1">/);
  assert.match(html, /<li id="f-2">/);

  // A figure the article does not show stays in the original, captioned.
  const notShown = typedPage(rec, "/shelf", null, pageShelf({ ...SAMPLE_ARTICLE, markdown: "No pictures here." }));
  assert.match(notShown, /<section class="article-original-body"[\s\S]*<figure><img src="https:\/\/assets\.example\.com\/drafts\.png"[^>]*><figcaption>Scheduled send back in drafts<\/figcaption>/);
});

test("APP-144: an inline image keeps its place with its caption after it; unlisted images stay neutralized", () => {
  const html = '<p>See <img src="https://a.example.com/1.png" alt="One" loading="lazy"> now.</p>\n<p><img src="https://a.example.com/1.png" alt="One"></p>';
  const out = captionProse(html, [{ image: "https://a.example.com/1.png", caption: "First <figure>" }]);
  assert.equal(out.html, '<p>See <img src="https://a.example.com/1.png" alt="One" loading="lazy"><span class="article-caption">First &lt;figure&gt;</span> now.</p>\n');
  assert.deepEqual([...out.shown], ["https://a.example.com/1.png"]);
});

test("APP-144: work notes say where a cited finding is now: same, moved or no exact match; linked only on the page", () => {
  const base = { by: "writer", at: "2026-12-13T06:10:00Z", text: "Note.", work: "FIN-50", version: 1, finding: 1 };
  const notes = [base, { ...base, currentIndex: 1 }, { ...base, currentIndex: 0 }, { ...base, currentIndex: null }];
  const page = additionsHtml(notes, "owner", { findingLinks: true });
  const items = page.split("<li>").slice(1);
  assert.match(items[0]!, / · Finding 2 \(v1\) · <time/);
  assert.match(items[1]!, / · Finding <a href="#f-2">2<\/a> \(v1\) · <time/);
  assert.match(items[2]!, / · Finding 2 \(v1\), moved to <a href="#f-1">1<\/a> · <time/);
  assert.match(items[3]!, / · Finding 2 \(v1\), no exact match now · <time/);
  assert.doesNotMatch(additionsHtml(notes, "owner"), /href="#f-/);
});

test("APP-144: long work links are shortened with the full address kept; dates and small text hold their size", () => {
  const s = pageShelf(SAMPLE_ARTICLE);
  const long = "https://work.example.com/work/a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6/outputs/final";
  s.research!.uses[0]!.work.url = long;
  const html = typedPage(researchRecord(), "/shelf", null, s);
  assert.match(html, new RegExp(`<a class="url" href="${long}" title="${long}"[^>]*>work\\.example\\.com/work/a1b2c3d4e5f6a7b8c…</a>`));

  const typed = readFileSync(new URL("../src/server/page/assets/typed.css", import.meta.url), "utf8");
  assert.doesNotMatch(typed, /font-size:\s*(?:[0-9]|1[01])px/, "no typed text under 12 px");
  assert.doesNotMatch(typed, /font:[^;]*\b(?:[0-9]|1[01])px/);
  assert.match(typed, /\.addition-meta time \{ white-space:nowrap; \}/);
  assert.match(typed, /\.meta \.ticket a \{[^}]*min-block-size:1\.5rem/);
  assert.match(typed, /\.article-toggle\.kit-button\[data-size="compact"\] \{[^}]*min-block-size:var\(--control-height\)/);
  const shelf = readFileSync(new URL("../src/server/page/assets/shelf.css", import.meta.url), "utf8");
  assert.match(shelf, /\.article-toggle\.kit-button, \.article-original > summary\.kit-button \{ min-height: calc\(var\(--size-2\) \+ var\(--s-1\)\)/);
  assert.match(shelf, /@media \(pointer: coarse\) \{\n  \.article-toggle\.kit-button, \.article-original > summary\.kit-button \{ min-height: var\(--size-4\); \}/);
  assert.match(shelf, /\.addition-meta time \{ white-space: nowrap; \}/);
});

test("APP-144: the byline reads unlike a caption, the stale answer is body serif, and prose keeps a reading measure", () => {
  const css = readFileSync(new URL("../src/server/page/assets/typed.css", import.meta.url), "utf8");
  const rule = (sel: string) => new RegExp(`(?:^|\\n)${sel.replace(/[.]/g, "\\.")} \\{([^}]*)\\}`).exec(css)?.[1] ?? "";
  assert.match(rule(".article-byline"), /"National Park"/);
  assert.doesNotMatch(rule(".article-byline"), /Martian Mono|--study-meta/);
  assert.match(rule(".answer.stale-answer"), /var\(--font-serif\)/);
  assert.match(rule(".answer.stale-answer"), /border-left:0/);
  assert.match(rule(".article-prose"), /max-width:30em/);
  // A current article never shows the stale line, even if the caller says stale.
  const both = typedPage(researchRecord(), "/shelf", null, { ...pageShelf(SAMPLE_ARTICLE), stale: true });
  assert.ok(!both.includes("stale-note"));
  const stale = typedPage(researchRecord(), "/shelf", null, { ...pageShelf(), stale: true });
  assert.match(stale, /<h1>Raw send cancellation study<\/h1><p class="stale-note">The source changed\. You’re reading the latest original\.<\/p><p class="answer stale-answer">Original short answer from the worker\.<\/p>/);
  assert.ok(!stale.includes("article-byline"));
});

test("edited reports retain images declared by the original and block undeclared images", () => {
  const item: ShelfItem = { ...makeNote("report", "Reference"), kind: "page", title: "Mail", body: "Original", images: ["https://assets.example.com/queue.png"] };
  const html = reportPage({ item, article: SAMPLE_ARTICLE, base: "/shelf", now: NOW });
  assert.match(html, /<img src="https:\/\/assets\.example\.com\/queue\.png"/);
  assert.doesNotMatch(html, /<img[^>]*evil\.example/);
});
