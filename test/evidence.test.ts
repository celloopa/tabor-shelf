// APP-141: the conservative evidence check for agent research, and the note shelf_page_save adds. Fixtures are synthetic.
import assert from "node:assert/strict";
import test from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { evidenceNote, needsVisual } from "../src/store/evidence.ts";
import { assertResult, harness } from "./server-harness.ts";

type Page = { type?: string; title: string; answer?: string; provider?: string; ticket?: string; body: any };

const FIGURE = { image: "bucket://sample/figure.png", caption: "Synthetic sample: the two navigation bars side by side." };

function research(title: string, answer: string, findings: Array<{ claim: string; evidence: string }>, figures?: unknown[]): Page {
  return {
    type: "research", provider: "codex", ticket: "APP-291", title, answer,
    body: { findings, unknowns: "Synthetic sample; nothing here was measured.", ...(figures ? { figures } : {}) },
  };
}

const VISUAL = research(
  "UI patterns for a sample settings screen",
  "Most sample apps group settings into short titled sections.",
  [{ claim: "Sections are short.", evidence: "Each sample section holds three to five rows." }],
);
const SCREENSHOT_CLAIM = research(
  "How sample apps confirm a deletion",
  "Most sample apps ask once and offer an undo.",
  [{ claim: "Undo comes after the delete.", evidence: "The screenshot of the sample inbox shows an undo bar after deleting." }],
);
const TEXT_ONLY = research(
  "Which sample queue library retries safely",
  "The sample library retries with backoff and keeps order.",
  [{ claim: "Retries keep order.", evidence: "The sample changelog says ordered retries arrived in version 2." }],
);

test("needsVisual: clearly visual research without a captioned figure needs one", () => {
  assert.equal(needsVisual(VISUAL), true);
  assert.equal(needsVisual(SCREENSHOT_CLAIM), true);
  for (const title of [
    "Design inspiration for a sample landing page",
    "A mood board for a sample brand",
    "Screen layouts in sample banking apps",
    "A visual comparison of two sample dashboards",
    "Onboarding patterns in sample apps",
    "The look and feel of sample note apps",
  ]) assert.equal(needsVisual({ ...TEXT_ONLY, title }), true, title);
  // The subject can be stated in the answer instead of the title.
  assert.equal(needsVisual({ ...TEXT_ONLY, answer: "The sample app's page layout puts filters on the left." }), true);
});

test("needsVisual: a captioned figure satisfies it, and text-only work never needs one", () => {
  assert.equal(needsVisual({ ...VISUAL, body: { ...VISUAL.body, figures: [FIGURE] } }), false);
  assert.equal(needsVisual({ ...SCREENSHOT_CLAIM, body: { ...SCREENSHOT_CLAIM.body, figures: [FIGURE] } }), false);
  assert.equal(needsVisual(TEXT_ONLY), false);
  // A blank caption or image is not a captioned figure (the store refuses those anyway).
  assert.equal(needsVisual({ ...VISUAL, body: { ...VISUAL.body, figures: [{ image: FIGURE.image, caption: "   " }] } }), true);
  assert.equal(needsVisual({ ...VISUAL, body: { ...VISUAL.body, figures: [{ image: "", caption: "A caption." }] } }), true);
});

test("needsVisual: conservative about passing words and saying there was no screenshot", () => {
  // "layout" or "design" in a finding's evidence of a text study does not make it visual research.
  const passing = research("Which sample database fits the queue", "The sample database keeps up.", [
    { claim: "Writes stay fast.", evidence: "The on-disk layout keeps sample writes sequential; the design favors appends." },
  ]);
  assert.equal(needsVisual(passing), false);
  for (const evidence of ["No screenshot was taken; the sample log shows it.", "Checked without screenshots, from the sample docs.", "I didn't take a screenshot of the sample run."]) {
    assert.equal(needsVisual(research("How the sample CLI reports errors", "It prints one line.", [{ claim: "One line.", evidence }])), false, evidence);
  }
  // Unknowns naming a screenshot do not count: they say what is missing, not what was seen.
  assert.equal(needsVisual({ ...TEXT_ONLY, body: { ...TEXT_ONLY.body, unknowns: "A screenshot would confirm the sample banner." } }), false);
});

test("needsVisual: anything but a typed research envelope answers false", () => {
  for (const v of [undefined, null, "UI patterns", 3, [], {}, { title: "UI patterns", body: "# UI patterns\n\nA Markdown report." },
    { ...VISUAL, type: "concept" }, { ...VISUAL, body: "UI patterns" }, { ...VISUAL, body: { findings: "nope" } }]) {
    assert.equal(needsVisual(v), false, JSON.stringify(v));
  }
  assert.equal(needsVisual({ type: "research", title: "UI patterns", body: {} }), false);
  assert.equal(needsVisual({ type: "research", title: "UI patterns", body: { findings: [] } }), true);
});

test("needsVisual: no existing good research fixture is flagged", () => {
  const dir = new URL("../contracts/shelf/fixtures/good/", import.meta.url);
  const pages = readdirSync(dir).filter((f) => /^(page|shelf_page_save\.input)__/.test(f)).map((f) => JSON.parse(readFileSync(new URL(f, dir), "utf8")));
  assert.ok(pages.some((p) => p.type === "research"));
  for (const p of pages) assert.equal(needsVisual(p), false, p.title);
});

test("evidenceNote: the REST address beside the page link, only when the link has the expected shape", () => {
  const id = "01JZ0000000000000000000007";
  const n = evidenceNote(id, `https://shelf.example.com/shelf/p/${id}`);
  assert.deepEqual(n.republish, { method: "PUT", path: `/v1/pages/${id}`, url: `https://shelf.example.com/shelf/v1/pages/${id}` });
  assert.equal(evidenceNote(id, "https://shelf.example.com/elsewhere").republish.url, undefined);
  assert.equal(evidenceNote(id).republish.url, undefined);
  assertResult("shelf_page_save", { id, url: `https://shelf.example.com/shelf/p/${id}`, evidence: n });
});

function setup() {
  const h = harness({ deps: { ratePerMinute: 1000, basePath: "/shelf", publicUrl: "https://shelf.example.com/shelf" } });
  h.keys.worker = h.shelf.mintKey({ name: "evidence-builder", handle: "builder", scopes: ["shelf:page"] });
  const put = (id: string, page: unknown) => h.app.request(`/shelf/v1/pages/${id}`, {
    method: "PUT", headers: { authorization: `Bearer ${h.keys.worker}`, "content-type": "application/json" }, body: JSON.stringify(page),
  });
  return { ...h, put };
}

test("shelf_page_save: visual research without a figure is saved as sent and answers an evidence note", async () => {
  const h = setup();
  const r = await h.call("worker", "shelf_page_save", VISUAL);
  assert.equal(r.isError, false, JSON.stringify(r.out));
  assertResult("shelf_page_save", r.out);
  assert.equal(r.out.evidence.needsVisual, true);
  assert.equal(r.out.evidence.saved, true);
  assert.match(r.out.evidence.message, /Saved as sent/);
  assert.deepEqual(r.out.evidence.republish, { method: "PUT", path: `/v1/pages/${r.out.id}`, url: `https://shelf.example.com/shelf/v1/pages/${r.out.id}` });
  // The page is stored exactly as sent: the check never edits or blocks it.
  const stored = h.shelf.db.prepare("SELECT doc FROM pages WHERE id=?").get(r.out.id) as { doc: string };
  assert.deepEqual(JSON.parse(stored.doc), VISUAL.body);

  // The guidance works: the same id, sent again with a captioned figure over the existing REST path.
  const fixed = { ...VISUAL, body: { ...VISUAL.body, figures: [FIGURE] } };
  assert.equal(needsVisual(fixed), false);
  const res = await h.put(r.out.id, fixed);
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(((await res.json()) as { id: string }).id, r.out.id);
  const again = h.shelf.db.prepare("SELECT doc FROM pages WHERE id=?").get(r.out.id) as { doc: string };
  assert.deepEqual(JSON.parse(again.doc).figures, [FIGURE]);
  h.app.page.shutdown(); h.shelf.close();
});

test("shelf_page_save: no note for text-only research, visual research with a figure, or a Markdown report", async () => {
  const h = setup();
  for (const args of [TEXT_ONLY, { ...SCREENSHOT_CLAIM, body: { ...SCREENSHOT_CLAIM.body, figures: [FIGURE] } }, { title: "UI patterns report", body: "# UI patterns\n\nA synthetic Markdown report." }]) {
    const r = await h.call("worker", "shelf_page_save", args as Record<string, unknown>);
    assert.equal(r.isError, false, JSON.stringify(r.out));
    assertResult("shelf_page_save", r.out);
    assert.equal("evidence" in r.out, false, args.title);
  }
  h.app.page.shutdown(); h.shelf.close();
});

test("shelf_page_save: a refused page answers its error, never an evidence note", async () => {
  const h = setup();
  const r = await h.call("worker", "shelf_page_save", { ...VISUAL, body: { ...VISUAL.body, findings: [{ claim: "x", evidence: "y", source: 4 }] } });
  assert.equal(r.isError, true);
  assert.equal(r.out.evidence, undefined);
  assert.equal(r.out.error.code, "invalid");
  h.app.page.shutdown(); h.shelf.close();
});

test("the agent instructions and the tool description carry the evidence guidance", async () => {
  const h = setup();
  const tool = (await h.list("worker")).find((t) => t.name === "shelf_page_save")!;
  assert.match(tool.description, /captioned figure/);
  assert.match(tool.description, /evidence next to its claim/);
  const init = await h.post("/shelf/mcp", h.keys.worker!, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
  const instructions = ((await init.json()) as { result: { instructions: string } }).result.instructions;
  assert.match(instructions, /not as a long note/);
  assert.match(instructions, /Text-only research needs no figure/);
  h.app.page.shutdown(); h.shelf.close();
});

test("a pending study reaches the editor and boards after repair, and Undo survives republishing", async () => {
  const h = harness({ shelf: { autoIntake: true }, deps: { basePath: "/shelf" } });
  try {
    h.keys.janitor = h.shelf.mintKey({ name: "janitor", handle: "janitor", scopes: ["shelf:read", "shelf:curate"] });
    const janitor = h.shelf.authenticate(h.keys.janitor)!;
    const queued = async () => (await h.call("janitor", "shelf_article_queue")).out.items.map((i: {id: string}) => i.id);
    const saved = await h.call("researcher", "shelf_page_save", VISUAL);
    assert.equal(saved.isError, false);
    const {id, evidence} = saved.out;
    const replace = (page: Page) => h.app.request("/shelf"+evidence.republish.path, {
      method: "PUT", headers: { authorization: "Bearer "+h.keys.researcher, "content-type": "application/json" }, body: JSON.stringify(page),
    });
    const visible = () => h.shelf.isPageReference({ actor: h.reader, id });
    assert.equal(visible(), false);
    assert.deepEqual(await queued(), []);
    const pending = await replace({...VISUAL, title: "UI patterns, second draft"});
    assert.match(pending.headers.get("Tabor-Evidence") ?? "", /captioned figure/);
    assert.equal(h.shelf.intakeChanges(h.owner).length, 1);
    assert.deepEqual(await queued(), []);
    const fixed = { ...VISUAL, body: { ...VISUAL.body, figures: [FIGURE] } };
    const result = await replace(fixed);
    assert.equal(result.status, 200);
    assert.equal(result.headers.has("Tabor-Evidence"), false);
    assert.equal(visible(), true);
    assert.deepEqual(await queued(), [id]);
    const changes = h.shelf.intakeChanges(h.owner);
    assert.equal(changes.length, 1);
    assert.equal(changes[0]!.needsEvidence, undefined);
    const link = h.shelf.save({actor: h.owner, url: "https://example.com/layout"}).item!.id;
    const proposal = h.shelf.proposeBoardSet({actor: janitor, boards: [{name: "Layout", intention: "Screen patterns", itemIds: [link,id]}]}).proposal;
    const board = h.shelf.approveProposal({actor: h.owner, id: proposal.id}).boards[0]!;
    const count = () => h.shelf.boardItems({actor: h.reader, board: board.id}).total;
    assert.equal(count(), 2);
    assert.equal(h.shelf.undoIntake(h.owner, changes[0]!.id).changed, true);
    assert.equal(count(), 1);
    assert.equal((await replace({...fixed, title: "UI patterns revised"})).status, 200);
    assert.equal(visible(), false);
  } finally {
    h.app.page.shutdown();
    h.shelf.close();
  }
});
