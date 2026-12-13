// One accumulating library (APP-129, spec part 9): an exact copy of a research page or Markdown report is refused,
// whoever saved the first, without overwriting it or naming it to a key that can't read it; distinct studies stay
// separate; proposed board names can't repeat ignoring case and whitespace; filing twice and saving a link twice
// change nothing. All data is synthetic (example.com URLs, made-up titles, handles and tickets).
import assert from "node:assert/strict";
import test from "node:test";
import { ShelfError, type Actor } from "../src/store/index.ts";
import type { WorkerPage } from "../src/generated/types.ts";
import { typedFixtures } from "./fixtures/typed-pages.ts";
import { makeShelf } from "./helpers.ts";

const research = typedFixtures.find((p) => p.type === "research")! as Extract<WorkerPage, { type: "research" }>;
const concept = typedFixtures.find((p) => p.type === "concept")!;
const REPORT = "## Findings\n\nThe sample flow reads best with the answer first.\n\n- one\n- two";

function caught(fn: () => unknown): ShelfError {
  try {
    fn();
  } catch (e) {
    if (e instanceof ShelfError) return e;
    throw e;
  }
  assert.fail("expected a ShelfError");
}

function setup() {
  let t = Date.parse("2026-12-01T10:00:00Z");
  const fx = makeShelf({ now: () => new Date((t += 1000)) });
  fx.keys.workers = fx.shelf.mintKey({ name: "workers", handle: "workers", scopes: ["shelf:page"] });
  fx.keys.workers2 = fx.shelf.mintKey({ name: "workers-two", handle: "workers-two", scopes: ["shelf:page"] });
  const workers = fx.shelf.authenticate(fx.keys.workers)!;
  const workers2 = fx.shelf.authenticate(fx.keys.workers2)!;
  const report = (actor: Actor, over: Record<string, unknown> = {}) =>
    fx.shelf.savePage({ actor, title: "Reading flow study", body: REPORT, ticket: "APP-900", ...over });
  const pages = (ticket: string) => fx.shelf.listPages({ actor: fx.owner, ticket });
  return { ...fx, workers, workers2, report, pages };
}

test("a key saving the same report twice is refused with its page id; republishing that id still works", () => {
  const h = setup();
  const first = h.report(h.researcher);
  const e = caught(() => h.report(h.researcher));
  assert.equal(e.code, "conflict");
  assert.match(e.message, new RegExp(first.id));
  assert.match(e.message, /republish it with that id/);
  assert.equal(h.pages("APP-900").length, 1, "nothing new was saved");
  // Republishing the same content to its own id is an edit, not a copy.
  h.shelf.savePage({ actor: h.researcher, id: first.id, title: "Reading flow study", body: REPORT, ticket: "APP-900" });
  assert.equal(h.pages("APP-900")[0]!.version, 2);
});

test("another writer's exact copy is refused, names the original and its writer, and leaves the original untouched", () => {
  const h = setup();
  const first = h.report(h.researcher);
  const e = caught(() => h.report(h.writer));
  assert.equal(e.code, "conflict");
  assert.match(e.message, new RegExp(`${first.id} by researcher`));
  assert.match(e.message, /attributed addition/, "says how to contribute");
  // Case and runs of whitespace in the title don't make a new study.
  assert.equal(caught(() => h.report(h.owner, { title: "  reading   FLOW study " })).code, "conflict");
  const [only] = h.pages("APP-900");
  assert.equal(h.pages("APP-900").length, 1);
  assert.deepEqual([only!.id, only!.title, only!.ticket, only!.version], [first.id, "Reading flow study", "APP-900", 1]);
  assert.equal(h.shelf.get({ actor: h.owner, id: first.id })!.savers[0]!.by, "researcher", "attribution stays with the first writer");
});

test("a key that can't read the original learns no id, title or writer from the refusal", () => {
  const h = setup();
  const first = h.report(h.workers);
  const e = caught(() => h.report(h.workers2));
  assert.equal(e.code, "conflict");
  assert.doesNotMatch(e.message, new RegExp(first.id));
  assert.doesNotMatch(e.message, /workers\b|Reading flow/);
  assert.equal(h.pages("APP-900").length, 1);
});

test("new ticket alone does not create a study, distinct content or images do", () => {
  const h = setup();
  h.report(h.researcher);
  assert.equal(caught(() => h.report(h.writer, { ticket: "APP-901" })).code, "conflict");
  assert.equal(caught(() => h.report(h.writer, { ticket: undefined })).code, "conflict");
  h.report(h.writer, { body: `${REPORT}.` });
  h.report(h.writer, { title: "Reading flow studies" });
  h.report(h.writer, { images: ["https://images.example.com/flow.png"] });
  assert.equal(h.pages("APP-900").length, 4);
  assert.equal(h.pages("APP-901").length, 0);
  // A report and a research page with the same title and ticket are different kinds of record.
  h.shelf.saveTypedPage({ actor: h.writer, page: { ...research, title: "Reading flow study", ticket: "APP-900" } });
  assert.equal(h.pages("APP-900").length, 5);
  // A ticketless exact copy is still a copy.
  assert.equal(caught(() => h.report(h.researcher, { ticket: undefined })).code, "conflict");
});

test("research pages: an exact copy from any writer is refused; a changed finding is a new study; a republish can't copy", () => {
  const h = setup();
  const first = h.shelf.saveTypedPage({ actor: h.workers, page: research });
  assert.equal(caught(() => h.shelf.saveTypedPage({ actor: h.workers, page: research })).code, "conflict");
  const e = caught(() => h.shelf.saveTypedPage({ actor: h.researcher, page: { ...research, provider: "gemini" } }));
  assert.equal(e.code, "conflict", "the provider alone doesn't make a new study");
  assert.match(e.message, new RegExp(first.id));
  const changed = structuredClone(research);
  changed.body.findings[1]!.evidence = "On a synthetic tablet layout the same order held.";
  const second = h.shelf.saveTypedPage({ actor: h.researcher, page: changed });
  assert.notEqual(second.id, first.id);
  // Republishing researcher's page into a copy of the workers' page is refused, and researcher's page keeps its version.
  assert.equal(caught(() => h.shelf.saveTypedPage({ actor: h.researcher, id: second.id, page: research })).code, "conflict");
  assert.equal(h.shelf.getPage({ actor: h.owner, id: second.id })!.version, 1);
  assert.equal(h.shelf.getPage({ actor: h.owner, id: first.id })!.version, 1);
  // Other page types aren't checked (the ticket names research pages and reports only).
  h.shelf.saveTypedPage({ actor: h.workers, page: concept });
  h.shelf.saveTypedPage({ actor: h.workers, page: concept });
  assert.equal(h.pages("APP-291").filter((p) => p.type === "concept").length, 2);
});

test("a proposal can't name two boards the same, ignoring case and whitespace; near names are fine", () => {
  const h = setup();
  h.keys.janitor = h.shelf.mintKey({ name: "janitor", handle: "janitor", scopes: ["shelf:read", "shelf:curate"] });
  const janitor = h.shelf.authenticate(h.keys.janitor)!;
  const id = h.shelf.save({ actor: h.owner, url: "https://example.com/motion/easing" }).item!.id;
  const board = (name: string) => ({ name, intention: "Synthetic board.", itemIds: [id] });
  for (const twin of ["motion refs", "MOTION REFS", "  Motion   refs ", "Motion\u00a0refs"]) {
    const e = caught(() => h.shelf.proposeBoardSet({ actor: janitor, boards: [board("Motion refs"), board(twin)] }));
    assert.equal(e.code, "invalid", twin);
    assert.match(e.message, /boards\[1\]\.name: two boards share a name/);
  }
  assert.equal(h.shelf.listProposals({ actor: h.owner }).length, 0, "nothing was proposed");
  const ok = h.shelf.proposeBoardSet({ actor: janitor, boards: [board("Motion refs"), board("Motion ref"), board("Motion-refs")] });
  assert.equal(ok.proposal.boards.length, 3);
});

test("filing an item or a reference twice changes nothing the second time; the board holds it once", () => {
  const h = setup();
  const id = h.shelf.save({ actor: h.owner, url: "https://example.com/motion/easing" }).item!.id;
  const page = h.shelf.saveTypedPage({ actor: h.researcher, page: research }).id;
  h.shelf.setPageReference({ actor: h.researcher, id: page, enabled: true });
  const p = h.shelf.proposeBoardSet({ actor: h.owner, boards: [{ name: "Motion refs", intention: "Synthetic board.", itemIds: [id, page] }] }).proposal;
  const board = h.shelf.approveProposal({ actor: h.owner, id: p.id }).boards[0]!;
  // Already filed by the approval: filing again skips both.
  const again = h.shelf.fileItems({ actor: h.owner, board: board.id, itemIds: [id, page] });
  assert.deepEqual(again.changed, []);
  assert.deepEqual(again.skipped, [{ id, reason: "already-filed" }, { id: page, reason: "already-filed" }]);
  const { items, total } = h.shelf.boardItems({ actor: h.owner, board: board.id });
  assert.equal(total, 2);
  assert.deepEqual(items.map((i) => i.id).sort(), [id, page].sort());
});

test("a link saved again is one item: the same saver changes nothing, another saver is added with their own note", () => {
  const h = setup();
  const first = h.shelf.save({ actor: h.researcher, url: "https://example.com/notes/flow?utm_source=x", note: "First note." });
  assert.equal(first.outcome, "created");
  const same = h.shelf.save({ actor: h.researcher, url: "https://example.com/notes/flow", note: "A later note." });
  assert.equal(same.outcome, "already-saved");
  const other = h.shelf.save({ actor: h.writer, url: "https://EXAMPLE.com/notes/flow#top", note: "Writer's note." });
  assert.equal(other.outcome, "added-saver");
  assert.equal(other.item!.id, first.item!.id);
  const savers = h.shelf.get({ actor: h.owner, id: first.item!.id })!.savers.map((s) => [s.by, s.note]);
  assert.deepEqual(savers, [["researcher", "First note."], ["writer", "Writer's note."]], "no note is overwritten; each keeps its writer");
});

test("shared idea notes gather savers while a private original stays separate", () => {
  const h = setup();
  const text = "The delay in the second step explains the result.";
  const original = h.shelf.save({ actor: h.owner, text }).item!;
  assert.equal(h.shelf.save({ actor: h.researcher, text: text + "\n", note: "Worth checking." }).outcome, "added-saver");
  assert.equal(h.shelf.save({ actor: h.researcher, text }).outcome, "already-saved");
  assert.equal(h.shelf.get({ actor: h.writer, id: original.id })!.savers.length, 2);
  h.shelf.setVisibility({ actor: h.owner, id: original.id, visibility: "private" });
  assert.equal(h.shelf.save({ actor: h.writer, text }).outcome, "created");
});
