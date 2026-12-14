import { pageClient } from "./helpers.ts";
import { createPage } from "../src/server/page/index.ts";
import { DatabaseSync } from "node:sqlite";
import { migrate, MIGRATIONS } from "../src/store/migrations.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertResult, harness } from "./server-harness.ts";
import { typedFixtures } from "./fixtures/typed-pages.ts";
import { addContribution } from "../src/server/articles.ts";
import { Shelf } from "../src/store/store.ts";

test("a correction follows its finding, loses context on withdrawal and disappears on ambiguity or revision", async t => {
  const h = harness();
  t.after(() => { h.app.page.shutdown(); h.shelf.close(); });
  const page = structuredClone(typedFixtures.find(p => p.type === "research")!);
  const original = { claim: "Export formats", evidence: "The manual says cobaltzip." };
  const extra = { claim: "Profile", evidence: "Use a local profile." };
  page.body.findings = [original];
  const { id } = h.shelf.saveTypedPage({ actor: h.researcher, page });
  h.shelf.setPageReference({ actor: h.owner, id, enabled: true });
  const saved = await h.call("writer", "shelf_contribute", { id, finding: 0, version: 1, text: "Test builds also support amberzip.", work: "LAB-22" });
  assert.equal(saved.isError, false);
  const read = async (tool: string) => {
    const r = await h.call("reader", tool, { q: "amberzip" });
    assertResult(tool, r.out);
    return r.out;
  };
  const search = () => read("shelf_search");
  const context = () => read("shelf_context");
  const first = await search();
  assert.equal(first.hits[0].item.id, id);
  assert.match(first.hits[0].snippet, /writer.*finding 0.*v1.*amberzip/);
  const c = await context();
  assert.equal(c.items[0].passage, first.hits[0].snippet);
  assert.ok(c.thirdParty.fields.includes("passage"));
  h.shelf.setPageReference({ actor: h.owner, id, enabled: false });
  assert.deepEqual((await context()).items, []);
  assert.equal((await search()).total, 1);
  for (const findings of [[extra, original], [original, original], [extra]]) {
    page.body.findings = [findings[0]!, ...findings.slice(1)];
    h.shelf.saveTypedPage({ actor: h.researcher, page, id });
    const r = await search();
    if (findings[1] === original && findings[0] === extra) assert.match(r.hits[0].snippet, /finding 1.*v2/);
    else assert.equal(r.total, 0);
  }
});

test("search enforces note access even when the actor can still see the source", async t => {
  const h = harness();
  t.after(() => { h.app.page.shutdown(); h.shelf.close(); });
  const { shelf, owner, reader } = h;
  const key = shelf.mintKey({ name: "worker", handle: "worker", scopes: ["shelf:page"] });
  const worker = shelf.authenticate(key)!;
  const page = shelf.savePage({ actor: worker, title: "Export samples", body: "The default export." });
  const idea = shelf.save({ actor: owner, text: "Example export." }).item!;
  for (const id of [page.id, idea.id]) addContribution(shelf, h.writer, id, "The quartzpack exception.", { work: "LAB-22" });
  const q = "quartzpack";
  assert.equal((await shelf.search({ actor: worker, q, kind: "page" })).total, 0);
  assert.equal((await shelf.search({ actor: reader, q, mode: "word" })).total, 2);
  shelf.setVisibility({ actor: owner, id: idea.id, visibility: "private" });
  for (const actor of [owner, reader]) assert.equal((await shelf.search({ actor, q, kind: "idea" })).total, 0);
  shelf.setVisibility({ actor: owner, id: idea.id, visibility: "shared" });
  shelf.review({ actor: owner, ids: [idea.id], action: "toss" });
  assert.equal((await shelf.search({ actor: owner, q, state: ["tossed"] })).total, 0);
});

test("explicit aliases preserve collisions, filters and access, and typos are only a hybrid fallback", async t => {
  const dir = mkdtempSync(join(tmpdir(), "shelf-names-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "test.db");
  const h = harness({ shelf: { path } });
  const { id } = h.shelf.savePage({ actor: h.researcher, title: "Lumenbox", body: "Report" });
  const other = h.shelf.savePage({ actor: h.writer, title: "Luminance", body: "Other report" });
  const hidden = h.shelf.save({ actor: h.owner, text: "Hidden idea" }).item!;
  h.shelf.setVisibility({ actor: h.owner, id: hidden.id, visibility: "private" });
  h.app.page.shutdown();
  h.shelf.close();
  const shelf = new Shelf({ path, searchAliases: JSON.stringify({ LBStudio: [id, other.id, hidden.id] }) });
  t.after(() => shelf.close());
  const actor = shelf.authenticate(h.keys.reader!)!;
  const q = "lbstudio";
  assert.equal((await shelf.search({ actor, q })).total, 2);
  assert.deepEqual((await shelf.search({ actor, q, savedBy: "researcher" })).hits.map(r => r.item.id), [id]);
  assert.equal((await shelf.search({ actor, q: id })).hits[0]?.item.id, id);
  assert.equal((await shelf.search({ actor, q: hidden.id })).total, 0);
  assert.equal((await shelf.search({ actor, q: "lumnebox", mode: "word" })).total, 0);
  assert.match((await shelf.search({ actor, q: "lumnebox" })).hits[0]!.snippet!, /Possible name match/);
  assert.equal((await shelf.search({ actor, q: "lumnebox" }, "context")).total, 0);
});

test("migration backfills old contributions and replaces renamed titles", t => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)");
  for (const m of MIGRATIONS.filter(m => m.version < 18)) {
    db.exec(m.sql);
    db.prepare("INSERT INTO schema_migrations VALUES (?, ?, ?)").run(m.version, m.name, "2026-12-01");
  }
  db.exec(`INSERT INTO pages(id,title,body,by,key_name,created_at)
    VALUES ('P','Lumenbox','Export','worker','worker','2026-12-01')`);
  db.prepare(`INSERT INTO article_contributions(id,source_kind,source_id,by,key_name,at,text,text_hash,work)
    VALUES ('C','page','P','worker','worker','2026-12-01','amberzip',?,'LAB-22')`).run("a".repeat(64));
  assert.ok(migrate(db).includes(18));
  assert.deepEqual(migrate(db), []);
  assert.equal(db.prepare("SELECT contribution_id FROM additions_fts WHERE additions_fts MATCH 'amberzip'").get()?.contribution_id, "C");
  const count = db.prepare("SELECT count(*) AS n FROM pages_names WHERE pages_names MATCH ?");
  assert.equal(count.get("lumenbox")?.n, 1);
  db.exec("UPDATE pages SET title='Sunrise' WHERE id='P'");
  assert.equal(count.get("lumenbox")?.n, 0);
  assert.equal(count.get("sunrise")?.n, 1);
  db.exec("DELETE FROM pages WHERE id='P'");
  assert.equal(count.get("sunrise")?.n, 0);
});

test("the library shows the matching note as text and a board filter keeps the two projects separate", async t => {
  const h = harness();
  const app = createPage({ shelf: h.shelf, timers: false, log: () => {} });
  t.after(() => { app.shutdown(); h.app.page.shutdown(); h.shelf.close(); });
  const boards = ["North project", "South project"].map(name => {
    const { id } = h.shelf.save({ actor: h.owner, text: name + " export policy" }).item!;
    addContribution(h.shelf, h.writer, id, "Try <b>amberpack</b> here.", { work: "LAB-22" });
    return { name, intention: "Export formats for " + name, itemIds: [id] };
  });
  const { proposal } = h.shelf.proposeBoardSet({ actor: h.owner, boards, note: "Split the projects." });
  h.shelf.approveProposal({ actor: h.owner, id: proposal.id });
  for (const board of boards) {
    const r = await h.shelf.search({ actor: h.reader, q: "amberpack", board: board.name });
    assert.deepEqual(r.hits.map(hit => hit.item.id), board.itemIds);
  }
  const client = pageClient(app, h.keys.owner!);
  const { cookie } = await client.session();
  const html = await (await client.req("/?view=all&q=amberpack", { cookie })).text();
  assert.ok(html.includes("&lt;b&gt;[amberpack]&lt;/b&gt;"));
});
