// APP-143: an addition to a research finding follows that finding (by its claim, evidence and source) across
// republishes, through shelf_get, the article queue and the editor. Repros of the APP-137 audit's H1, H2 and M1. Synthetic only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { harness, assertResult } from "./server-harness.ts";
import { typedFixtures } from "./fixtures/typed-pages.ts";
import { edit } from "../src/agents/janitor/editor.ts";
import { toSource } from "../src/agents/janitor/editor-pass.ts";
import type { WorkerPage } from "../src/generated/types.ts";

type Research = Extract<WorkerPage, { type: "research" }>;

function setup() {
  const h = harness();
  h.keys.editor = h.shelf.mintKey({ name: "editor", handle: "editor", scopes: ["shelf:read", "shelf:curate"] });
  const v1 = structuredClone(typedFixtures.find((f) => f.type === "research")!) as Research;
  v1.body.findings = [{ claim: "C0", evidence: "E0" }, { claim: "C1", evidence: "E1" }];
  const page = h.shelf.saveTypedPage({ actor: h.researcher, page: v1 });
  const republish = (findings: Research["body"]["findings"]) => {
    const next = structuredClone(v1);
    next.body.findings = findings;
    return h.shelf.saveTypedPage({ actor: h.researcher, page: next, id: page.id });
  };
  const get = async (args: Record<string, unknown> = {}) => {
    const r = await h.call("reader", "shelf_get", { id: page.id, ...args });
    assert.equal(r.isError, false, JSON.stringify(r.out));
    assertResult("shelf_get", r.out);
    return r.out;
  };
  const queue = async () => {
    const r = await h.call("editor", "shelf_article_queue", {});
    assertResult("shelf_article_queue", r.out);
    return r.out.items.find((i: { id: string }) => i.id === page.id);
  };
  return { h, page, republish, get, queue };
}

test("H1: after a republish moves the finding, the addition follows it and never lands on the finding at its old index", async () => {
  const { h, page, republish, get, queue } = setup();
  await h.call("researcher", "shelf_contribute", { id: page.id, text: "Adds to C1", work: "APP-78", finding: 1, version: 1 });
  await h.call("writer", "shelf_contribute", { id: page.id, text: "About the whole page", work: "APP-79" });
  republish([{ claim: "NEW", evidence: "N" }, { claim: "C0", evidence: "E0" }, { claim: "C1", evidence: "E1" }]);

  const all = await get();
  const onC1 = all.additions.find((a: { text: string }) => a.text === "Adds to C1");
  assert.deepEqual([onC1.finding, onC1.version, onC1.currentIndex], [1, 1, 2], "original index and version kept; currentIndex is where C1 is now");
  assert.equal("currentIndex" in all.additions.find((a: { text: string }) => a.text === "About the whole page"), false);

  // finding 1 is now C0: only the whole-page note, never C1's addition.
  assert.deepEqual((await get({ finding: 1 })).additions.map((a: { text: string }) => a.text), ["About the whole page"]);
  assert.deepEqual((await get({ finding: 2 })).additions.map((a: { text: string }) => a.text).sort(), ["About the whole page", "Adds to C1"]);

  const q = await queue();
  assert.equal(q.additions.find((a: { text: string }) => a.text === "Adds to C1").currentIndex, 2);
});

test("a changed, removed or duplicated finding leaves its addition with currentIndex null", async () => {
  const { h, page, republish, get } = setup();
  await h.call("researcher", "shelf_contribute", { id: page.id, text: "Adds to C1", work: "APP-78", finding: 1, version: 1 });
  const at = async (finding?: number) => (await get(finding === undefined ? {} : { finding })).additions?.find((a: { text: string }) => a.text === "Adds to C1");

  republish([{ claim: "C0", evidence: "E0" }, { claim: "C1", evidence: "E1, corrected" }]);
  assert.equal((await at())!.currentIndex, null, "changed evidence");
  assert.equal(await at(1), undefined, "a changed finding's note is not shown on the finding now at that index");

  republish([{ claim: "C0", evidence: "E0" }]);
  assert.equal((await at())!.currentIndex, null, "removed");

  republish([{ claim: "C1", evidence: "E1" }, { claim: "C1", evidence: "E1" }]);
  assert.equal((await at())!.currentIndex, null, "two identical copies can't be told apart");
  assert.equal(await at(0), undefined);

  republish([{ claim: "C1", evidence: "E1" }]);
  assert.equal((await at())!.currentIndex, 0, "back to one exact copy");
});

test("H2: the same words for the same finding and work are one addition across versions and moves; a changed claim or source is new", async () => {
  const { h, page, republish } = setup();
  const add = (args: Record<string, unknown>) => h.call("writer", "shelf_contribute", { id: page.id, work: "APP-78", ...args });
  const first = (await add({ text: "Adds to C1", finding: 1, version: 1 })).out;
  assert.equal(first.changed, true);
  republish([{ claim: "NEW", evidence: "N" }, { claim: "C0", evidence: "E0" }, { claim: "C1", evidence: "E1" }]);

  // Stale input is refused, and says what to do.
  const stale = await add({ text: "Adds to C1", finding: 1, version: 1 });
  assert.equal(stale.isError, true);
  assert.match(JSON.stringify(stale.out), /version 2.*shelf_get/);

  // Same evidence at its new index and version, other spacing, another key: the first addition.
  assert.deepEqual((await h.call("researcher", "shelf_contribute", { id: page.id, work: "APP-78", text: "Adds  to C1 ", finding: 2, version: 2 })).out, { id: first.id, changed: false });
  // Another work, or the same words on the whole page or another finding: new.
  assert.equal((await add({ text: "Adds to C1", work: "APP-80", finding: 2, version: 2 })).out.changed, true);
  assert.equal((await add({ text: "Adds to C1" })).out.changed, true);
  assert.equal((await add({ text: "Adds to C1", finding: 1, version: 2 })).out.changed, true);

  // A changed claim, and a changed source, are different findings.
  republish([{ claim: "C1 restated", evidence: "E1" }, { claim: "C1", evidence: "E1", source: 0 }]);
  assert.equal((await add({ text: "Adds to C1", finding: 0, version: 3 })).out.changed, true);
  assert.equal((await add({ text: "Adds to C1", finding: 1, version: 3 })).out.changed, true);
  const rows = h.shelf.db.prepare("SELECT count(*) AS n FROM article_contributions WHERE source_id = ?").get(page.id) as { n: number };
  assert.equal(rows.n, 6);
});

test("M1: a writer's own suggestion says it waits for review; another key's suggestion stays not-found", async () => {
  const { h } = setup();
  const own = (await h.call("researcher", "shelf_save", { text: "A synthetic suggested idea." })).out.item;
  assert.equal(own.state, "suggested");
  const mine = await h.call("researcher", "shelf_contribute", { id: own.id, text: "x", work: "APP-1" });
  assert.equal(mine.isError, true);
  assert.match(JSON.stringify(mine.out), /not kept yet.*owner's review/);
  const theirs = await h.call("writer", "shelf_contribute", { id: own.id, text: "x", work: "APP-1" });
  assert.equal(theirs.isError, true);
  assert.doesNotMatch(JSON.stringify(theirs.out), /not kept|suggest|review/);
  assert.match(JSON.stringify(theirs.out), /no such shared reference or study/);
});

test("the editor shows an addition against the finding as it reads now, and an obsolete one as an earlier version's", async () => {
  const { h, page, republish, queue } = setup();
  await h.call("researcher", "shelf_contribute", { id: page.id, text: "Moved note", work: "APP-78", finding: 1, version: 1 });
  await h.call("researcher", "shelf_contribute", { id: page.id, text: "Obsolete note", work: "APP-78", finding: 0, version: 1 });
  republish([{ claim: "NEW", evidence: "N" }, { claim: "C1", evidence: "E1" }, { claim: "C0", evidence: "E0, corrected" }]);
  const src = toSource(await queue())!;
  assert.ok(src);
  let prompt = "";
  await edit(src, async (a) => { prompt = a.prompt; return { research: false, title: "", summary: "", changes: "", sections: [] }; });
  const input = JSON.parse(prompt.split("\n").at(-1)!);
  const by = (t: string) => input.additions.find((a: { text: string }) => a.text === t);
  assert.deepEqual(by("Moved note"), { by: "researcher", at: by("Moved note").at, text: "Moved note", work: "APP-78", findingNumber: 2 });
  assert.deepEqual(by("Obsolete note"), { by: "researcher", at: by("Obsolete note").at, text: "Obsolete note", work: "APP-78", earlierVersion: 1 });
  assert.doesNotMatch(prompt, /"finding":/);
  // A malformed queue entry is refused.
  assert.equal(toSource({ ...src, additions: [{ by: "a", at: "t", text: "x", work: "APP-1", currentIndex: 0 }] }), null);
  assert.equal(toSource({ ...src, additions: [{ by: "a", at: "t", text: "x", work: "APP-1", finding: 0, version: 1, currentIndex: -1 }] }), null);
});
