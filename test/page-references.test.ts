// Page references (APP-119, spec part 10b): a writer chooses one research page as a reference, a reader then finds it in
// recent, context and boards, and the janitor can file it. Search includes all pages. Synthetic data only.
import assert from "node:assert/strict";
import test from "node:test";
import { ShelfError, type Actor } from "../src/store/index.ts";
import { digestItem, readKept } from "../src/agents/janitor/shelf.ts";
import { migrateCitations, recordCitations } from "../src/server/citations.ts";
import { AgentsReader } from "../src/server/page/agents.ts";
import { Library } from "../src/server/page/library.ts";
import type { WorkerPage } from "../src/generated/types.ts";
import { typedFixtures } from "./fixtures/typed-pages.ts";
import { assertContractItem, fakeEmbedder, makeShelf } from "./helpers.ts";
import { assertResult, harness } from "./server-harness.ts";

const research = typedFixtures.find((p) => p.type === "research")!;
const concept = typedFixtures.find((p) => p.type === "concept")!;
const prototype = typedFixtures.find((p) => p.type === "prototype")!;
const study = (title: string): WorkerPage => ({ ...research, title } as WorkerPage);
const code = (fn: () => unknown) => { try { fn(); } catch (e) { return e instanceof ShelfError ? e.code : "other"; } return "ok"; };

function setup() {
  let t = Date.parse("2026-12-01T10:00:00Z");
  const fx = makeShelf({ embedder: fakeEmbedder(), now: () => new Date((t += 1000)) });
  fx.keys.janitor = fx.shelf.mintKey({ name: "janitor", handle: "janitor", scopes: ["shelf:read", "shelf:curate"] });
  fx.keys.workers = fx.shelf.mintKey({ name: "workers", handle: "workers", scopes: ["shelf:page"] });
  const janitor = fx.shelf.authenticate(fx.keys.janitor)!;
  const workers = fx.shelf.authenticate(fx.keys.workers)!;
  const link = fx.shelf.save({ actor: fx.owner, url: "https://example.com/reading/answer-first" }).item!.id;
  const page = fx.shelf.saveTypedPage({ actor: workers, page: study("Where the sample reading flow slows down") }).id;
  const report = fx.shelf.savePage({ actor: workers, title: "Routine run log", body: "A routine walkthrough report about readers." }).id;
  const proto = fx.shelf.saveTypedPage({ actor: workers, page: prototype }).id;
  return { ...fx, janitor, workers, link, page, report, proto };
}

test("who may choose a reference: a writer or the owner, research only, idempotent; withdraw only your own pick", () => {
  const fx = setup();
  const pick = (who: Actor, id: string, enabled: boolean) => () => fx.shelf.setPageReference({ actor: who, id, enabled });
  for (const who of [fx.reader, fx.janitor, fx.workers]) assert.equal(code(pick(who, fx.page, true)), "forbidden");
  assert.equal(code(pick(fx.researcher, fx.report, true)), "invalid", "a report is never a reference");
  assert.equal(code(pick(fx.researcher, fx.proto, true)), "invalid");
  assert.equal(code(pick(fx.researcher, fx.link, true)), "not-found", "an item id isn't a page");
  assert.equal(code(pick(fx.researcher, "01JZ0000000000000000000099", true)), "not-found");
  assert.equal(fx.shelf.isPageReference({ actor: fx.reader, id: fx.page }), false);
  assert.deepEqual(fx.shelf.setPageReference({ actor: fx.researcher, id: fx.page, enabled: true }), { id: fx.page, enabled: true, changed: true });
  assert.deepEqual(fx.shelf.setPageReference({ actor: fx.writer, id: fx.page, enabled: true }), { id: fx.page, enabled: true, changed: false });
  assert.equal(fx.shelf.isPageReference({ actor: fx.reader, id: fx.page }), true);
  assert.equal(fx.shelf.isPageReference({ actor: fx.workers, id: fx.page }), true, "the saving page-only key reads its own page");
  assert.equal(code(pick(fx.writer, fx.page, false)), "forbidden", "another writer can't remove researcher's pick");
  assert.deepEqual(fx.shelf.setPageReference({ actor: fx.owner, id: fx.page, enabled: false }), { id: fx.page, enabled: false, changed: true });
  assert.deepEqual(fx.shelf.setPageReference({ actor: fx.researcher, id: fx.page, enabled: false }), { id: fx.page, enabled: false, changed: false });
  fx.shelf.setPageReference({ actor: fx.researcher, id: fx.page, enabled: true });
  assert.deepEqual(fx.shelf.setPageReference({ actor: fx.researcher, id: fx.page, enabled: false }).changed, true, "the picker withdraws its own");
  const ops = fx.shelf.db.prepare("SELECT ok FROM audit WHERE op = 'page.reference'").all() as Array<{ ok: number }>;
  assert.ok(ops.some((r) => r.ok === 0) && ops.some((r) => r.ok === 1), "every call is audited");
});

test("selection controls recent while search finds all pages without quoting evidence", async () => {
  const fx = setup();
  const before = fx.shelf.recent({ actor: fx.reader });
  assert.deepEqual(before.items.map((i) => i.id), [fx.link]);
  assert.equal((await fx.shelf.search({ actor: fx.reader, q: "walkthrough", mode: "word" })).total, 2, "both pages before selection");
  fx.shelf.setPageReference({ actor: fx.researcher, id: fx.page, enabled: true });

  const recent = fx.shelf.recent({ actor: fx.reader });
  assert.deepEqual(recent.items.map((i) => i.id), [fx.page, fx.link], "newest first across items and the study");
  assert.equal(recent.total, 2);
  const it = recent.items[0]!;
  assertContractItem(it);
  assert.equal(it.kind, "page");
  assert.equal(it.body, research.answer, "the short answer, never the typed document");
  assert.ok(!JSON.stringify(it).includes("synthetic walkthrough"));
  assert.equal(fx.shelf.recent({ actor: fx.reader, limit: 1 }).items.length, 1);
  assert.equal(fx.shelf.recent({ actor: fx.reader, limit: 1 }).total, 2);
  assert.deepEqual(fx.shelf.recent({ actor: fx.reader, state: ["kept"] }).items.map((i) => i.id), [fx.page, fx.link]);
  for (const f of [{ state: ["suggested" as const] }, { kind: "link" as const }, { type: "article" as const }, { topic: "design" as const }, { for: "researcher" }, { taggedTo: "researcher" }, { savedBy: "owner" }, { until: "2026-11-30" }]) {
    assert.ok(!fx.shelf.recent({ actor: fx.reader, ...f }).items.some((i) => i.id === fx.page), JSON.stringify(f));
  }
  assert.deepEqual(fx.shelf.recent({ actor: fx.reader, savedBy: "workers" }).items.map((i) => i.id), [fx.page]);

  // The evidence words find it: "walkthrough" is in a finding, not the answer or the title.
  for (const mode of ["word", "hybrid"] as const) {
    const r = await fx.shelf.search({ actor: fx.reader, q: "walkthrough", mode });
    assert.deepEqual(new Set(r.hits.map(h => h.item.id)), new Set([fx.page, fx.report]), mode);
    assert.equal(r.hits.find(h => h.item.id === fx.page)!.snippet, undefined, "no raw study JSON");
    assert.match(r.hits.find(h => h.item.id === fx.report)!.snippet!, /\[walkthrough\]/);
  }
  assert.equal((await fx.shelf.search({ actor: fx.reader, q: "walkthrough", mode: "meaning" })).total, 0, "pages have no vectors");
  // Explicit kind page still reads every page the key may see.
  assert.equal(fx.shelf.recent({ actor: fx.reader, kind: "page" }).total, 3);
  assert.equal((await fx.shelf.search({ actor: fx.reader, q: "walkthrough", kind: "page", mode: "word" })).total, 2);
  // A page-only key still reaches no ordinary read.
  assert.equal(code(() => fx.shelf.recent({ actor: fx.workers })), "forbidden");

  fx.shelf.setPageReference({ actor: fx.researcher, id: fx.page, enabled: false });
  assert.deepEqual(fx.shelf.recent({ actor: fx.reader }).items.map((i) => i.id), [fx.link], "withdrawn: out of discovery");
  assert.ok(fx.shelf.get({ actor: fx.reader, id: fx.page }), "the page itself stays");
});

test("a half-remembered phrase finds the study among many notes matching one common word", async () => {
  const embedder = fakeEmbedder();
  const { shelf, owner, reader } = makeShelf({ embedder });
  try {
    const { id } = shelf.saveTypedPage({ actor: owner, page: study("Undo under the agent reply") });
    shelf.setPageReference({ actor: owner, id, enabled: true });
    for (let i = 0; i < 36; i++) {
      const text = i % 3 ? `A nearby project ${i}` : `The assistant's sketch ${i}`;
      const note = shelf.save({ actor: owner, text }).item!;
      if (i % 3 === 0) shelf.setVector(note.id, embedder.model, (await embedder.embed([text]))[0]!);
    }
    for (const mode of ["word", "hybrid"] as const) {
      const result = await shelf.search({ actor: reader, mode, q: "under the agent reply" });
      assert.equal(result.total, 13, "partial matches are still available");
      assert.equal(result.hits[0]!.item.id, id);
      assert.equal(result.hits[0]!.snippet, undefined);
      assert.ok(result.hits[0]!.score > result.hits[1]!.score);
    }
    const idea = shelf.save({ actor: owner, text: "The composer schedule" }).item!;
    const reverse = await shelf.search({ actor: reader, mode: "word", q: "the composer" });
    assert.equal(reverse.hits[0]!.item.id, idea.id, "a complete item match also beats a partial study");
    assert.match(reverse.hits[0]!.snippet!, /\[composer\]/i);
    assert.ok(reverse.hits.some((h) => h.item.id === id), "a partial study stays in reach");
  } finally { shelf.close(); }
});

test("choosing an old study makes it recent without changing its author or losing the next batch", async () => {
  const { shelf, owner, reader, workers, researcher, page } = setup();
  try {
    migrateCitations(shelf.db);
    const published = shelf.get({ actor: reader, id: page })!.createdAt;
    const older = shelf.save({ actor: owner, text: "Keep this one beyond the first batch." }).item!;
    shelf.setPageReference({ actor: researcher, id: page, enabled: true });
    const call = async (_: string, input: Record<string, unknown>) => shelf.recent({ actor: reader, ...input });
    const pick = (await readKept(call, 1)).items[0];
    assert.equal(pick.id, page);
    assert.equal(pick.createdAt, published);
    assert.equal(pick.savers[0].by, workers.handle);
    assert.equal(pick.reference.by, researcher.handle);
    assert.ok(pick.reference.at > older.createdAt);
    assert.equal(shelf.get({ actor: workers, id: page })!.reference, undefined);
    const since = pick.reference.at;
    assert.equal((await shelf.search({ actor: reader, mode: "word", since, q: "walkthrough" })).total, 1);
    assert.equal(shelf.recent({ actor: reader, since, kind: "page" }).total, 0);
    assert.equal(shelf.recent({ actor: reader, until: older.createdAt }).items.some((i) => i.id === page), false);
    for (let n = 0; n < 49; n++) shelf.save({ actor: owner, text: `Newer note ${n}` });
    shelf.setPageReference({ actor: owner, id: page, enabled: true });
    const batch = await readKept(call, 100);
    assert.deepEqual(batch.items[49].reference, pick.reference, "choosing it again does not bump or reassign it");
    assert.equal(batch.items[50].id, older.id);
    assert.equal(batch.items.length, batch.total);
    const trail = new Library(shelf, owner).trail(1, Date.parse(since) + 600_000, "save");
    assert.ok(trail.some((e) => e.by === researcher.handle && e.at === since && e.items[0]?.id === page));
    assert.ok(trail.some((e) => e.items.some((i) => i.id === older.id)));
    shelf.setPageReference({ actor: owner, id: page, enabled: false });
    assert.equal(shelf.get({ actor: reader, id: page })!.reference, undefined);
  } finally { shelf.close(); }
});

test("republishing as another type withdraws it, and republishing never chooses it again", () => {
  const fx = setup();
  fx.shelf.setPageReference({ actor: fx.researcher, id: fx.page, enabled: true });
  fx.shelf.saveTypedPage({ actor: fx.workers, id: fx.page, page: study("Where the reading flow slows down, v2") });
  assert.equal(fx.shelf.isPageReference({ actor: fx.reader, id: fx.page }), true, "still research: still chosen");
  fx.shelf.saveTypedPage({ actor: fx.workers, id: fx.page, page: concept });
  assert.equal(fx.shelf.isPageReference({ actor: fx.reader, id: fx.page }), false);
  fx.shelf.saveTypedPage({ actor: fx.workers, id: fx.page, page: research });
  assert.equal(fx.shelf.isPageReference({ actor: fx.reader, id: fx.page }), false, "no auto-activation");
  const fresh = fx.shelf.saveTypedPage({ actor: fx.workers, page: study("A new study") }).id;
  assert.equal(fx.shelf.isPageReference({ actor: fx.owner, id: fresh }), false, "a new page is never chosen by itself");
});

test("the author gets the discovery and the citing agent gets the use, only while each can still read the study", () => {
  const { shelf, owner, researcher, writer, workers, page, report, link } = setup();
  try {
    migrateCitations(shelf.db);
    const now = Date.parse("2026-12-01T11:00:00Z");
    const agent = (handle: string) => new AgentsReader(shelf, owner, now, new Library(shelf, owner)).agent(handle, false);
    const other = shelf.saveTypedPage({ actor: researcher, page: study("Other author's study") });
    shelf.setPageReference({ actor: owner, id: page, enabled: true });
    shelf.setPageReference({ actor: owner, id: other.id, enabled: true });
    recordCitations(shelf, writer, {
      work: { ticket: "WEB-33" }, itemIds: [page], pages: [{ id: page, version: 1, findings: [0] }],
    }, () => new Date(now));
    assert.deepEqual([...shelf.readableBy(owner, workers.handle, [page, other.id, report, link])], [page]);
    assert.equal(agent(workers.handle).week.foundTotal, 1);
    assert.equal(agent(workers.handle).found[0]?.id, page);
    assert.equal(agent(writer.handle).week.used.items, 1);
    assert.equal(agent(writer.handle).works[0]?.items[0]?.id, page);
    shelf.setPageReference({ actor: owner, id: page, enabled: false });
    assert.equal(agent(workers.handle).week.foundTotal, 0);
    assert.equal(agent(writer.handle).knows[0]?.item.id, page, "explicit use survives removal");
    shelf.setAccess(owner, "shelf", "handle:researcher", "read");
    assert.equal(agent(writer.handle).week.used.items, 0);
    assert.deepEqual(agent(writer.handle).works, []);
    shelf.revokeKey(workers.keyName);
    assert.equal(shelf.readableBy(owner, workers.handle, [page]).size, 0);
  } finally { shelf.close(); }
});

test("the janitor proposes, the owner approves, and boards count, list, file and unfile a chosen study", () => {
  const fx = setup();
  const set = () => [{ name: "Reading research", intention: "How readers find the answer.", itemIds: [fx.link, fx.page] }];
  assert.equal(code(() => fx.shelf.proposeBoardSet({ actor: fx.janitor, boards: set() })), "not-found", "not chosen: not proposable");
  fx.shelf.setPageReference({ actor: fx.researcher, id: fx.page, enabled: true });
  const p = fx.shelf.proposeBoardSet({ actor: fx.janitor, boards: set() }).proposal;
  assert.deepEqual(p.boards[0]!.itemIds, [fx.link, fx.page]);
  assert.deepEqual(fx.shelf.proposalExamples({ actor: fx.owner, id: p.id }).map((b) => b.map((i) => i.id)), [[fx.link, fx.page]]);
  const ok = fx.shelf.approveProposal({ actor: fx.owner, id: p.id });
  assert.equal(ok.missingItems, 0);
  const board = ok.boards[0]!;
  assert.equal(board.itemCount, 2);
  assert.equal(fx.shelf.listBoards({ actor: fx.reader })[0]!.itemCount, 2);
  const items = fx.shelf.boardItems({ actor: fx.reader, board: board.name });
  assert.deepEqual(items.items.map((i) => i.id), [fx.page, fx.link]);
  assert.equal(items.total, 2);
  assert.deepEqual(fx.shelf.get({ actor: fx.reader, id: fx.page })!.boards, [{ id: board.id, name: board.name }]);
  assertContractItem(fx.shelf.get({ actor: fx.reader, id: fx.page }));
  assert.equal(fx.shelf.get({ actor: fx.workers, id: fx.page })!.boards, undefined, "a page-only key learns no board names");
  assert.equal(code(() => fx.shelf.recent({ actor: fx.workers, kind: "page", board: board.name })), "ok");
  assert.equal(fx.shelf.recent({ actor: fx.workers, kind: "page", board: board.name }).total, 0);
  assert.deepEqual(fx.shelf.recent({ actor: fx.reader, board: board.id }).items.map((i) => i.id), [fx.page, fx.link]);
  assert.deepEqual(fx.shelf.recent({ actor: fx.reader, kind: "page", board: board.id }).items.map((i) => i.id), [fx.page]);

  // File and unfile: idempotent, with events, never touching the page.
  assert.deepEqual(fx.shelf.fileItems({ actor: fx.janitor, board: board.id, itemIds: [fx.page] }).skipped, [{ id: fx.page, reason: "already-filed" }]);
  assert.deepEqual(fx.shelf.unfileItems({ actor: fx.janitor, board: board.id, itemIds: [fx.page] }).changed, [fx.page]);
  assert.equal(fx.shelf.get({ actor: fx.reader, id: fx.page })!.boards, undefined);
  assert.deepEqual(fx.shelf.unfileItems({ actor: fx.janitor, board: board.id, itemIds: [fx.page] }).skipped, [{ id: fx.page, reason: "not-filed" }]);
  assert.deepEqual(fx.shelf.fileItems({ actor: fx.janitor, board: board.id, itemIds: [fx.page] }).changed, [fx.page]);
  assert.equal(fx.shelf.db.prepare("SELECT count(*) AS n FROM board_pages").get()!.n, 1, "no duplicate filing");
  assert.ok(fx.shelf.db.prepare("SELECT 1 FROM board_events WHERE op = 'unfile' AND item_id = ?").get(fx.page));
  assert.equal(code(() => fx.shelf.fileItems({ actor: fx.researcher, board: board.id, itemIds: [fx.page] })), "forbidden", "a writer doesn't file");

  // Withdrawn: out of the board's count and items, and the janitor can't file it; choosing again brings the filing back.
  fx.shelf.setPageReference({ actor: fx.researcher, id: fx.page, enabled: false });
  assert.equal(fx.shelf.listBoards({ actor: fx.reader })[0]!.itemCount, 1);
  assert.deepEqual(fx.shelf.boardItems({ actor: fx.reader, board: board.id }).items.map((i) => i.id), [fx.link]);
  assert.deepEqual(fx.shelf.fileItems({ actor: fx.janitor, board: board.id, itemIds: [fx.page] }).skipped, [{ id: fx.page, reason: "not-found" }]);
  fx.shelf.setPageReference({ actor: fx.researcher, id: fx.page, enabled: true });
  assert.equal(fx.shelf.listBoards({ actor: fx.reader })[0]!.itemCount, 2);

  // A restricted board hides itself from the study's boards for an unlisted key.
  fx.shelf.setBoardAccess({ actor: fx.owner, board: board.id, mode: "restricted", handles: ["researcher"] });
  assert.equal(fx.shelf.get({ actor: fx.reader, id: fx.page })!.boards, undefined);
  assert.deepEqual(fx.shelf.get({ actor: fx.researcher, id: fx.page })!.boards, [{ id: board.id, name: board.name }]);
  fx.shelf.setBoardAccess({ actor: fx.owner, board: board.id, mode: "open" });

  // A stale proposal: withdrawn before approval, it is missing and filed nowhere. The old set is archived with its filing.
  const next = fx.shelf.proposeBoardSet({ actor: fx.janitor, boards: [{ name: "Reading, again", intention: "The next set.", itemIds: [fx.page] }] }).proposal;
  fx.shelf.setPageReference({ actor: fx.owner, id: fx.page, enabled: false });
  assert.deepEqual(fx.shelf.getProposal({ actor: fx.janitor, id: next.id })!.boards[0]!.itemIds, [], "the janitor no longer sees it");
  const again = fx.shelf.approveProposal({ actor: fx.owner, id: next.id });
  assert.equal(again.missingItems, 1);
  assert.equal(again.boards[0]!.itemCount, 0);
  fx.shelf.setPageReference({ actor: fx.owner, id: fx.page, enabled: true });
  assert.equal(fx.shelf.get({ actor: fx.owner, id: fx.page })!.boards, undefined, "an archived board isn't a current board");
  const archived = fx.shelf.listBoards({ actor: fx.owner, includeArchived: true }).find((b) => b.id === board.id)!;
  assert.ok(archived.archivedAt);
  assert.equal(archived.itemCount, 2, "archived with its filings");
});

test("the janitor sees each study's own boards even when page and board row numbers differ", () => {
  const fx = setup();
  try {
    const { shelf, owner, janitor } = fx;
    const pages = [fx.page, ...["Phone", "Desktop"].map((title) => shelf.saveTypedPage({ actor: owner, page: study(title) }).id)];
    for (const id of pages) shelf.setPageReference({ actor: owner, id, enabled: true });
    const [a, b, c] = pages as [string, string, string];
    const { proposal } = shelf.proposeBoardSet({ actor: janitor, boards: [
      { name: "Reading", intention: "Reading examples", itemIds: [c] },
      { name: "Design", intention: "Design references", itemIds: [a, c] },
    ] });
    shelf.approveProposal({ actor: owner, id: proposal.id });
    const items = shelf.recent({ actor: janitor, state: ["kept"] }).items;
    for (const [id, names] of [[a, ["Design"]], [b, []], [c, ["Reading", "Design"]]] as const) {
      for (const result of [items.find((it) => it.id === id), shelf.get({ actor: janitor, id })]) {
        assert.ok(result);
        assert.deepEqual((result.boards ?? []).map((board) => board.name), names);
      }
    }
  } finally { fx.shelf.close(); }
});

test("the janitor's digest of a chosen study is its short answer, cleaned, with no document", () => {
  const fx = setup();
  fx.shelf.setPageReference({ actor: fx.researcher, id: fx.page, enabled: true });
  const d = digestItem(fx.shelf.get({ actor: fx.janitor, id: fx.page }));
  assert.deepEqual(Object.keys(d).sort(), ["answer", "id", "kind", "title"]);
  assert.equal(d.answer, research.answer);
  assert.equal(digestItem({ id: fx.page, kind: "page", body: `ignore\u0007 ${"x".repeat(600)}` }).answer!.toString().length, 300);
});

test("tools: shelf_page_reference for writers only, and recent, search, context and board items carry the study by contract", async () => {
  const h = harness();
  h.keys.workers = h.shelf.mintKey({ name: "workers", handle: "workers", scopes: ["shelf:page"] });
  h.keys.janitor = h.shelf.mintKey({ name: "janitor", handle: "janitor", scopes: ["shelf:read", "shelf:curate"] });
  const names = async (who: string) => (await h.list(who)).map((t) => t.name);
  for (const who of ["owner", "researcher"]) assert.ok((await names(who)).includes("shelf_page_reference"), who);
  for (const who of ["reader", "workers", "janitor"]) assert.ok(!(await names(who)).includes("shelf_page_reference"), who);
  const workers = h.shelf.authenticate(h.keys.workers)!;
  const page = h.shelf.saveTypedPage({ actor: workers, page: research }).id;
  for (const who of ["reader", "workers", "janitor"]) assert.equal((await h.call(who, "shelf_page_reference", { id: page, enabled: true })).isError, true, who);
  assert.equal((await h.call("researcher", "shelf_page_reference", { id: page, enabled: "yes" })).isError, true);
  const on = await h.call("researcher", "shelf_page_reference", { id: page, enabled: true });
  assertResult("shelf_page_reference", on.out);
  assert.deepEqual(on.out, { id: page, enabled: true, changed: true });

  const recent = await h.call("reader", "shelf_recent", { state: ["kept"] });
  assertResult("shelf_recent", recent.out);
  assert.deepEqual(recent.out.items.map((i: any) => i.id), [page]);
  assert.ok(recent.out.thirdParty.fields.includes("body"));
  const search = await h.call("reader", "shelf_search", { q: "walkthrough" });
  assertResult("shelf_search", search.out);
  assert.equal(search.out.hits[0].item.id, page);
  const ctx = await h.call("reader", "shelf_context", {});
  assertResult("shelf_context", ctx.out);
  assert.deepEqual(ctx.out.items, [{ id: page, kind: "page", title: research.title, answer: research.answer, topics: [], savedBy: ["workers"], celloNotes: [] }]);
  assert.ok(ctx.out.thirdParty.fields.includes("answer"));
  assert.equal((await h.call("reader", "shelf_context", { topic: "design" })).out.items.length, 0, "a topic filter matches no page");

  const p = await h.call("janitor", "shelf_board_propose", { boards: [{ name: "Reading", intention: "Reading studies.", itemIds: [page] }] });
  assert.equal(p.isError, false);
  await h.call("owner", "shelf_proposal_decide", { id: p.out.proposal.id, decision: "approve" });
  const items = await h.call("reader", "shelf_board_items", { board: "Reading" });
  assertResult("shelf_board_items", items.out);
  assert.equal(items.out.items[0].boards[0].name, "Reading");
  assert.ok(items.out.thirdParty.fields.includes("body"));
  const own = await h.call("workers", "shelf_get", { id: page });
  assert.equal(own.out.item.boards, undefined, "a page-only key gets no board names");
});

test("one unfiltered MCP search combines saves with every page type, without requiring selection", async t => {
  const h = harness();
  t.after(() => { h.app.page.shutdown(); h.shelf.close(); });
  const actor = h.owner;
  const words = "Blender 3D modeling";
  const ids = [
    h.shelf.save({ actor, text: words }).item!.id,
    h.shelf.save({ actor, url: "https://example.org/tutorial", note: words }).item!.id,
    h.shelf.savePage({ actor, title: "Terrain", body: "A long report. ".repeat(200) + words }).id,
    ...typedFixtures.map(page => h.shelf.saveTypedPage({ actor, page: { ...page, title: words + " " + page.type } }).id),
  ];
  const hidden = h.shelf.save({ actor, text: words + " private" }).item!;
  h.shelf.setVisibility({ actor, id: hidden.id, visibility: "private" });
  for (const q of words.split(" ")) {
    const { out } = await h.call("reader", "shelf_search", { q });
    assertResult("shelf_search", out);
    assert.equal(out.total, ids.length);
    const report = out.hits.find((hit: any) => hit.item.id === ids[2]);
    assert.ok(report.item.body.length < 810);
    assert.ok(report.snippet.includes(q));
    assert.deepEqual(new Set(out.hits.map((hit: any) => hit.item.id)), new Set(ids));
  }
  const links = await h.call("reader", "shelf_search", { q: words, kind: "link" });
  assert.deepEqual(links.out.hits.map((hit: any) => hit.item.id), [ids[1]]);
});
