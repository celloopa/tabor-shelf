import assert from "node:assert/strict";
import test from "node:test";
import { assertResult, harness } from "./server-harness.ts";
import { png } from "./fixtures/images.ts";
import { typedFixtures } from "./fixtures/typed-pages.ts";
import { studyError } from "../skills/tabor-article/scripts/check.ts";

function setup(t: test.TestContext) {
  const h = harness({ shelf: { autoIntake: true }, deps: { ratePerMinute: 1000, publicUrl: "https://example.com/shelf", basePath: "/shelf" } });
  t.after(() => { h.app.page.shutdown(); h.shelf.close(); });
  h.keys.other = h.shelf.mintKey({ name: "alternate", handle: "researcher", scopes: ["shelf:page"] });
  return h;
}
const base64 = png().toString("base64");
const page = { ...typedFixtures[0]!, title: "UI patterns for reading", provider: "other" };

test("Original connector repairs a withheld study, preserving citation history and Undo", async t => {
  const h = setup(t);
  const call = (name: string, args: Record<string, unknown>) => h.call("researcher", name, args);
  const first = (await call("shelf_page_save", page)).out;
  assert.equal(first.version, 1);
  const id = first.id;
  const selected = () => h.shelf.isPageReference({ actor: h.reader, id });
  assert.equal(selected(), false);
  const read = async () => (await call("shelf_get", { id, edit: true })).out;
  const original = await read();
  assertResult("shelf_get", original);
  assert.deepEqual(original.draft, page);
  assert.ok(original.thirdParty.fields.includes("draft"));
  const cited = await h.call("writer", "shelf_cite", { itemIds: [id], work: { ticket: "WEB-21" }, pages: [{ id, version: 1, findings: [0,1] }] });
  assert.equal(cited.isError, false);
  const media = (await call("shelf_media_upload", { base64 })).out;
  assertResult("shelf_media_upload", media);
  const draft = original.draft;
  draft.body.findings.reverse();
  draft.body.findings[0].evidence = "Figure 1 shows the answer above the sources on a phone.";
  draft.body.figures = [{ image: media.url, caption: "Figure 1. The answer appears first on the phone." }];
  const check = await call("shelf_study_check", { page: draft });
  assert.deepEqual(check.out, { valid: true });
  assertResult("shelf_study_check", check.out);
  const update = { ...draft, id, expectedVersion: 1 };
  for (const who of ["owner", "other", "writer"]) {
    assert.equal((await h.call(who, "shelf_study_check", { page: draft })).isError, true);
    assert.equal((await h.call(who, "shelf_page_save", { ...page, title: "Revised reading path", id, expectedVersion: 1 })).out.error.code, "forbidden");
    assert.equal((await h.call(who, "shelf_get", { id, edit: true })).out?.draft, undefined);
  }
  assert.equal((await read()).research.version, 1);
  const saved = (await call("shelf_page_save", update)).out;
  assertResult("shelf_page_save", saved);
  assert.deepEqual([saved.id, saved.url, saved.version], [id, first.url, 2]);
  assert.equal(selected(), true);
  assert.equal((await call("shelf_page_save", update)).out.error.code, "conflict");
  assert.equal((await call("shelf_page_save", { ...draft, id })).isError, true);
  assert.equal((await call("shelf_page_save", { ...draft, expectedVersion: 2 })).isError, true);
  assert.equal((await read()).research.version, 2);
  const uses = async () => (await h.call("reader", "shelf_uses", { id })).out.uses[0].page;
  const citation = await uses();
  assert.equal(citation.version, 1);
  assert.equal(citation.findings[0].currentIndex, 1);
  assert.equal(citation.findings[1].currentIndex, undefined);
  assert.ok(h.shelf.undoIntake(h.owner, h.shelf.intakeChanges(h.owner)[0]!.id).changed);
  draft.body.findings.pop();
  assert.equal((await call("shelf_page_save", { ...draft, id, expectedVersion: 2 })).out.version, 3);
  assert.equal((await uses()).findings[0].currentIndex, undefined);
  assert.equal(selected(), false);
  assert.equal(h.shelf.db.prepare("SELECT count(*) AS n FROM pages").get()!.n, 1);
});

test("Connector checks use the offline rules and never persist input or echo unknown fields", async t => {
  const h = setup(t);
  const sample = typedFixtures[0]!;
  for (const change of [{ title: "x".repeat(120) }, { title: "x".repeat(121) }, { answer: "x".repeat(400) },
    { answer: "x".repeat(401) }, { answer: "One. Two. Three." }, { answer: "One. Two. Three. Four." },
    { title: page.title }, { PRIVATE_MARKER: "PRIVATE_MARKER" }]) {
    const doc = { ...sample, ...change };
    const result = await h.call("researcher", "shelf_study_check", { page: doc });
    assert.equal(result.isError, Boolean(studyError(doc)));
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_MARKER/);
  }
  assert.equal(h.shelf.db.prepare("SELECT count(*) AS n FROM pages").get()!.n, 0);
});

test("Figure uploads reject invalid bytes, honor MCP size and share the store rate limit", async t => {
  const h = setup(t);
  const upload = (data: string) => h.call("researcher", "shelf_media_upload", { base64: data });
  for (const bad of ["!!!!", "YWJj", base64 + " ", "A".repeat(512004), "A".repeat(530000)])
    assert.equal((await upload(bad)).isError, true);
  assert.ok((await h.call("reader", "shelf_media_upload", { base64 })).isError);
  assert.equal(h.shelf.db.prepare("SELECT count(*) AS n FROM page_media").get()!.n, 0);
  for (let i = 0; i < 30; i++) assert.equal((await upload(base64)).isError, false);
  assert.equal((await upload(base64)).out.error.code, "rate-limited");
  assert.equal(h.shelf.db.prepare("SELECT count(*) AS n FROM page_media").get()!.n, 1);
});
