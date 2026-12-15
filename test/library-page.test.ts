// The library page (spec part 7, APP-94): boards as home, a board's wall with its filters, the everything view, the
// item beside the wall, projects, the trail and the janitor's set; the life and board writes; the reads behind them
// (every item through the store's read rule). All data is synthetic (example.com URLs, made-up titles and tickets).
import assert from "node:assert/strict";
import test from "node:test";
import { createPage, parseView } from "../src/server/page/index.ts";
import { itemLives, listUses, recordCitations } from "../src/server/citations.ts";
import { setChanges } from "../src/server/page/library.ts";
import { fakeEmbedder, makeShelf, pageClient } from "./helpers.ts";
import type { Topic } from "../src/generated/types.ts";

const ORIGIN = "http://localhost";
const NOW = Date.parse("2026-11-30T12:00:00Z");

function setup() {
  const fx = makeShelf({ embedder: fakeEmbedder(), now: () => new Date(NOW) });
  fx.keys.janitor = fx.shelf.mintKey({ name: "janitor", handle: "janitor", scopes: ["shelf:read", "shelf:curate"] });
  const janitor = fx.shelf.authenticate(fx.keys.janitor)!;
  const lines: Array<Record<string, unknown>> = [];
  const app = createPage({ shelf: fx.shelf, now: () => NOW, timers: false, log: (l) => lines.push(l) });
  const { req, session, form } = pageClient(app, fx.keys.owner!);
  const json = (s: { cookie: string; csrf?: string }, path: string, body: unknown, headers: Record<string, string> = {}) =>
    req(path, { method: "POST", cookie: s.cookie, headers: { "content-type": "application/json", origin: ORIGIN, ...(s.csrf ? { "x-csrf-token": s.csrf } : {}), ...headers }, body: JSON.stringify(body) });
  const html = async (s: { cookie: string }, path: string) => {
    const r = await req(path, { cookie: s.cookie });
    assert.equal(r.status, 200, path);
    return r.text();
  };
  /** Owner-kept links, each enriched with a title and topics; and one approved board holding the first n. */
  const kept = (titles: string[], topics: Array<[Topic, ...Topic[]]> = []) => titles.map((title, i) => {
    const id = fx.shelf.save({ actor: fx.owner, url: `https://example.com/lib/${i}-${title.length}` }).item!.id;
    fx.shelf.setEnrichment(id, { state: "done", title, description: "A made-up page.", classifiers: { type: "article", topics: topics[i] ?? ["design"], source: "example.com", why: "Synthetic." } });
    return id;
  });
  const board = (name: string, itemIds: string[]) => {
    const p = fx.shelf.proposeBoardSet({ actor: janitor, boards: [{ name, intention: `${name} intention.`, itemIds }, { name: "Spare", intention: "Room for more.", itemIds: [] }] }).proposal;
    fx.shelf.approveProposal({ actor: fx.owner, id: p.id });
    return fx.shelf.listBoards({ actor: fx.owner }).find((b) => b.name === name)!;
  };
  return { ...fx, janitor, app, req, session, json, form, html, kept, board, lines };
}

test("parseView: boards, a board's filters, everything with its filters, projects, the trail, the janitor; old tab links still land", () => {
  const B = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
  assert.deepEqual(parseView({}).view, { kind: "home" });
  assert.deepEqual(parseView({ board: B, show: "again", topic: "design" }).view, { kind: "board", board: B, show: "again", topic: "design" });
  assert.deepEqual(parseView({ board: B, show: "nonsense" }).view, { kind: "board", board: B, show: "all", topic: "" });
  assert.equal(parseView({ board: "not-a-board" }).view.kind, "home");
  assert.deepEqual(parseView({ tab: "review" }).view, { kind: "all", state: "suggested", q: "", topic: "", saver: "", type: "", source: "" });
  assert.equal((parseView({ tab: "tossed" }).view as { state: string }).state, "tossed");
  assert.equal((parseView({ tab: "shelf", q: " grids " }).view as { q: string }).q, "grids");
  assert.equal(parseView({ saver: "writer" }).view.kind, "all");
  assert.deepEqual(parseView({ project: "MEM" }).view, { kind: "project", project: "MEM" });
  assert.equal(parseView({ project: "mem; drop" }).view.kind, "home");
  assert.deepEqual(parseView({ view: "trail", only: "use", days: "30" }).view, { kind: "trail", only: "use", days: 30 });
  assert.deepEqual(parseView({ view: "trail", only: "x", days: "9" }).view, { kind: "trail", only: "", days: 7 });
  assert.deepEqual(parseView({ tab: "boards", archived: "1" }).view, { kind: "janitor", archived: true });
  assert.deepEqual(parseView({ proposal: "stale" }).view, { kind: "janitor", archived: false });
  assert.deepEqual(parseView({ view: "projects" }).view, { kind: "projects" });
});

test("boards index: a stack per board with its new count and top tags, the loose New saves and kept stacks", async () => {
  const h = setup();
  const ids = h.kept(["Grid notes", "Type scale", "Spacing"], [["design", "typography"], ["typography"], ["design"]]);
  const b = h.board("Layout <i>refs</i>", ids);
  const fresh = h.shelf.save({ actor: h.researcher, url: "https://example.com/lib/fresh" }).item!.id;
  h.shelf.fileItems({ actor: h.owner, board: b.id, itemIds: [fresh] });
  const s = await h.session();
  const boards = await h.html(s, "/?view=boards");
  assert.match(boards, /<a class="stack" href="\/\?board=[^"]+" data-board="[^"]+">/);
  assert.match(boards, /<span class="h">Layout &lt;i&gt;refs&lt;\/i&gt;<\/span><span class="num">4<\/span>/);
  assert.match(boards, /<b class="newn">1 new<\/b>/);
  assert.match(boards, /<span class="tags">(<span class="tag">(typography|design)<\/span>){2}<\/span>/);
  assert.match(boards, /<span class="h">New saves<\/span><span class="num">1<\/span>/);
  assert.match(boards, /<span class="h">Everything kept<\/span><span class="num">3<\/span>/);
  // The rail lists the boards, each a drop target, and the new saves' count.
  assert.match(boards, /<span class="newn" data-count="suggested">1<\/span>/);
  assert.ok(boards.includes(`data-board="${b.id}"`));
});

test("a board's wall: the filters count and narrow (New, Come back to, Unused, Done), tag chips narrow, keep-all is the new ones", async () => {
  const h = setup();
  const [again, once, unused, mine] = h.kept(["Again", "Once", "Unused", "Mine"], [["motion"], ["design"], ["design"], ["design"]]);
  const fresh = h.shelf.save({ actor: h.researcher, url: "https://example.com/lib/fresh" }).item!.id;
  const b = h.board("Motion", [again!, once!, unused!, mine!]);
  h.shelf.fileItems({ actor: h.owner, board: b.id, itemIds: [fresh] });
  recordCitations(h.shelf, h.researcher, { work: { ticket: "MEM-1" }, itemIds: [again!, once!], again: true });
  recordCitations(h.shelf, h.researcher, { work: { ticket: "MEM-2" }, itemIds: [once!] });
  recordCitations(h.shelf, h.researcher, { work: { ticket: "POST-1" }, itemIds: [mine!] });
  const s = await h.session();
  // The owner's correction: "once" is used twice (so derived Come back to) but he says it's done.
  assert.equal((await h.json(s, "/life", { id: once, life: "one-off" })).status, 200);
  const all = await h.html(s, `/?board=${b.id}`);
  assert.equal((all.match(/<article class="card"/g) ?? []).length, 5);
  for (const [label, n] of [["All", 5], ["New", 1], ["Come back to", 1], ["Unused", 1], ["Done", 2]] as const) {
    assert.match(all, new RegExp(`>${label}<span class="num">${n}</span>`), label);
  }
  assert.match(all, /Keep all 1<\/button>/);
  assert.match(all, /<span class="lbl">Brought up in<\/span><a class="chip" href="\/\?project=MEM">MEM<\/a><a class="chip" href="\/\?project=POST">POST<\/a>/);
  const cards = (html: string) => [...html.matchAll(/<article class="card" id="i-([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(cards(await h.html(s, `/?board=${b.id}&show=new`)), [fresh]);
  assert.deepEqual(cards(await h.html(s, `/?board=${b.id}&show=again`)), [again]);
  assert.deepEqual(cards(await h.html(s, `/?board=${b.id}&show=unused`)), [unused]);
  assert.deepEqual(new Set(cards(await h.html(s, `/?board=${b.id}&show=done`))), new Set([once, mine]));
  assert.deepEqual(cards(await h.html(s, `/?board=${b.id}&topic=motion`)), [again]);
  // An empty filter is not a link, and an empty wall says so.
  h.shelf.review({ actor: h.owner, ids: [fresh], action: "keep" });
  assert.match(await h.html(s, `/?board=${b.id}`), /<span aria-disabled="true">New<span class="num">0<\/span><\/span>/);
  assert.match(await h.html(s, `/?board=${b.id}&show=new`), /class="empty"/);
});

test("the item beside the wall: picture or tile, tags, the saver's note, its life with the owner's mark, its uses, its boards", async () => {
  const h = setup();
  const [id, other] = h.kept(["The item", "Other"]);
  const b = h.board("Home board", [id!]);
  h.shelf.save({ actor: h.writer, url: "https://example.com/lib/0-8", note: "Writer's <b>note</b>" });
  recordCitations(h.shelf, h.researcher, { work: { ticket: "MEM-7" }, itemIds: [id!], note: "Used the <i>outline</i>." });
  const s = await h.session();
  const html = await h.html(s, `/?board=${b.id}&item=${id}`);
  assert.match(html, /<aside class="side detail" id="side" aria-labelledby="dt-title" data-id="[^"]+"/);
  assert.match(html, /<h2 id="dt-title"[^>]*>The item/);
  assert.match(html, /Writer&#39;s &lt;b&gt;note&lt;\/b&gt;/);
  assert.match(html, /Used the &lt;i&gt;outline&lt;\/i&gt;\./);
  assert.match(html, /MEM-7/);
  assert.match(html, /aria-pressed="true" data-action="life">One-off, done</);
  assert.match(html, /From its uses: 1 piece of work/);
  assert.match(html, /<span data-clear hidden>/);
  assert.match(html, /<div class="chips-row" data-boards><a class="chip" href="\/\?board=[^"]+">Home board<\/a>/);
  assert.match(html, /data-board-name="Spare">Spare<\/button>/);
  assert.match(html, /<body class="page-shelf view-board item-open">/);
  // The owner's mark shows as his, with a way to clear it.
  await h.json(s, "/life", { id, life: "resource" });
  const marked = await h.html(s, `/?board=${b.id}&item=${id}`);
  assert.match(marked, /aria-pressed="true" data-action="life">Come back to</);
  assert.match(marked, /You set this today/);
  // What its uses alone say rides on the control, so clearing the mark shows at once.
  assert.match(marked, /data-derived="one-off" data-derived-reason="From its uses: 1 piece of work" data-works="1"/);
  assert.match(marked, /<span class="when">researcher, <time datetime="[^"]+">just now<\/time><\/span>/);
  assert.doesNotMatch(marked, /MEM-7 · MEM|class="tp"/);
  assert.match(marked, /<span data-clear>/);
  // An id the shelf doesn't have, or can't show: the wall with a notice, never an error page.
  const gone = await h.html(s, `/?board=${b.id}&item=01ARZ3NDEKTSV4RRFFQ69G5FAV`);
  assert.match(gone, /That item isn&#39;t on the shelf/);
  assert.doesNotMatch(gone, /class="side detail"/);
  assert.ok(other);
});

test("POST /life: CSRF and Origin are required, bad values are refused, the form answers 303 and JSON its life", async () => {
  const h = setup();
  const [id] = h.kept(["Life"]);
  const s = await h.session();
  assert.equal((await h.json({ cookie: s.cookie }, "/life", { id, life: "one-off" })).status, 403, "no CSRF");
  assert.equal((await h.json(s, "/life", { id, life: "one-off" }, { origin: "https://evil.example.com" })).status, 403, "another origin");
  assert.equal((await h.json(s, "/life", { id, life: "forever" })).status, 400);
  assert.equal((await h.json(s, "/life", { id: "nope", life: "one-off" })).status, 400);
  assert.equal((await h.json(s, "/life", { id: "01ARZ3NDEKTSV4RRFFQ69G5FAV", life: "one-off" })).status, 404);
  assert.equal(itemLives(h.shelf.db, [id!]).get(id!)!.state, "unused");
  const r = await h.json(s, "/life", { id, life: "resource" });
  assert.equal(r.status, 200);
  const body = await r.json() as { id: string; life: { state: string; derived: string; override: { by: string } } };
  assert.equal(body.life.state, "resource");
  assert.equal(body.life.derived, "unused");
  assert.equal(body.life.override.by, "owner");
  const f = await h.form(s, "/life", { csrf: s.csrf, id: id!, life: "derived", back: "/?view=all" });
  assert.equal(f.status, 303);
  assert.equal(f.headers.get("location"), "/?view=all");
  assert.equal(itemLives(h.shelf.db, [id!]).get(id!)!.override, undefined);
  // Signed out: no write.
  assert.equal((await h.req("/life", { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify({ id, life: "one-off" }) })).status, 401);
  assert.ok(h.lines.some((l) => l.op === "life" && l.ok === true));
});

test("POST /file and /unfile: the item goes on and off a board through the store, with CSRF; a form goes back", async () => {
  const h = setup();
  const [id] = h.kept(["Fileable"]);
  const b = h.board("Target", []);
  const s = await h.session();
  assert.equal((await h.json({ cookie: s.cookie }, "/file", { id, board: b.id })).status, 403);
  assert.equal((await h.json(s, "/file", { id, board: "not-a-board" })).status, 400);
  assert.equal((await h.json(s, "/file", { id, board: "01ARZ3NDEKTSV4RRFFQ69G5FAV" })).status, 404);
  const r = await h.json(s, "/file", { id, board: b.id });
  assert.equal(r.status, 200);
  assert.deepEqual(h.shelf.get({ actor: h.owner, id: id! })!.boards!.map((x) => x.id), [b.id]);
  const f = await h.form(s, "/unfile", { csrf: s.csrf, id: id!, board: b.id, back: `/?board=${b.id}` });
  assert.equal(f.status, 303);
  assert.equal(f.headers.get("location"), `/?board=${b.id}`);
  assert.deepEqual(h.shelf.get({ actor: h.owner, id: id! })!.boards ?? [], []);
});

test("projects, a project, the trail and the janitor's set read from the store and escape what they show", async () => {
  const h = setup();
  const [a, b2] = h.kept(["<script>alert(1)</script>", "Second"]);
  recordCitations(h.shelf, h.researcher, { work: { ticket: "MEM-3" }, itemIds: [a!, b2!], note: "<img src=x onerror=alert(2)>" });
  recordCitations(h.shelf, h.writer, { work: { ticket: "POST-9" }, itemIds: [b2!], again: true });
  h.shelf.proposeBoardSet({ actor: h.janitor, boards: [{ name: "Proposed <u>one</u>", intention: "Why & how.", itemIds: [a!] }], note: "From the janitor." });
  const s = await h.session();
  const projects = await h.html(s, "/?view=projects");
  assert.match(projects, /<span class="h">MEM<\/span><span class="num">2<\/span>/);
  assert.match(projects, /<span class="h">POST<\/span><span class="num">1<\/span>/);
  const mem = await h.html(s, "/?project=MEM");
  assert.match(mem, /<h1>MEM<\/h1>/);
  assert.match(mem, /MEM-3/);
  const trail = await h.html(s, "/?view=trail");
  assert.match(trail, /<span class="agent">researcher<\/span> used 2 in <b>MEM-3<\/b>/);
  assert.match(trail, /<span class="agent">janitor<\/span> proposed a set of 1 board/);
  const uses = await h.html(s, "/?view=trail&only=use");
  assert.doesNotMatch(uses, /proposed a set/);
  const jan = await h.html(s, "/?view=janitor");
  assert.match(jan, /Proposed &lt;u&gt;one&lt;\/u&gt;/);
  assert.match(jan, /Why &amp; how\./);
  for (const page of [projects, mem, trail, jan]) {
    assert.ok(!page.includes("<script>alert"), "no raw script");
    assert.ok(!page.includes("<img src=x"), "no raw img");
  }
});

test("listUses and itemLives: uses of an item a key can't see stay hidden; lives count distinct work and honour the mark", () => {
  const h = setup();
  const [open, priv] = h.kept(["Open", "Private"]);
  h.shelf.setVisibility({ actor: h.owner, id: priv!, visibility: "private" });
  // The owner cites both; an agent reading the uses sees only the open one.
  recordCitations(h.shelf, h.owner, { work: { ticket: "MEM-1" }, itemIds: [open!, priv!] });
  recordCitations(h.shelf, h.owner, { work: { ticket: "MEMO-1" }, itemIds: [open!] });
  recordCitations(h.shelf, h.owner, { work: { url: "https://example.com/work" }, itemIds: [open!] });
  assert.deepEqual(listUses(h.shelf, h.researcher).map((u) => u.itemId).sort(), [open, open, open].sort());
  assert.equal(listUses(h.shelf, h.owner).length, 4);
  // A project is its ticket prefix exactly: MEM is not MEMO.
  assert.deepEqual(listUses(h.shelf, h.owner, { project: "MEM" }).map((u) => u.ticket).sort(), ["MEM-1", "MEM-1"]);
  assert.equal(listUses(h.shelf, h.owner, { project: "MEM" })[0]!.project, "MEM");
  assert.equal(listUses(h.shelf, h.owner, { since: "2099-01-01T00:00:00Z" }).length, 0);
  const lives = itemLives(h.shelf.db, [open!, priv!, "01ARZ3NDEKTSV4RRFFQ69G5FAV"]);
  assert.equal(lives.get(open!)!.works, 3);
  assert.equal(lives.get(open!)!.state, "resource");
  assert.equal(lives.get(priv!)!.state, "one-off");
  assert.equal(lives.get("01ARZ3NDEKTSV4RRFFQ69G5FAV")!.state, "unused");
});

test("a private item's card and panel show only to the owner's page; tossed items stay out of boards' walls", async () => {
  const h = setup();
  const [a, gone] = h.kept(["Private one", "Tossed one"]);
  const b = h.board("Mixed", [a!, gone!]);
  h.shelf.setVisibility({ actor: h.owner, id: a!, visibility: "private" });
  h.shelf.review({ actor: h.owner, ids: [gone!], action: "toss" });
  const s = await h.session();
  const wall = await h.html(s, `/?board=${b.id}`);
  assert.ok(wall.includes(`id="i-${a}"`));
  assert.match(wall, /<span class="badge priv">Private<\/span>/);
  assert.ok(!wall.includes(`id="i-${gone}"`));
  // The janitor (an agent) can't see it through the store the page reads.
  assert.equal(h.shelf.get({ actor: h.janitor, id: a! }), null);
});

test("a refused no-script write on /life and /file comes back to its page with a notice in his words, never JSON", async () => {
  const h = setup();
  const [id] = h.kept(["Refusable"]);
  const b = h.board("Target", []);
  const s = await h.session();
  const GONE = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const life = await h.form(s, "/life", { csrf: s.csrf, id: GONE, life: "one-off", back: `/?board=${b.id}` });
  assert.equal(life.status, 303);
  assert.equal(life.headers.get("location"), `/?board=${b.id}&said=life-failed`);
  const page = await h.html(s, life.headers.get("location")!);
  assert.match(page, /<p class="err" role="alert">Couldn&#39;t change how it&#39;s used\. Try again\.<\/p>/);
  // The mark is one-time: the page's own forms come back without it.
  assert.doesNotMatch(page, /name="back" value="[^"]*said=/);
  const file = await h.form(s, "/file", { csrf: s.csrf, id: id!, board: GONE, back: "/?view=all" });
  assert.equal(file.status, 303);
  assert.equal(file.headers.get("location"), "/?view=all&said=file-failed");
  assert.match(await h.html(s, "/?view=all&said=file-failed"), /Couldn&#39;t add it to that board\. Try again\./);
  // JSON still gets the store's answer, and an unknown mark says nothing.
  assert.equal((await h.json(s, "/life", { id: GONE, life: "one-off" })).status, 404);
  assert.doesNotMatch(await h.html(s, "/?said=nonsense"), /class="err"/);
  assert.ok(h.lines.some((l) => l.op === "life" && l.ok === false && l.reason === "not-found"));
});

test("setChanges: a set against the current boards reads as renamed, folded, added and removed", () => {
  const ids = (...n: number[]) => new Set(n.map(String));
  const current = [{ name: "Agent memory", ids: ids(1, 2, 3) }, { name: "Calm review", ids: ids(4, 5) }, { name: "Empty", ids: ids(6, 7) }, { name: "Old", ids: ids(8, 9) }, { name: "Motion", ids: ids(10) }];
  const proposed = [{ name: "Agent memory", ids: ids(1, 2, 3) }, { name: "Calm review", ids: ids(4, 5, 6, 7) }, { name: "Older", ids: ids(8, 9) }, { name: "Colour", ids: ids(11, 12) }];
  assert.deepEqual(setChanges(current, proposed), [
    { kind: "renamed", name: "Old", to: "Older", items: 2 },
    { kind: "folded", name: "Empty", to: "Calm review", items: 2 },
    { kind: "added", name: "Colour", items: 2 },
    { kind: "removed", name: "Motion", items: 1 },
  ]);
  assert.deepEqual(setChanges(current, current), []);
});

test("home and the janitor show the set's changes against the current boards; no version numbers; the rail asks for one answer", async () => {
  const h = setup();
  const [a, b2, c3] = h.kept(["A", "B", "C"]);
  h.board("Layout", [a!, b2!]);
  h.shelf.proposeBoardSet({ actor: h.janitor, boards: [{ name: "Layout", intention: "L.", itemIds: [a!, b2!] }, { name: "Room", intention: "R.", itemIds: [] }, { name: "Colour", intention: "C.", itemIds: [c3!] }] });
  const s = await h.session();
  const boards = await h.html(s, "/?view=boards");
  // Spare (empty, not in the set) is dropped; Room and Colour are new.
  assert.match(boards, /<span class="h">3 changes to your boards<\/span><span>Adds Room, adds Colour, and 1 more\.<\/span>/);
  assert.match(boards, /See the changes<\/span>/);
  assert.match(boards, /<span class="newn">1 to answer<\/span>/);
  const root = await h.html(s, "/");
  assert.match(root, /href="\/\?view=janitor"/);
  assert.match(root, /<span class="newn">1 to answer<\/span>/);
  const jan = await h.html(s, "/?view=janitor");
  assert.match(jan, /<ul class="set-changes"><li>Adds Room, a new board of 0 items<\/li><li>Adds Colour, a new board of 1 item<\/li><li>Drops Spare; its items stay on the shelf<\/li><\/ul>/);
  // One explanation, at a reading measure; no set version anywhere.
  assert.equal((jan.match(/archived with their items/g) ?? []).length, 1);
  for (const page of [root, boards, jan, await h.html(s, "/?view=trail")]) assert.doesNotMatch(page, /set v\d|Board set v/);
});

test("the shelf's own words: You for the owner, home-zone times, plain filters, the keys only where they work, no empty rail squares", async () => {
  const h = setup();
  const [id] = h.kept(["Mine"]);
  const fresh = h.shelf.save({ actor: h.researcher, url: "https://example.com/lib/fresh", note: "From researcher." }).item!.id;
  h.board("Boardy", [id!]);
  // A use late on Nov 29 in Los Angeles is 03:30 UTC on Nov 30: the trail files it under Sunday, Nov 29.
  recordCitations(h.shelf, h.owner, { work: { ticket: "MEM-1" }, itemIds: [id!] }, () => new Date("2026-11-30T03:30:00Z"));
  const s = await h.session();
  const trail = await h.html(s, "/?view=trail");
  assert.match(trail, /<h2 class="day">Sunday, Nov 29<\/h2><div class="ev"><time datetime="2026-11-30T03:30:00\.000Z">7:30 PM<\/time><div class="what"><p><span class="agent">You<\/span> used 1 in <b>MEM-1<\/b>/);
  assert.doesNotMatch(trail, /<kbd>/, "no cards on the trail, so no keys");
  // A save run says how many were used only once some were.
  assert.doesNotMatch(trail, /0 of them used|unused<\/p>/);
  const all = await h.html(s, "/?view=all");
  assert.match(all, /<option value="owner">You<\/option>/);
  assert.match(all, /<option value="">Any type<\/option><option value="article">Articles<\/option><\/select>/);
  assert.match(all, /<nav class="seg" aria-label="Show"><a href="\/\?view=all&amp;state=suggested">New/);
  assert.match(all, /<kbd>a<\/kbd> keep/);
  const item = await h.html(s, `/?view=all&item=${fresh}`);
  assert.match(item, /Link saved by researcher, <time/);
  assert.doesNotMatch(item, /class="grab"|Not described yet|Couldn&#39;t describe/);
  // Every rail row leads with a picture or a drawn mark; the workspace rail/drawer reaches Tossed, Research pages,
  // Pending reviews, Collect, Connected apps, and Sign out, and the phone dock carries the four main destinations.
  assert.doesNotMatch(all, /<span class="thumb" aria-hidden="true"><\/span>/);
  assert.match(all, /id="menu-toggle".*aria-controls="workspace-rail"/);
  assert.match(all, /href="\/\?view=all&amp;state=suggested".*New saves/);
  assert.match(all, /href="\/\?view=all&amp;state=kept".*Kept/);
  assert.match(all, /href="\/\?view=all&amp;kind=page".*Research pages/);
  assert.match(all, /href="\/\?view=all&amp;state=tossed".*Tossed/);
  assert.match(all, /href="\/wiki\?show=suggested".*Pending reviews/);
  assert.match(all, /href="\/collect".*Collect/);
  assert.match(all, /href="\/apps".*Connected apps/);
  assert.match(all, /<div class="rail-foot"><form method="post" action="\/signout">/);
  assert.match(all, /<nav class="dock" aria-label="Quick navigation">/);
  // Boards' count of new matches the New saves stack.
  const boards = await h.html(s, "/?view=boards");
  assert.match(boards, /<h2>Boards<\/h2><span class="newn">1 new<\/span>/);
  assert.match(boards, /<span class="h">New saves<\/span><span class="num">1<\/span>/);
  const board = await h.html(s, `/?board=${h.shelf.listBoards({ actor: h.owner }).find((b) => b.name === "Boardy")!.id}`);
  assert.match(board, /<nav class="seg" aria-label="Filter by use">/);
  assert.match(board, /<p class="meta">Every agent can read it\.<\/p>/);
});

test("a refused no-script /visibility, a /file the shelf skips and a /review of a gone item come back with a notice", async () => {
  const h = setup();
  const [id] = h.kept(["Somewhere"]);
  const s = await h.session();
  const GONE = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const vis = await h.form(s, "/visibility", { csrf: s.csrf, id: GONE, visibility: "private", back: "/?view=all" });
  assert.equal(vis.status, 303);
  assert.equal(vis.headers.get("location"), "/?view=all&said=visibility-failed");
  assert.match(await h.html(s, "/?view=all&said=visibility-failed"), /Couldn&#39;t change who can see it\. Try again\./);
  const b = h.board("Target", []);
  const skip = await h.form(s, "/file", { csrf: s.csrf, id: GONE, board: b.id, back: "/?view=all" });
  assert.equal(skip.headers.get("location"), "/?view=all&said=file-failed");
  const ok = await h.form(s, "/file", { csrf: s.csrf, id: id!, board: b.id, back: "/?view=all" });
  assert.equal(ok.headers.get("location"), "/?view=all");
  const again = await h.form(s, "/file", { csrf: s.csrf, id: id!, board: b.id, back: "/?view=all" });
  assert.equal(again.headers.get("location"), "/?view=all", "already on the board is not a refusal");
  const rev = await h.form(s, "/review", { csrf: s.csrf, ids: GONE, action: "keep", back: "/?view=all" });
  assert.equal(rev.headers.get("location"), "/?view=all&said=review-gone");
});

test("panel navigation returns the same controls, title and classes without rebuilding the wall", async t => {
  const h = setup();
  t.after(() => { h.app.shutdown(); h.shelf.close(); });
  const [first, other] = h.kept(["A <test> & title", "Another card"]);
  const board = h.board("A & B", [first!, other!]);
  h.shelf.tag({ actor: h.owner, id: first!, handles: ["researcher"] });
  recordCitations(h.shelf, h.researcher, { work: { ticket: "APP-2" }, itemIds: [first!] });
  // A revoked, citation-only author still belongs to the historical team.
  const author = h.shelf.authenticate(h.shelf.mintKey({ name: "prior", handle: "prior", scopes: ["shelf:read", "shelf:write"] }))!;
  recordCitations(h.shelf, author, { work: { ticket: "APP-3" }, itemIds: [other!] });
  h.shelf.revokeKey("prior");
  const s = await h.session();
  const headers = { "X-Tabor-Panel": "1" };
  const parts = (html: string) => [
    html.match(/<title>.*?<\/title>/s)?.[0],
    html.match(/<body class="[^"]+"/)?.[0],
    html.match(/<div class="layout[^"]+"/)?.[0],
    html.match(/<aside class="side detail".*?<\/aside>/s)?.[0],
  ];
  for (const view of ["/?board=" + board.id + "&topic=design", "/?view=all&q=test", "/?view=all&state=kept"]) {
    for (const suffix of ["&item=" + first, ""]) {
      const path = view + suffix;
      const full = await h.html(s, path);
      const res = await h.req(path, { cookie: s.cookie, headers });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("cache-control"), "no-store");
      const panel = await res.text();
      assert.doesNotMatch(panel, /<main|<article class="card"/);
      assert.deepEqual(parts(panel), parts(full));
      if (suffix) {
        assert.match(panel, /Hand to prior/);
        assert.match(panel, /APP-2/);
      }
    }
  }
  assert.match(await (await h.req("/", { cookie: s.cookie, headers })).text(), /<main/);
  const path = "/?view=all&item=" + first;
  assert.equal((await h.req(path, { headers })).status, 303);
  h.shelf.setVisibility({ actor: h.owner, id: first!, visibility: "private" });
  assert.match(await (await h.req(path, { cookie: s.cookie, headers })).text(), /Private: agents/);
  h.shelf.revokeKey("owner");
  assert.equal((await h.req(path, { cookie: s.cookie, headers })).status, 303);
});

test("a panel filters after the global handoff and citation limits", t => {
  const h = setup();
  t.after(() => { h.app.shutdown(); h.shelf.close(); });
  const [one, two] = h.kept(["First", "Second"]);
  const actor = h.owner;
  h.shelf.tag({ actor, id: one!, handles: ["researcher"] });
  h.shelf.tag({ actor, id: two!, handles: ["writer"] });
  const newest = h.shelf.handoffs({ actor, limit: 1 })[0]!.itemId;
  const older = newest === one ? two! : one!;
  assert.equal(h.shelf.handoffs({ actor, itemId: older, limit: 1 }).length, 1);
  assert.deepEqual(h.shelf.handoffs({ actor, itemId: older, limit: 1, withinRecent: true }), []);
  h.shelf.db.prepare(`WITH RECURSIVE n(x) AS (VALUES (1) UNION ALL SELECT x+1 FROM n WHERE x<2001)
    INSERT INTO citations(id,item_id,work_ticket,work_key,by,key_name,at)
    SELECT printf('%05d',x), CASE WHEN x=1 THEN ? ELSE ? END, 'APP-'||x, 'APP-'||x, 'researcher', 'researcher', '2026-11-01' FROM n`).run(one!, two!);
  assert.deepEqual(listUses(h.shelf, actor, { panel: { id: one!, known: ["researcher"] } }), []);
});

test("Boards explains a kept recommendation once, drops private sources, and ignores agent-only suggestions", async t => {
  const h = setup();
  t.after(() => { h.app.shutdown(); h.shelf.close(); });
  const [id] = h.kept(["Sketch <script>example</script>"]);
  const other = h.shelf.save({ actor: h.researcher, url: "https://example.com/untested" }).item!.id;
  h.board("Drawing", [id!, other]);
  const session = await h.session();
  const boards = await h.html(session, "/?view=boards");
  const section = boards.split('class="discover"')[1]!.split("</section>")[0]!;
  assert.match(section, /You saved a reference on this topic/);
  assert.doesNotMatch(section, /Wiki views/);
  assert.equal(section.match(/class="discover-entry"/g)?.length, 1);
  assert.ok(!section.includes(other));
  assert.ok(section.includes("&lt;script&gt;"));
  h.shelf.setVisibility({ actor: h.owner, id: id!, visibility: "private" });
  assert.doesNotMatch(await h.html(session, "/?view=boards"), /class="discover"/);
});
