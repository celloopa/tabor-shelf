import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { assertResult, harness } from "./server-harness.ts";
import { studyError } from "../skills/tabor-article/scripts/check.ts";

const sample = (name: string) => JSON.parse(readFileSync(new URL("../skills/tabor-article/references/" + name + ".json", import.meta.url), "utf8"));

test("case studies and walks share offline, MCP and store evidence checks", async t => {
  const h = harness();
  t.after(() => h.shelf.close());
  for (const name of ["case-study", "walkthrough"]) {
    const doc = sample(name);
    assert.equal(studyError(doc), null);
    const p = doc.body.practice;
    const row = (p.options ?? p.steps)[0];
    for (const [key, value] of [["figure", 3], ["finding", 99]] as const) {
      const before = row[key];
      row[key] = value;
      assert.ok(studyError(doc));
      assert.ok((await h.call("researcher", "shelf_page_save", doc)).isError);
      row[key] = before;
    }
    if (p.options) {
      p.selected = "absent";
      assert.match(studyError(doc)!, /select/);
      p.selected = "static";
      p.status = "verified";
      assert.match(studyError(doc)!, /outcome/);
    } else {
      delete p.viewport;
      assert.ok(studyError(doc));
    }
  }
});

test("fresh reader verifies decision and walk, retries a correction and invalidates a stale draft", async t => {
  const h = harness({ shelf: { autoIntake: true } });
  t.after(() => h.shelf.close());
  const save = async (doc: any) => {
    const r = await h.call("researcher", "shelf_page_save", doc);
    assert.equal(r.isError, false, JSON.stringify(r.out));
    h.shelf.setPageReference({ actor: h.owner, id: r.out.id, enabled: true });
    return r.out.id;
  };
  const study = sample("case-study");
  const decisionId = await save(study);
  const walkthrough = sample("walkthrough");
  walkthrough.body.practice.decision.id = decisionId;
  const walkId = await save(walkthrough);
  const discover = await h.call("reader", "shelf_search", { q: "Rejecting the latest suggestion" });
  assert.equal(discover.out.hits[0].item.id, walkId);
  const read = async (id: string) => {
    const r = await h.call("reader", "shelf_get", { id });
    assertResult("shelf_get", r.out);
    return r.out.research;
  };
  const walk = await read(discover.out.hits[0].item.id);
  const decision = await read(walk.practice.decision.id);
  assert.equal(decision.practice.options.find((o: any) => o.id !== decision.practice.selected).id, "static");
  assert.equal(walk.practice.viewport.width, 390);
  const pin = { schemaVersion: 1, project: "sample-editor", surface: "manual", audience: "readers", decisionId,
    selected: "interactive", build: "demo-42", decisionRevision: decision.revision, walkRevision: walk.revision };
  const verify = (change = {}) => h.call("reader", "shelf_get", { id: walkId, handoff: { ...pin, ...change } });
  const r = await verify();
  assertResult("shelf_get", r.out);
  assert.deepEqual(r.out.handoff, { draftOnly: true, walkVersion: 1, decisionVersion: 1, status: "shipped", decisionFinding: 1, stepFindings: [0] });
  for (const change of [{ selected: "static" }, { surface: "workspace" }, { build: "demo-43" }, { audience: "public" }])
    assert.equal((await verify(change)).out.error.code, "conflict");
  const note = { id: walkId, work: "LAB-17", finding: 0, version: 1, text: "Reject latest leaves the earlier suggestion waiting in the sample." };
  for (const changed of [true, false]) assert.equal((await h.call("writer", "shelf_contribute", note)).out.changed, changed);
  assert.equal((await verify()).out.error.code, "conflict");
  const match = (await h.call("reader", "shelf_search", { q: "earlier suggestion waiting" })).out.hits[0];
  assert.equal(match.item.id, walkId);
  assert.match(match.snippet, /writer/);
  const refreshed = { walkRevision: (await read(walkId)).revision };
  assert.equal((await verify(refreshed)).out.additions.length, 1);
  h.shelf.setPageReference({ actor: h.owner, id: decisionId, enabled: false });
  assert.equal((await verify(refreshed)).out.error.code, "conflict");
  h.shelf.setPageReference({ actor: h.owner, id: decisionId, enabled: true });
  study.body.practice.selected = "static";
  h.shelf.saveTypedPage({ actor: h.researcher, id: decisionId, page: study });
  assert.equal((await verify({ ...refreshed, decisionRevision: (await read(decisionId)).revision })).out.error.code, "conflict");
});
