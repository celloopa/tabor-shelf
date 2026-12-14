// APP-145: the library's text tiles, stacks and card actions after the APP-134 audit of PR 5 (spec part 7). A text
// tile never repeats its card's title, shows no raw Markdown and prints a link's path once; an article card shows its
// summary's first sentence, at most 140 characters, and the item view keeps the whole of it; a stack's new count sits
// on its caption row and an empty board says so; a new card's Keep and Toss share one row. All data is synthetic.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { ArticleView } from "../src/server/articles.ts";
import type { ItemLife, ShelfBoard, ShelfItem } from "../src/generated/types.ts";
import type { BoardSummary, TrailEvent } from "../src/server/page/library.ts";
import { card, excerpt, libraryPage, type Ctx } from "../src/server/page/views.ts";

const NOW = Date.parse("2026-12-12T20:00:00Z");
const LIFE: ItemLife = { state: "unused", derived: "unused", works: 0, again: false };
const ALL = { kind: "all", state: "", q: "", topic: "", saver: "", type: "", source: "" } as const;

function ctx(articles?: ReadonlyMap<string, ArticleView>, boards: BoardSummary[] = []): Ctx {
  return {
    base: "/shelf", csrf: "csrf-token", now: NOW, owner: "owner", back: "/shelf/", q: {},
    rail: { counts: { suggested: 1, kept: 2, tossed: 0 }, boards, projects: [] },
    ticketHref: () => null, agents: [], articles,
  };
}

function item(id: string, o: Partial<ShelfItem>): ShelfItem {
  return {
    id, kind: "link", state: "kept", visibility: "shared",
    savers: [{ by: "researcher", at: "2026-12-11T10:00:00Z", for: [] }],
    enrichment: { state: "done" }, tags: [],
    createdAt: "2026-12-11T10:00:00Z", updatedAt: "2026-12-11T10:00:00Z", ...o,
  } as ShelfItem;
}

/** A summary of the length drafts really have (median 363 characters): two long sentences. */
const LONG_SUMMARY = "Most synthetic readers stopped scrolling once the card showed a single plain sentence that named what the page was about and why it mattered to the work in front of them, rather than a paragraph. "
  + "The rest of the summary belongs in the item view, where there is room for the whole account of how the study was run.";

const ARTICLE: ArticleView = {
  title: "How long a card's words should run",
  summary: LONG_SUMMARY,
  markdown: "# How long a card's words should run\n\nBody.",
  updatedAt: "2026-12-12T18:30:00Z", changes: "", contributors: ["researcher"], additions: [],
};

const tileQ = (html: string) => [...html.matchAll(/<span class="q">([^<]*)<\/span>/g)].map((m) => m[1]!);

test("excerpt: one plain first sentence, at most 140 characters, cut at a word", () => {
  assert.ok(LONG_SUMMARY.length >= 300, "a summary as long as real drafts");
  const e = excerpt(LONG_SUMMARY);
  assert.ok(e.length <= 140, `${e.length}`);
  assert.ok(e.endsWith("…"));
  assert.ok(LONG_SUMMARY.startsWith(e.slice(0, -1)), "a prefix of the summary");
  assert.equal(LONG_SUMMARY[e.length - 1], " ", "cut where a word ends");
  assert.equal(excerpt("A short first sentence that fits. Then a second one."), "A short first sentence that fits.");
  assert.equal(excerpt("## **Bold** heading\n\n- a [link](https://example.com/x) item"), "Bold heading a link item");
  assert.equal(excerpt("#\n\n# \n"), "");
});

test("an article card shows its summary's first sentence; the item view keeps the whole summary; the title shows once", () => {
  const note = item("01JTILE0000000000000000001", { kind: "idea", text: "# Raw\n\nSynthetic research note body." });
  const c = ctx(new Map([[note.id, ARTICLE]]));
  const html = card(c, note, LIFE);
  const [q] = tileQ(html);
  assert.equal(q, excerpt(LONG_SUMMARY));
  assert.ok(q!.length <= 140);
  assert.equal(html.split("How long a card&#39;s words should run").length - 1, 1, "title once, in the caption");
  const page = libraryPage(c, ALL, {
    kind: "all", view: ALL,
    data: { items: [note], lives: new Map([[note.id, LIFE]]), total: 1, counts: { all: 1, new: 0, again: 0, unused: 1, done: 0 }, topics: [], projects: [] },
    extras: { savers: [], types: [], sources: [] },
  }, { item: note, life: LIFE, uses: [], usesTotal: 0 });
  assert.ok(page.includes(`<p class="article-intro">${LONG_SUMMARY.replace(/'/g, "&#39;")}</p>`), "the whole summary when opened");

  // With a picture, the dek is the same first sentence and the picture stays.
  const pic = item("01JTILE0000000000000000002", { kind: "idea", text: "Synthetic.", picture: { id: "p1", url: "/f/p.png", mime: "image/png", bytes: 10 } as NonNullable<ShelfItem["picture"]> });
  const withPic = card(ctx(new Map([[pic.id, ARTICLE]])), pic, LIFE);
  assert.match(withPic, /<img src="\/shelf\/f\/p\.png"/);
  assert.ok(withPic.includes(`<p class="card-dek">${excerpt(LONG_SUMMARY)}</p>`));
});

test("a link's text tile never repeats the card's title: its summary's first sentence, or its site", () => {
  const titled = item("01JTILE0000000000000000003", { url: "https://example.com/a/ref-two", title: "A synthetic reference", description: "It explains the synthetic pattern. And more after that." });
  const html = card(ctx(), titled, LIFE);
  assert.deepEqual(tileQ(html), ["It explains the synthetic pattern."]);
  assert.equal(html.split("A synthetic reference").length - 1, 1, "the title once, in the caption");

  const long = card(ctx(), { ...titled, description: LONG_SUMMARY }, LIFE);
  assert.match(long, /class="pic-none link-summary"/);
  assert.deepEqual(tileQ(long), [excerpt(LONG_SUMMARY)]);

  const bare = item("01JTILE0000000000000000004", { url: "https://example.com/a/ref-two", state: "suggested" });
  const b = card(ctx(), bare, LIFE);
  assert.deepEqual(tileQ(b), ["example.com"]);
  assert.match(b, /<span class="pic-none host"/);
  assert.equal(b.split("example.com/a/ref-two").length - 1, 1, "the path once, in the caption");
  // A new card: its New mark on the state line, and Keep and Toss alone in one row under it.
  assert.match(b, /<div class="crow"><span class="newn">New<\/span><\/div>\n<div class="acts"><form [^>]*data-review="keep">/);
  assert.doesNotMatch(b, /newrow/);
});

test("trail minis and stack covers show no raw Markdown and print a link's path once; an empty board says so", () => {
  const md = item("01JTILE0000000000000000005", { kind: "idea", text: "# Reading path notes\n\nKeep the article dek short and plain." });
  const hash = item("01JTILE0000000000000000006", { kind: "idea", text: "#\n\n# Uncompiled long note fallback\n\nMore words here for the note." });
  const url = item("01JTILE0000000000000000007", { url: "https://example.com/a/kept-one" });
  const board = (id: string, name: string, itemCount: number, covers: ShelfItem[], newCount = 0): BoardSummary => ({
    board: { id, name, intention: "Synthetic.", createdAt: "2026-12-01T00:00:00Z", createdBy: "janitor", access: { mode: "open", handles: [] }, itemCount } as unknown as ShelfBoard,
    newCount, covers, topics: [],
  });
  const boards = [board("01JBOARD000000000000000001", "Reading", 3, [md, hash, url], 1), board("01JBOARD000000000000000002", "Empty one", 0, [])];
  const c = ctx(undefined, boards);
  const events: TrailEvent[] = [{ kind: "save", at: "2026-12-12T18:00:00Z", by: "researcher", items: [md, hash, url] }];
  const trail = libraryPage(c, { kind: "trail", only: "", days: 7 }, { kind: "trail", only: "", days: 7, data: events }, null);
  const home = libraryPage(c, { kind: "home" }, { kind: "home", data: { suggestions: [], newCovers: [url], keptCovers: [md], lately: events, digestFailures: [], changes: null } }, null);
  for (const html of [trail, home]) {
    for (const q of tileQ(html)) assert.doesNotMatch(q, /^#|^\s*$/, q);
    assert.doesNotMatch(html, /<span class="q"># /);
  }
  // A mini shows the site; its caption shows the whole path, once.
  const minis = [...trail.matchAll(/<a class="mini"[^]*?<\/a>/g)].map((m) => m[0]);
  const urlMini = minis.find((m) => m.includes("kept-one"))!;
  assert.match(urlMini, /<span class="q">example\.com<\/span>/);
  assert.equal(urlMini.split("example.com/a/kept-one").length - 1, 1);
  assert.match(trail, /<span class="ml" data-truncates="the item view">Reading path notes<\/span>/);
  // Stacks: the new count on the caption row, never over a cover; an empty board's top card says so.
  const reading = /<a class="stack" href="[^"]*01JBOARD000000000000000001[^]*?<\/a>/.exec(home)![0];
  assert.doesNotMatch(/<span class="pile"[^]*?<\/span>\n/.exec(reading)![0], /newn/);
  assert.match(reading, /<span class="sname"><span class="h">Reading<\/span><span class="num">3<\/span><b class="newn">1 new<\/b><\/span>/);
  const empty = /<a class="stack" href="[^"]*01JBOARD000000000000000002[^]*?<\/a>/.exec(home)![0];
  assert.match(empty, /<span class="pic-none empty-cover"><span class="q">Nothing here yet<\/span>/);
});

test("the sheet keeps Keep and Toss in one row, clamps covers and keeps a site on one line; the script marks busy and restores focus", () => {
  const css = readFileSync(new URL("../src/server/page/assets/shelf.css", import.meta.url), "utf8");
  assert.match(css, /\.acts \{ display: flex; gap: var\(--s-2\); flex-wrap: nowrap; \}/);
  assert.doesNotMatch(css, /\.stack \.pile > \.newn/);
  assert.match(css, /\.stack \.pile > span \.pic-none \.q \{ -webkit-line-clamp: 3;/);
  assert.match(css, /\.pic-none\.host \.q \{[^}]*white-space: nowrap;[^}]*text-overflow: ellipsis;/);
  const touch = ".skip, .brand, .search, .search input, .tabs a { min-height: var(--size-4); }";
  assert.ok(css.indexOf(touch) > css.indexOf(".tabs a { display: inline-flex"));
  assert.match(css, /\.pic-none\.link-summary \.q,[^{]+\{ display: block; font-size: var\(--fs-14\)/);
  const js = readFileSync(new URL("../src/server/page/assets/shelf.js", import.meta.url), "utf8");
  assert.match(js, /scope\.setAttribute\("aria-busy", "true"\)/);
  assert.match(js, /scope\.removeAttribute\("aria-busy"\)/);
  assert.match(js, /target\.focus\(\{ preventScroll: true \}\)/);
});
