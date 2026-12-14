import assert from "node:assert/strict";
import test from "node:test";
import { focusedGroups, previewFocused } from "../src/agents/janitor/focused-wiki.ts";
import type { ShelfItem, ShelfUsesResult } from "../src/generated/types.ts";
import { THIRD_PARTY_RULE } from "../src/tools/third-party.ts";

function item(id: string, title: string, topic: "coding" | "design" = "design") {
  return { id, title, kind: "link", state: "kept", visibility: "shared",
    classifiers: { type: "article", source: "example.com", topics: [topic], why: "Example" } } satisfies Partial<ShelfItem>;
}

test("group only distinct shared references and avoid ambiguity or broad runs", () => {
  const a = item("a", "Console · Find commands");
  const b = item("b", "Console · Show shortcuts");
  const results = focusedGroups([a, b, item("c", "River · Change shortcuts"), item("d", "Console users"),
    item("e", "Book club: July"), item("f", "Book club — August"), b]);
  assert.deepEqual(results.proposals.map(p => [p.label, p.links.length]), [["Console", 2], ["shortcuts", 2], ["Book club", 2]]);
  for (const other of [
    [a], [{ ...b, visibility: "private" as const }], [{ ...b, kind: "page" as const }],
    [{ ...b, state: "tossed" as const }], [{ ...b, state: "suggested" as const }],
    [item("b", a.title)], [item("b", b.title, "coding")], [item("b", "Console\u202e · Formats")],
    Array.from({ length: 8 }, (_, i) => item(String(i), "Console · Form " + i)),
  ]) assert.deepEqual(focusedGroups([a, ...other]).proposals, []);
  const collision = focusedGroups([item("1", "Blue leaf · First"), item("2", "Blue leaf · Second"),
    item("3", "Blue leaf: Part one"), item("4", "Blue leaf: Part two")]);
  assert.equal(collision.withheld, 2);
  assert.deepEqual(collision.proposals, []);
});

test("titles cannot assign projects and removed or stale citations do not count", async () => {
  const items = [item("1", "APP-1"), item("2", "APP-2")];
  const evidence = (id: string): ShelfUsesResult => ({ id, thirdParty: { fields: ["note"], rule: THIRD_PARTY_RULE },
    uses: [{ project: "APP", work: { ticket: "APP-7" }, by: "writer", at: "2026-01-01T00:00:00Z", again: false }] });
  const second = evidence("2");
  const use = second.uses![0]!;
  for (const row of [
    { ...second, notFound: true as const }, { ...second, id: "1" },
    { ...second, uses: [{ ...use, work: { url: "https://example.com" } }] },
    { ...second, uses: [{ ...use, project: "WEB" }] },
    { ...second, uses: [{ ...use, page: { version: 1, currentVersion: 2, stale: true } }] },
  ]) assert.equal(focusedGroups(items, new Map([["1", evidence("1")], ["2", row]])).proposals.length, 0);
  const r = await previewFocused(async name => {
    assert.equal(name, "shelf_recent");
    return { items, total: 3 };
  }, 2, false);
  assert.equal(r.incomplete, true);
  assert.deepEqual(r.proposals, []);
});

test("recompute after a new save, withdrawal or loss of access without retaining an old proposal", async () => {
  const items = [item("1", "Bluejay · Channel levels")];
  const preview = () => previewFocused(async name => {
    assert.equal(name, "shelf_recent");
    return { items, total: items.length };
  }, 50, false);
  assert.deepEqual((await preview()).proposals, []);
  items.unshift(item("2", "Bluejay · Headphone output"));
  assert.equal((await preview()).proposals[0]?.links.length, 2);
  items.pop();
  const updated = await preview();
  assert.deepEqual(updated.proposals, []);
  assert.ok(!JSON.stringify(updated).includes("Bluejay"));
});
