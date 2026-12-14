import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { harness, assertResult } from "./server-harness.ts";
import { Shelf } from "../src/store/index.ts";
import { readWiki } from "../src/server/wiki.ts";
import { createPage, COOKIE } from "../src/server/page/index.ts";
import { migrateCitations } from "../src/server/citations.ts";

test("reviewed links survive restart, intersect scoped discovery and disappear after withdrawal", async t => {
  const dir = mkdtempSync(join(tmpdir(), "subjects-"));
  const path = join(dir, "test.db");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const h = harness({ shelf: { path, workerRoles: '{"indexer":"wikiIndexer"}' } });
  h.keys.indexer = h.shelf.mintKey({ name: "indexer", handle: "indexer", scopes: ["shelf:curate", "shelf:read"] });
  const ids = ["small", "large", "outside"].map(size => h.shelf.save({ actor: h.owner, text: "orchid " + size }).item!.id);
  const links = ids.slice(0,2).map(source => ({ source, reason: "Compare <script> sizes" }));
  const manage = async (args: Record<string, unknown>) => {
    const r = await h.call("owner", "shelf_wiki_manage", args);
    assertResult("shelf_wiki_manage", r.out);
    return r.out;
  };
  const proposal = await h.call("indexer", "shelf_wiki_suggest", { kind: "concept", label: "Sizing", links });
  assertResult("shelf_wiki_suggest", proposal.out);
  assert.equal(proposal.out.submitted, true);
  assert.deepEqual((await h.call("reader", "shelf_wiki")).out.pages, []);
  const id = (await manage({ action: "review" })).drafts[0].subject.id;
  assert.ok((await h.call("indexer", "shelf_wiki_manage", { action: "accept", id })).isError);
  await manage({ action: "accept", id });
  const read = await h.call("reader", "shelf_wiki", { subject: "Sizing" });
  assertResult("shelf_wiki", read.out);
  assert.equal(read.out.sources.length, 2);
  const search = await h.call("reader", "shelf_search", { q: "orchid", subjectKind: "concept", limit: 1 });
  assert.equal(search.out.total, 2);
  assert.notEqual(search.out.hits[0].item.id, ids[2]);
  await manage({ action: "define", kind: "project", id: "secret", readers: ["writer"], name: "Restricted" });
  await manage({ action: "pin", id: "secret", ...links[0] });
  assert.equal(JSON.stringify((await h.call("reader", "shelf_wiki")).out).includes("Restricted"), false);
  assert.equal((await h.call("writer", "shelf_context", { subject: "secret" })).out.items.length, 1);
  await manage({ action: "archive", id: "secret" });
  assert.equal((await h.call("writer", "shelf_context", { subject: "secret" })).out.items.length, 0);
  const ui = createPage({ shelf: h.shelf, timers: false });
  assert.equal((await ui.request("/wiki")).status, 303);
  const cookie = COOKIE + "=" + ui.sessions.open(h.owner).id;
  const html = await (await ui.request("/wiki", { headers: { cookie } })).text();
  assert.match(html, /Compare &lt;script&gt;/);
  h.shelf.close();
  const shelf = new Shelf({ path });
  t.after(() => shelf.close());
  migrateCitations(shelf.db);
  const actor = shelf.authenticate(h.keys.reader!)!;
  assert.equal(readWiki(shelf, actor, {}).sources.length, 2);
  shelf.setVisibility({ actor: shelf.authenticate(h.keys.owner!)!, id: ids[0]!, visibility: "private" });
  assert.equal(readWiki(shelf, actor, {}).sources.length, 1);
});

test("operator role ceilings narrow both discovery and dispatch without granting missing scopes", async t => {
  const expected = {
    reviewer: [], reader: [], conventionChecker: [], calibrator: [], enrichment: [], digest: [],
    boardPlanner: ["shelf_board_propose"], janitor: ["shelf_board_file"], editor: ["shelf_article_save"],
    wikiIndexer: ["shelf_wiki_suggest"], coordinator: ["shelf_contribute"],
  };
  const workerRoles = JSON.stringify(Object.fromEntries(Object.keys(expected).map(r => ["role-" + r.toLowerCase(), r])));
  const h = harness({ shelf: { workerRoles } });
  t.after(() => h.shelf.close());
  for (const [role, allowed] of Object.entries(expected)) {
    const name = "role-" + role.toLowerCase();
    h.keys[name] = h.shelf.mintKey({ name, handle: "worker", scopes: ["shelf:read","shelf:write","shelf:curate"] });
    const listed = (await h.list(name)).map(tool => tool.name);
    const writes = listed.filter(tool => !["shelf_context","shelf_get","shelf_get_many","shelf_search","shelf_wiki","shelf_article_queue",
      "shelf_recent","shelf_boards","shelf_board_items","shelf_proposals","shelf_vocabulary"].includes(tool));
    assert.deepEqual(writes, allowed, name);
    assert.ok((await h.call(name, "shelf_save", { text: "Refuse this" })).rpcError);
    assert.equal((await h.post("/v1/save", h.keys[name]!, { text: "Refuse this" })).status, 403);
  }
});

test("a focused read reports its actual byte limit and never returns a partial record", async t => {
  const h = harness();
  t.after(() => h.shelf.close());
  h.shelf.save({ actor: h.owner, text: "orchid " + "a".repeat(1900) });
  const r = await h.call("reader", "shelf_context", { profile: "ui-walk", q: "orchid" });
  assertResult("shelf_context", r.out);
  assert.deepEqual(r.out.items, []);
  assert.equal(r.out.calibration.limited, true);
  assert.equal(r.out.calibration.bytes, 2);
});
