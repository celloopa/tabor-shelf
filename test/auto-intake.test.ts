// Auto intake (APP-139, spec part 19): with TABOR_AUTO_INTAKE=1 a writer's new link or idea lands kept and a full writer's
// new research study is chosen as a reference, each with a durable record the owner reads and can undo. Synthetic data.
import assert from "node:assert/strict";
import test from "node:test";
import { ShelfError } from "../src/store/index.ts";
import type { WorkerPage } from "../src/generated/types.ts";
import { typedFixtures } from "./fixtures/typed-pages.ts";
import { makeShelf } from "./helpers.ts";

const research = typedFixtures.find((p) => p.type === "research");
assert.ok(research && research.type === "research");
/** A study with a figure; the plain fixture has none. */
const figured = (title: string): WorkerPage => ({
  ...research, title,
  body: { ...research.body, figures: [{ image: "https://images.example.com/synthetic-reading-flow.png", caption: "Synthetic figure: the answer sits first." }] },
} as WorkerPage);
const code = (fn: () => unknown) => { try { fn(); } catch (e) { return e instanceof ShelfError ? e.code : "other"; } return "ok"; };

function setup(autoIntake = true) {
  let t = Date.parse("2026-12-10T10:00:00Z");
  const fx = makeShelf({ autoIntake, now: () => new Date((t += 1000)) });
  fx.keys.workers = fx.shelf.mintKey({ name: "workers", handle: "workers", scopes: ["shelf:page"] });
  const workers = fx.shelf.authenticate(fx.keys.workers)!;
  const state = (id: string) => (fx.shelf.db.prepare("SELECT state FROM items WHERE id = ?").get(id) as { state: string }).state;
  const referenced = (id: string) => !!fx.shelf.db.prepare("SELECT 1 FROM page_references WHERE page_id = ?").get(id);
  const change = (itemId: string) => fx.shelf.intakeChanges(fx.owner).find((c) => c.itemId === itemId);
  return { ...fx, workers, state, referenced, change };
}

test("off by default: env unset and no override leaves agent work suggested and records nothing", () => {
  const saved = process.env.TABOR_AUTO_INTAKE;
  delete process.env.TABOR_AUTO_INTAKE;
  try {
    const fx = makeShelf();
    const id = fx.shelf.save({ actor: fx.researcher, url: "https://example.com/off/default" }).item!.id;
    assert.equal(fx.shelf.get({ actor: fx.owner, id })!.state, "suggested");
    assert.deepEqual(fx.shelf.intakeChanges(fx.owner), []);
  } finally {
    if (saved !== undefined) process.env.TABOR_AUTO_INTAKE = saved;
  }
  const off = setup(false);
  const id = off.shelf.save({ actor: off.researcher, text: "A synthetic idea that waits for review." }).item!.id;
  assert.equal(off.state(id), "suggested");
  assert.deepEqual(off.shelf.intakeChanges(off.owner), []);
});

test("TABOR_AUTO_INTAKE=1 turns it on; the config override wins", () => {
  const saved = process.env.TABOR_AUTO_INTAKE;
  process.env.TABOR_AUTO_INTAKE = "1";
  try {
    const on = makeShelf();
    assert.equal(on.shelf.save({ actor: on.researcher, url: "https://example.com/env/on" }).item!.state, "kept");
    const forcedOff = makeShelf({ autoIntake: false });
    assert.equal(forcedOff.shelf.save({ actor: forcedOff.researcher, url: "https://example.com/env/off" }).item!.state, "suggested");
  } finally {
    if (saved === undefined) delete process.env.TABOR_AUTO_INTAKE;
    else process.env.TABOR_AUTO_INTAKE = saved;
  }
});

test("a writer's new link and idea land kept with one record each; the record lists for the owner only", () => {
  const fx = setup();
  const link = fx.shelf.save({ actor: fx.researcher, url: "https://example.com/intake/link" }).item!;
  const idea = fx.shelf.save({ actor: fx.writer, text: "Synthetic: put the answer first." }).item!;
  assert.equal(link.state, "kept");
  assert.equal(idea.state, "kept");
  assert.equal(link.review, undefined, "an automatic keep is not the owner's review");
  const list = fx.shelf.intakeChanges(fx.owner);
  assert.equal(list.length, 2);
  assert.deepEqual(list.map((c) => c.itemId), [idea.id, link.id], "newest first");
  const c = list[1]!;
  assert.match(c.id, /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
  assert.deepEqual({ ...c, id: "x" }, { id: "x", itemId: link.id, kind: "link", title: "https://example.com/intake/link", by: "researcher", at: link.createdAt, canUndo: true, undone: false });
  assert.equal(list[0]!.kind, "idea");
  assert.equal(list[0]!.title, "Synthetic: put the answer first.");
  for (const who of [fx.researcher, fx.reader, fx.workers]) {
    assert.equal(code(() => fx.shelf.intakeChanges(who)), "forbidden");
    assert.equal(code(() => fx.shelf.undoIntake(who, c.id)), "forbidden");
  }
});

test("exclusions: the owner, imports, duplicates and added savers, a restricted shelf, and direct mode change nothing", () => {
  const fx = setup();
  fx.shelf.save({ actor: fx.owner, url: "https://example.com/owner/own" });
  const run = fx.shelf.startImport({ actor: fx.importer, source: "x-bookmarks" });
  const imported = fx.shelf.save({ actor: fx.importer, url: "https://example.com/import/one", source: "x-bookmarks", onBehalfOf: "owner", importRun: run }).item!;
  assert.equal(imported.state, "kept", "an import is the owner's own save");
  const first = fx.shelf.save({ actor: fx.researcher, url: "https://example.com/dup/one" }).item!;
  assert.equal(fx.shelf.save({ actor: fx.writer, url: "https://example.com/dup/one?utm_source=x" }).outcome, "added-saver");
  assert.equal(fx.shelf.save({ actor: fx.researcher, url: "https://example.com/dup/one" }).outcome, "already-saved");
  assert.equal(fx.shelf.save({ actor: fx.writer, text: "Synthetic duplicate idea." }).outcome, "created");
  assert.equal(fx.shelf.save({ actor: fx.researcher, text: "  Synthetic duplicate idea.\n" }).outcome, "added-saver");
  assert.deepEqual(fx.shelf.intakeChanges(fx.owner).map((c) => c.kind), ["idea", "link"], "one record per created item only");
  assert.equal(fx.change(first.id)!.by, "researcher");

  // A shelf with an access list is a restricted space: nothing is taken in automatically, even from a listed writer.
  fx.shelf.setAccess(fx.owner, "shelf", "handle:researcher", "write");
  const restricted = fx.shelf.save({ actor: fx.researcher, url: "https://example.com/restricted/one" }).item!;
  assert.equal(restricted.state, "suggested");
  assert.equal(fx.change(restricted.id), undefined);

  // Direct mode already lands agent saves kept: nothing changes automatically, so nothing is recorded.
  const direct = makeShelf({ autoIntake: true, agentSaves: "direct" });
  assert.equal(direct.shelf.save({ actor: direct.researcher, url: "https://example.com/direct/one" }).item!.state, "kept");
  assert.equal(direct.shelf.intakeChanges(direct.owner).length, 0);
});

test("a full writer's new research is a reference; page-only keys, reports, republishes and duplicates are not", () => {
  const fx = setup();
  const page = fx.shelf.saveTypedPage({ actor: fx.researcher, page: figured("Synthetic study with a figure") }).id;
  assert.equal(fx.referenced(page), true);
  assert.equal(fx.shelf.isPageReference({ actor: fx.reader, id: page }), true, "the janitor and readers find it as before");
  const ref = fx.shelf.db.prepare("SELECT by, key_name FROM page_references WHERE page_id = ?").get(page) as { by: string; key_name: string };
  assert.deepEqual({ ...ref }, { by: "researcher", key_name: "researcher" }, "the writer's own pick, as if chosen by hand");
  const c = fx.change(page)!;
  assert.equal(c.kind, "research");
  assert.equal(c.title, "Synthetic study with a figure");
  assert.equal(c.canUndo, true);
  assert.equal(c.needsEvidence, undefined);

  const pageOnly = fx.shelf.saveTypedPage({ actor: fx.workers, page: figured("Synthetic study from a page-only key") }).id;
  assert.equal(fx.referenced(pageOnly), false);
  const owners = fx.shelf.saveTypedPage({ actor: fx.owner, page: figured("Synthetic study by the owner") }).id;
  assert.equal(fx.referenced(owners), false);
  const report = fx.shelf.savePage({ actor: fx.researcher, title: "Synthetic run log", body: "A synthetic report." }).id;
  assert.equal(fx.change(report), undefined);
  const concept = fx.shelf.saveTypedPage({ actor: fx.researcher, page: typedFixtures.find((p) => p.type === "concept")! }).id;
  assert.equal(fx.change(concept), undefined);
  assert.equal(code(() => fx.shelf.saveTypedPage({ actor: fx.writer, page: figured("Synthetic study with a figure") })), "conflict");

  // A later republish is not new work: once withdrawn it stays withdrawn, and no new record appears.
  const before = fx.shelf.intakeChanges(fx.owner).length;
  assert.deepEqual(fx.shelf.undoIntake(fx.owner, c.id), { changed: true });
  fx.shelf.saveTypedPage({ actor: fx.researcher, id: page, page: figured("Synthetic study with a figure, revised") });
  assert.equal(fx.referenced(page), false);
  assert.equal(fx.shelf.intakeChanges(fx.owner).length, before);
});

test("a study that still needs a visual is withheld from the shelf and flagged needsEvidence", () => {
  const fx = setup();
  const page = fx.shelf.saveTypedPage({ actor: fx.researcher, page: { ...research, title: "Synthetic UI patterns without a figure" } as WorkerPage }).id;
  assert.equal(fx.referenced(page), false);
  const c = fx.change(page)!;
  assert.equal(c.needsEvidence, true);
  assert.equal(c.canUndo, false);
  assert.deepEqual(fx.shelf.undoIntake(fx.owner, c.id), { changed: false });
  assert.notEqual(fx.shelf.getPage({ actor: fx.researcher, id: page }), null, "the study itself is saved");
});

test("undo: back to suggested or withdrawn, idempotent, content and history kept", () => {
  const fx = setup();
  const link = fx.shelf.save({ actor: fx.researcher, url: "https://example.com/undo/link", note: "Synthetic note." }).item!.id;
  const page = fx.shelf.saveTypedPage({ actor: fx.researcher, page: figured("Synthetic study to withdraw") }).id;
  fx.shelf.db.exec("CREATE TABLE IF NOT EXISTS citations (id INTEGER PRIMARY KEY, page_id TEXT)");
  fx.shelf.db.prepare("INSERT INTO citations (page_id) VALUES (?)").run(page);
  const lc = fx.change(link)!;
  const pc = fx.change(page)!;
  assert.deepEqual(fx.shelf.undoIntake(fx.owner, lc.id), { changed: true });
  assert.equal(fx.state(link), "suggested");
  assert.equal(fx.shelf.get({ actor: fx.owner, id: link })!.savers[0]!.note, "Synthetic note.", "content stays");
  assert.deepEqual(fx.shelf.undoIntake(fx.owner, lc.id), { changed: false }, "a second undo changes nothing");
  assert.equal(fx.state(link), "suggested");

  assert.deepEqual(fx.shelf.undoIntake(fx.owner, pc.id), { changed: true });
  assert.equal(fx.referenced(page), false);
  assert.notEqual(fx.shelf.getPage({ actor: fx.owner, id: page }), null, "the page stays");
  assert.equal((fx.shelf.db.prepare("SELECT count(*) AS n FROM citations WHERE page_id = ?").get(page) as { n: number }).n, 1, "citations stay");
  assert.deepEqual(fx.shelf.undoIntake(fx.owner, pc.id), { changed: false });

  const after = fx.shelf.intakeChanges(fx.owner);
  assert.equal(after.length, 2, "undo keeps the record");
  for (const c of after) assert.deepEqual([c.undone, c.canUndo], [true, false]);
  assert.equal(code(() => fx.shelf.db.prepare("DELETE FROM intake_changes").run()), "other", "records can't be deleted");
  assert.equal(code(() => fx.shelf.undoIntake(fx.owner, "01ARZ3NDEKTSV4RRFFQ69G5FAV")), "not-found");
  assert.equal(code(() => fx.shelf.undoIntake(fx.owner, "nope")), "invalid");
});

test("undo is guarded: a later review, toss, visibility change, re-pick or republish wins", () => {
  const fx = setup();
  const ids = ["a", "b", "c", "d"].map((s) => fx.shelf.save({ actor: fx.researcher, url: `https://example.com/guard/${s}` }).item!.id);
  const [tossed, rekept, hidden, shown] = ids as [string, string, string, string];
  fx.shelf.review({ actor: fx.owner, ids: [tossed], action: "toss" });
  fx.shelf.review({ actor: fx.owner, ids: [rekept], action: "toss" });
  fx.shelf.review({ actor: fx.owner, ids: [rekept], action: "keep" });
  fx.shelf.setVisibility({ actor: fx.owner, id: hidden, visibility: "private" });
  fx.shelf.setVisibility({ actor: fx.owner, id: shown, visibility: "private" });
  fx.shelf.setVisibility({ actor: fx.owner, id: shown, visibility: "shared" });
  for (const id of ids) {
    const c = fx.change(id)!;
    assert.equal(c.canUndo, false, id);
    assert.deepEqual(fx.shelf.undoIntake(fx.owner, c.id), { changed: false });
    assert.equal(fx.change(id)!.undone, false);
  }
  assert.equal(fx.state(tossed), "tossed");
  assert.equal(fx.state(rekept), "kept");

  const repicked = fx.shelf.saveTypedPage({ actor: fx.researcher, page: figured("Synthetic study picked again") }).id;
  fx.shelf.setPageReference({ actor: fx.researcher, id: repicked, enabled: false });
  fx.shelf.setPageReference({ actor: fx.writer, id: repicked, enabled: true });
  assert.deepEqual(fx.shelf.undoIntake(fx.owner, fx.change(repicked)!.id), { changed: false });
  assert.equal(fx.referenced(repicked), true, "the later pick stays");

  const republished = fx.shelf.saveTypedPage({ actor: fx.researcher, page: figured("Synthetic study republished") }).id;
  fx.shelf.saveTypedPage({ actor: fx.researcher, id: republished, page: figured("Synthetic study republished, again") });
  assert.equal(fx.change(republished)!.canUndo, false);
  assert.equal(fx.change(republished)!.title, "Synthetic study republished, again", "the title reads from the page now");
});

test("the record is written in the same transaction as the keep: a rolled-back save leaves neither", () => {
  const fx = setup();
  const res = fx.shelf.saveMany({ actor: fx.researcher, items: [{ url: "https://example.com/batch/ok" }, { url: "not a url" }] });
  assert.deepEqual(res.map((r) => r.ok), [true, false]);
  assert.equal(fx.shelf.intakeChanges(fx.owner).length, 1);
  assert.throws(() => fx.shelf.tx(() => {
    fx.shelf.save({ actor: fx.researcher, url: "https://example.com/batch/rolled-back" });
    throw new Error("synthetic failure");
  }));
  assert.equal(fx.shelf.intakeChanges(fx.owner).length, 1);
  assert.equal(fx.shelf.db.prepare("SELECT 1 FROM items WHERE url LIKE '%rolled-back%'").get(), undefined);
});

test("newest 100 only", () => {
  const fx = setup();
  for (let i = 0; i < 105; i++) fx.shelf.save({ actor: fx.researcher, text: `Synthetic idea number ${i}.` });
  const list = fx.shelf.intakeChanges(fx.owner);
  assert.equal(list.length, 100);
  assert.equal(list[0]!.title, "Synthetic idea number 104.");
  assert.equal(list[99]!.title, "Synthetic idea number 5.");
});
