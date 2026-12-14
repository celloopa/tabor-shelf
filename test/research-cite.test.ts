// APP-118: a fresh agent reads a research page's findings with their evidence, cites one exactly, and after the page
// changes sees which version it used. Synthetic pages only.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { harness, assertResult } from "./server-harness.ts";
import { migrateCitations } from "../src/server/citations.ts";
import { typedFixtures } from "./fixtures/typed-pages.ts";
import type { WorkerPage } from "../src/generated/types.ts";

type Research = Extract<WorkerPage, { type: "research" }>;
const A = { claim: "Readers find the decision first.", evidence: "Six of six synthetic readers found it before any source.", source: 0 };
const B = { claim: "The phone keeps the same order.", evidence: "One reading path on the narrow screen.", source: 1 };
const C = { claim: "Captions help skimming.", evidence: "A synthetic pass read captions before body text." };

function page(findings: Research["body"]["findings"]): Research {
  const base = structuredClone(typedFixtures.find((f) => f.type === "research")!) as Research;
  base.body.findings = findings;
  base.body.sources = [{ title: "Synthetic notes", url: "https://example.com/notes" }, { title: "Synthetic phone pass", url: "https://example.com/phone" }];
  base.body.figures = [{ image: "https://images.example.com/synthetic-figure.png", caption: "Synthetic figure caption." }];
  return base;
}

function setup() {
  const h = harness();
  const saved = h.shelf.saveTypedPage({ actor: h.researcher, page: page([A, B]) });
  const republish = (findings: Research["body"]["findings"]) => h.shelf.saveTypedPage({ actor: h.researcher, page: page(findings), id: saved.id });
  const link = async () => (await h.call("researcher", "shelf_save", { url: "https://example.com/research/link" })).out.item.id as string;
  return { h, id: saved.id, republish, link, close: () => { h.app.page.shutdown(); h.shelf.close(); } };
}

test("all captions stay on a study while shelf previews include distinct, compatible HTTPS URLs", async () => {
  const { h, id, close } = setup();
  try {
    const doc = page([A]);
    const image = "https://example.com/preview.png";
    doc.title = "Desktop\ncontrols";
    doc.body.figures = [
      { image: "bucket://sample/phone", caption: "Small viewport" },
      { image, caption: "Button below the title" },
      { image, caption: "Focus ring around the button" },
    ];
    h.shelf.saveTypedPage({ actor: h.researcher, id, page: doc });
    h.shelf.setPageReference({ actor: h.researcher, id, enabled: true });
    const { out } = await h.call("reader", "shelf_get", { id });
    assertResult("shelf_get", out);
    assert.deepEqual(out.item.images, [image]);
    assert.deepEqual(out.research.figures, doc.body.figures);
    assert.equal(out.item.title, "Desktop controls");
    assertResult("shelf_recent", (await h.call("reader", "shelf_recent")).out);
    assertResult("shelf_search", (await h.call("reader", "shelf_search", { q: "controls" })).out);
  } finally { close(); }
});

test("shelf_get: a research page answers its findings, evidence, sources, unknowns, figures and version; body as before", async () => {
  const { h, id, link, close } = setup();
  try {
    const r = await h.call("reader", "shelf_get", { id });
    assert.equal(r.isError, false);
    assertResult("shelf_get", r.out);
    assert.equal(r.out.item.body, page([A, B]).answer, "item.body is still the answer");
    assert.equal(r.out.research.version, 1);
    const batch = await h.call("reader", "shelf_get_many", { ids: [id] });
    assertResult("shelf_get_many", batch.out);
    assert.deepEqual(batch.out.results, [r.out]);
    assert.ok(batch.out.thirdParty.fields.includes("research.findings.claim"));
    assert.equal(r.out.research.findingCount, 2);
    assert.deepEqual(r.out.research.findings[0], { index: 0, ...A });
    assert.deepEqual(r.out.research.sources.map((s: any) => s.index), [0, 1]);
    assert.equal(r.out.research.figures[0].caption, "Synthetic figure caption.");
    for (const f of ["body", "research.findings.claim", "research.findings.evidence", "research.unknowns", "research.sources.title", "research.figures.caption"]) {
      assert.ok(r.out.thirdParty.fields.includes(f), f);
    }
    // One finding and only the source it names.
    const one = await h.call("reader", "shelf_get", { id, finding: 1 });
    assertResult("shelf_get", one.out);
    assert.deepEqual(one.out.research.findings, [{ index: 1, ...B }]);
    assert.deepEqual(one.out.research.sources, [{ index: 1, title: "Synthetic phone pass", url: "https://example.com/phone" }]);
    assert.equal(one.out.research.findingCount, 2);
    const past = await h.call("reader", "shelf_get", { id, finding: 2 });
    assert.equal(past.isError, true);
    assert.equal(past.out.error.code, "invalid");
    const onLink = await h.call("reader", "shelf_get", { id: await link(), finding: 0 });
    assert.equal(onLink.out.error.code, "invalid");
    // A plain link and a report carry no research block.
    const plain = await h.call("reader", "shelf_get", { id: await link() });
    assert.equal(plain.out.research, undefined);
    const report = h.shelf.savePage({ actor: h.researcher, title: "A report", body: "Report words." });
    assert.equal((await h.call("reader", "shelf_get", { id: report.id })).out.research, undefined);
  } finally { close(); }
});

test("shelf_get research: the page guard holds (own-key, summary-only, revoked) and a prototype's bundle never shows", async () => {
  const { h, id, close } = setup();
  try {
    h.keys.pageOnly = h.shelf.mintKey({ name: "page-only", handle: "pager", scopes: ["shelf:page"] });
    h.keys.hive = h.shelf.mintKey({ name: "hive", handle: "hive", scopes: ["shelf:pages:read"] });
    const notMine = await h.call("pageOnly", "shelf_get", { id });
    assert.deepEqual(notMine.out, { id, notFound: true, thirdParty: notMine.out.thirdParty });
    const own = h.shelf.saveTypedPage({ actor: h.shelf.authenticate(h.keys.pageOnly)!, page: page([C]) });
    assert.equal((await h.call("pageOnly", "shelf_get", { id: own.id })).out.research.findings[0].claim, C.claim);
    const hive = await h.call("hive", "shelf_get", { id });
    assert.equal(hive.isError, true);
    assert.equal(hive.out?.research, undefined);
    const proto = h.shelf.saveTypedPage({ actor: h.researcher, page: typedFixtures.find((f) => f.type === "prototype")! });
    const p = await h.call("reader", "shelf_get", { id: proto.id });
    assert.equal(p.out.research, undefined);
    assert.doesNotMatch(JSON.stringify(p.out), /<button|<!doctype/i);
    h.shelf.revokeKey("reader");
    const revoked = await h.post("/mcp", h.keys.reader!, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "shelf_get", arguments: { id } } });
    assert.equal(revoked.status, 401);
    assert.equal((await revoked.text()).includes(A.evidence), false);
  } finally { close(); }
});

test("shelf_cite pages: one use for two findings, idempotent, note and again kept; a later finding joins the same use", async () => {
  const { h, id, link, close } = setup();
  try {
    const other = await link();
    const r = await h.call("writer", "shelf_cite", { work: { ticket: "WEB-30" }, itemIds: [id, other], note: "Used the first two findings.", again: true, pages: [{ id, version: 1, findings: [1, 0] }] });
    assertResult("shelf_cite", r.out);
    assert.deepEqual(r.out, { recorded: 2, skipped: [] });
    const again = await h.call("writer", "shelf_cite", { work: { ticket: "WEB-30" }, itemIds: [id], pages: [{ id, version: 1, findings: [0, 1] }] });
    assert.deepEqual(again.out.skipped, [{ id, reason: "already-cited" }]);
    const u = await h.call("reader", "shelf_uses", { id });
    assertResult("shelf_uses", u.out);
    assert.equal(u.out.total, 1);
    assert.equal(u.out.uses[0].note, "Used the first two findings.");
    assert.equal(u.out.uses[0].again, true);
    assert.deepEqual(u.out.uses[0].page, { version: 1, currentVersion: 1, stale: false, findings: [{ index: 0, currentIndex: 0 }, { index: 1, currentIndex: 1 }] });
    // A citation of the link carries no page; nor does a plain citation of the page (nothing is auto-cited).
    assert.equal((await h.call("reader", "shelf_uses", { id: other })).out.uses[0].page, undefined);
    await h.call("researcher", "shelf_cite", { work: { ticket: "WEB-31" }, itemIds: [id] });
    await h.call("researcher", "shelf_cite", { work: { ticket: "WEB-31" }, itemIds: [id], pages: [{ id, version: 1, findings: [0] }] });
    await h.call("researcher", "shelf_cite", { work: { ticket: "WEB-31" }, itemIds: [id], pages: [{ id, version: 1, findings: [1] }] });
    const researcher = (await h.call("reader", "shelf_uses", { id })).out.uses.find((x: any) => x.by === "researcher");
    assert.deepEqual(researcher.page.findings.map((f: any) => f.index), [0, 1]);
    await h.call("researcher", "shelf_cite", { work: { ticket: "WEB-32" }, itemIds: [id], pages: [{ id, version: 1 }] });
    const whole = (await h.call("reader", "shelf_uses", { id })).out.uses.find((x: any) => x.work.ticket === "WEB-32");
    assert.deepEqual(whole.page, { version: 1, currentVersion: 1, stale: false });
  } finally { close(); }
});

test("shelf_cite pages: a stale version, a missing finding, a page not in itemIds or not research refuses the whole call", async () => {
  const { h, id, republish, link, close } = setup();
  try {
    const other = await link();
    const refused = async (args: Record<string, unknown>, code: string) => {
      const r = await h.call("writer", "shelf_cite", { work: { ticket: "WEB-40" }, ...args });
      assert.equal(r.isError, true, JSON.stringify(args));
      assert.equal(r.out?.error?.code ?? "contract", code, JSON.stringify(r.out ?? r.rpcError));
    };
    await refused({ itemIds: [id, other], pages: [{ id, version: 1, findings: [2] }] }, "invalid");
    await refused({ itemIds: [other], pages: [{ id, version: 1 }] }, "invalid");
    await refused({ itemIds: [other], pages: [{ id: other, version: 1 }] }, "invalid");
    await refused({ itemIds: [id, other], pages: [{ id, version: 2, findings: [0] }] }, "conflict");
    republish([B, A]);
    await refused({ itemIds: [id, other], pages: [{ id, version: 1, findings: [0] }] }, "conflict");
    // Contract checks: a version below 1 or a negative index never reaches the store.
    for (const bad of [{ id, version: 0 }, { id, version: 1, findings: [-1] }]) {
      const r = await h.call("writer", "shelf_cite", { work: { ticket: "WEB-40" }, itemIds: [id], pages: [bad] });
      assert.equal(r.isError, true);
    }
    assert.equal((await h.call("reader", "shelf_uses", { id })).out.total, 0, "nothing recorded for the page");
    assert.equal((await h.call("reader", "shelf_uses", { id: other })).out.total, 0, "nor for the other item in the call");
    const pageOnly = h.shelf.mintKey({ name: "page-only", handle: "pager", scopes: ["shelf:page"] });
    h.keys.pageOnly = pageOnly;
    assert.equal((await h.call("pageOnly", "shelf_cite", { work: { ticket: "WEB-40" }, itemIds: [id], pages: [{ id, version: 2 }] })).isError, true);
  } finally { close(); }
});

test("after a republish: the use keeps its version, says stale, follows only unchanged findings, and can move to the new version", async () => {
  const { h, id, republish, close } = setup();
  try {
    await h.call("writer", "shelf_cite", { work: { ticket: "WEB-50" }, itemIds: [id], pages: [{ id, version: 1, findings: [0, 1] }] });
    // v2: B moves to the front, a new finding sits between, A's evidence changed.
    republish([B, C, { ...A, evidence: "A different synthetic measure." }]);
    const u = (await h.call("reader", "shelf_uses", { id })).out;
    assertResult("shelf_uses", u);
    assert.deepEqual(u.uses[0].page, { version: 1, currentVersion: 2, stale: true, findings: [{ index: 0 }, { index: 1, currentIndex: 0 }] });
    assert.equal(JSON.stringify(u).includes("A different synthetic measure."), false, "no evidence in uses");
    assert.equal(JSON.stringify(u).includes(A.evidence), false, "no old evidence either");
    const now = (await h.call("reader", "shelf_get", { id, finding: 0 })).out.research;
    assert.equal(now.version, 2);
    assert.equal(now.findings[0].claim, B.claim);
    await h.call("writer", "shelf_cite", { work: { ticket: "WEB-50" }, itemIds: [id], pages: [{ id, version: 2, findings: [0] }] });
    const moved = (await h.call("reader", "shelf_uses", { id })).out;
    assert.equal(moved.total, 1);
    assert.deepEqual(moved.uses[0].page, { version: 2, currentVersion: 2, stale: false, findings: [{ index: 0, currentIndex: 0 }] });
    // Changed away from research: the use stays, stale, with no finding to follow.
    h.shelf.saveTypedPage({ actor: h.researcher, page: typedFixtures.find((f) => f.type === "concept")!, id });
    assert.deepEqual((await h.call("reader", "shelf_uses", { id })).out.uses[0].page, { version: 2, currentVersion: 3, stale: true, findings: [{ index: 0 }] });
  } finally { close(); }
});

test("a large study supports the last finding and a work can cite more findings in another call", async () => {
  const { h, id, republish, close } = setup();
  try {
    republish([A, ...Array.from({ length: 1000 }, (_, n) => ({ ...C, claim: `Finding ${n + 1}` }))]);
    const read = await h.call("reader", "shelf_get", { id, finding: 1000 });
    assertResult("shelf_get", read.out);
    assert.equal(read.out.research.findings[0].claim, "Finding 1000");
    assert.deepEqual(read.out.research.sources, []);
    for (const findings of [Array.from({ length: 50 }, (_, i) => i), [1000]]) {
      const cited = await h.call("writer", "shelf_cite", { work: { ticket: "WEB-51" }, itemIds: [id], pages: [{ id, version: 2, findings }] });
      assertResult("shelf_cite", cited.out);
    }
    const uses = (await h.call("reader", "shelf_uses", { id })).out;
    assertResult("shelf_uses", uses);
    assert.equal(uses.total, 1);
    assert.equal(uses.uses[0].page.findings.length, 51);
    assert.equal(uses.uses[0].page.findings.at(-1).index, 1000);
  } finally { close(); }
});

test("a revised page with two matching findings never guesses which one was cited", async () => {
  const { h, id, republish, close } = setup();
  try {
    const work = { ticket: "WEB-52" };
    await h.call("writer", "shelf_cite", { work, itemIds: [id], pages: [{ id, version: 1, findings: [1] }] });
    republish([B, A, B]);
    const uses = (await h.call("reader", "shelf_uses", { id })).out;
    assert.deepEqual(uses.uses[0].page.findings, [{ index: 1 }]);
  } finally { close(); }
});

test("migrateCitations adds page_version and findings to a table with rows; earlier rows read no page", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE citations (id TEXT PRIMARY KEY, item_id TEXT NOT NULL, work_ticket TEXT, work_url TEXT, work_key TEXT NOT NULL,
    note TEXT, by TEXT NOT NULL, key_name TEXT NOT NULL, at TEXT NOT NULL, again INTEGER NOT NULL DEFAULT 0, UNIQUE (item_id, work_key, key_name))`);
  db.prepare("INSERT INTO citations (id, item_id, work_key, by, key_name, at) VALUES ('c1', 'i1', 'APP-1|', 'writer', 'writer', '2026-12-01T00:00:00Z')").run();
  migrateCitations(db);
  migrateCitations(db);
  const row = db.prepare("SELECT page_version, findings FROM citations WHERE id = 'c1'").get() as Record<string, unknown>;
  assert.deepEqual({ ...row }, { page_version: null, findings: null });
  db.close();
});
