// APP-127: articles over an original, with attributed additions, bound to the original's revision. Synthetic only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { makeShelf } from "./helpers.ts";
import { typedFixtures } from "./fixtures/typed-pages.ts";
import { migrate, MIGRATIONS } from "../src/store/migrations.ts";
import { articleQueue, workNotes, addContribution, articleSource, articleViews, saveArticle, staleArticles } from "../src/server/articles.ts";
import type { WorkerPage } from "../src/generated/types.ts";

type Research = Extract<WorkerPage, { type: "research" }>;
const draft = (n = 1) => ({ title: `Synthetic article ${n}`, summary: "A short synthetic summary.", markdown: `# Synthetic\n\nBody ${n}.`, changes: `Edition ${n}: rewrote the opening.` });
const code = (c: string) => (e: unknown) => (e as { code?: string }).code === c;

function setup() {
  const h = makeShelf();
  const janitorKey = h.shelf.mintKey({ name: "janitor", handle: "janitor", scopes: ["shelf:read", "shelf:curate"] });
  const janitor = h.shelf.authenticate(janitorKey)!;
  const idea = h.shelf.save({ actor: h.owner, text: "A synthetic idea note about reading paths.", note: "Owner's saver note." }).item!;
  h.shelf.tag({ actor: h.researcher, id: idea.id, handles: ["writer"], note: "Researcher's tag note for writer." });
  const research = structuredClone(typedFixtures.find((f) => f.type === "research")!) as Research;
  research.body.figures = [{ image: "https://images.example.com/synthetic-fig.png", caption: "Synthetic figure caption." }];
  const page = h.shelf.saveTypedPage({ actor: h.researcher, page: research });
  const report = h.shelf.savePage({ actor: h.writer, title: "Synthetic report", body: "# Report\n\nA synthetic Markdown report." });
  return { ...h, janitor, idea, research, page, report };
}

test("migration 15 applies once over a version-14 shelf, and its rows are append-only", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)");
  for (const m of MIGRATIONS.filter((m) => m.version <= 14)) { db.exec(m.sql); db.prepare("INSERT INTO schema_migrations VALUES (?, ?, ?)").run(m.version, m.name, "2026-12-01"); }
  assert.deepEqual(migrate(db), [15, 16, 17, 18, 19, 20, 21]);
  assert.deepEqual(migrate(db), []);
  const r = "a".repeat(64);
  const ins = db.prepare(`INSERT INTO article_editions (source_kind, source_id, revision, title, summary, markdown, changes, by, key_name, at) VALUES (?,?,?,?,?,?,?,?,?,?)`);
  ins.run("page", "X", r, "T", "S", "M", "C", "owner", "owner", "2026-12-01");
  assert.throws(() => ins.run("page", "X", r, "   ", "S", "M", "C", "owner", "owner", "2026-12-01"), /CHECK/);
  assert.throws(() => ins.run("page", "X", r, "x".repeat(161), "S", "M", "C", "owner", "owner", "2026-12-01"), /CHECK/);
  assert.throws(() => ins.run("page", "X", r, "T", "S", "M", "x".repeat(601), "owner", "owner", "2026-12-01"), /CHECK/);
  assert.throws(() => db.exec("UPDATE article_editions SET title = 'changed'"), /append-only/);
  assert.throws(() => db.prepare(`INSERT INTO article_contributions (id, source_kind, source_id, by, key_name, at, text, text_hash, work) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run("C1", "item", "X", "researcher", "researcher", "2026-12-01", "x".repeat(4001), r, "WEB-1"), /CHECK/);
  // A finding needs its version and its finding key (APP-143); a whole-page addition has neither.
  const add = db.prepare(`INSERT INTO article_contributions (id, source_kind, source_id, by, key_name, at, text, text_hash, work, finding, version, finding_key) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
  assert.throws(() => add.run("C2", "page", "X", "researcher", "researcher", "2026-12-01", "x", r, "WEB-1", 0, 1, null), /CHECK/);
  assert.throws(() => add.run("C3", "page", "X", "researcher", "researcher", "2026-12-01", "x", r, "WEB-1", null, null, "k".repeat(32)), /CHECK/);
  add.run("C4", "page", "X", "researcher", "researcher", "2026-12-01", "x", r, "WEB-1", 0, 1, "k".repeat(32));
});

test("articleSource: idea notes, unchosen research and reports, with evidence, sources, captions and notes as data", () => {
  const h = setup();
  const idea = articleSource(h.shelf, h.janitor, h.idea.id)!;
  assert.equal(idea.kind, "idea");
  assert.equal(idea.by, "owner");
  assert.deepEqual(idea.additions.map((a) => [a.by, a.text]), [["owner", "Owner's saver note."], ["researcher", "Researcher's tag note for writer."]]);
  const research = articleSource(h.shelf, h.janitor, h.page.id)!;
  assert.equal(research.kind, "research");
  assert.equal(h.shelf.isPageReference({ actor: h.owner, id: h.page.id }), false, "not chosen as a reference");
  for (const f of h.research.body.findings) { assert.ok(research.text.includes(f.claim)); assert.ok(research.text.includes(f.evidence)); }
  assert.ok(research.text.includes("Synthetic reading notes") && research.text.includes("https://example.com/reading-notes"));
  assert.ok(research.text.includes("Synthetic figure caption."));
  assert.ok(research.text.includes(h.research.body.unknowns));
  assert.ok(!research.text.includes("synthetic-fig.png"), "no figure locator");
  const report = articleSource(h.shelf, h.owner, h.report.id)!;
  assert.equal(report.kind, "report");
  assert.equal(report.text, "# Report\n\nA synthetic Markdown report.");
  assert.equal(report.by, "writer");
  // Stable: the same inputs give the same revision.
  assert.equal(articleSource(h.shelf, h.janitor, h.page.id)!.revision, research.revision);
  assert.match(research.revision, /^[0-9a-f]{64}$/);
  for (const v of [idea, research, report]) assert.ok(!JSON.stringify(v).includes("key_name") && !JSON.stringify(v).includes("janitor"));
});

test("articleSource: links, suggestions, tossed, private, prototypes and unknown ids are not sources", () => {
  const h = setup();
  const link = h.shelf.save({ actor: h.owner, url: "https://example.com/synthetic-link" }).item!;
  const suggested = h.shelf.save({ actor: h.researcher, text: "A synthetic suggested note." }).item!;
  assert.equal(suggested.state, "suggested");
  const tossed = h.shelf.save({ actor: h.owner, text: "A synthetic note to toss." }).item!;
  h.shelf.review({ actor: h.owner, ids: [tossed.id], action: "toss" });
  const priv = h.shelf.save({ actor: h.owner, text: "A synthetic private note." }).item!;
  h.shelf.setVisibility({ actor: h.owner, id: priv.id, visibility: "private" });
  const proto = h.shelf.saveTypedPage({ actor: h.researcher, page: typedFixtures.find((f) => f.type === "prototype")! });
  assert.equal(articleSource(h.shelf, h.owner, link.id), undefined);
  addContribution(h.shelf, h.writer, link.id, "The second example fits.", { work: "WEB-12" });
  assert.equal(workNotes(h.shelf, h.researcher, link.id).length, 1);
  h.shelf.setVisibility({ actor: h.owner, id: link.id, visibility: "private" });
  assert.deepEqual(workNotes(h.shelf, h.researcher, link.id), []);
  for (const id of [link.id, suggested.id, tossed.id, priv.id, proto.id, "01JZZZZZZZZZZZZZZZZZZZZZZZ", "nope"]) {
    assert.equal(articleSource(h.shelf, h.owner, id), undefined, id);
    assert.throws(() => addContribution(h.shelf, h.writer, id, "An addition.", { work: "WEB-12" }), code("not-found"), id);
  }
  // Its own suggestion: the saver is told it waits for review (APP-143 M1); the same words stay not-found for anyone else.
  assert.throws(() => addContribution(h.shelf, h.researcher, suggested.id, "An addition.", { work: "WEB-12" }),
    (e: unknown) => code("conflict")(e) && /not kept yet/.test((e as Error).message));
  for (const id of [tossed.id, priv.id, "01JZZZZZZZZZZZZZZZZZZZZZZZ"]) {
    assert.throws(() => addContribution(h.shelf, h.researcher, id, "An addition.", { work: "WEB-12" }), code("not-found"), id);
  }
});

test("who may read the source, write an article, add to one and read the views", () => {
  const h = setup();
  for (const a of [h.researcher, h.writer, h.reader]) {
    assert.throws(() => articleSource(h.shelf, a, h.page.id), code("forbidden"));
    assert.throws(() => saveArticle(h.shelf, a, h.page.id, "a".repeat(64), draft()), code("forbidden"));
  }
  for (const a of [h.janitor, h.researcher, h.reader]) assert.throws(() => articleViews(h.shelf, a, [h.page.id]), code("forbidden"));
  assert.throws(() => addContribution(h.shelf, h.reader, h.page.id, "x", { work: "WEB-12" }), code("forbidden"));
  assert.throws(() => addContribution(h.shelf, h.janitor, h.page.id, "x", { work: "WEB-12" }), code("forbidden"));
  // A page-only key reads its own page through the store, but is no article writer.
  const pageOnly = h.shelf.authenticate(h.shelf.mintKey({ name: "page-only", handle: "worker", scopes: ["shelf:page", "shelf:curate"] }))!;
  assert.throws(() => articleSource(h.shelf, pageOnly, h.page.id), code("forbidden"));
  // A limited actor (an OAuth grant without curate) and an access table without the key.
  assert.throws(() => articleSource(h.shelf, h.shelf.actorFor("janitor", ["shelf:read"])!, h.page.id), code("forbidden"));
  h.shelf.setAccess(h.owner, "shelf", "handle:researcher", "read");
  assert.throws(() => articleSource(h.shelf, h.janitor, h.page.id), code("forbidden"));
  assert.throws(() => addContribution(h.shelf, h.researcher, h.page.id, "x", { work: "WEB-12" }), code("forbidden"), "read-only access can't add");
  h.shelf.setAccess(h.owner, "shelf", "handle:researcher", "write");
  assert.equal(addContribution(h.shelf, h.researcher, h.page.id, "Allowed now.", { work: "WEB-12" }).changed, true);
  h.shelf.setAccess(h.owner, "shelf", "handle:janitor", "read");
  assert.ok(articleSource(h.shelf, h.janitor, h.page.id));
  // A revoked key does nothing at all.
  h.shelf.revokeKey("janitor");
  assert.throws(() => articleSource(h.shelf, h.janitor, h.page.id), code("forbidden"));
  h.shelf.revokeKey("researcher");
  assert.throws(() => addContribution(h.shelf, h.researcher, h.page.id, "x", { work: "WEB-12" }), code("forbidden"));
  // Refusals are audited, never with arguments.
  assert.ok((h.shelf.db.prepare("SELECT count(*) AS n FROM audit WHERE op LIKE 'article.%' AND ok = 0").get() as { n: number }).n > 0);
});

test("contributions: retries are idempotent, distinct words are new, each changes the revision", () => {
  const h = setup();
  const r0 = articleSource(h.shelf, h.janitor, h.report.id)!.revision;
  const a = addContribution(h.shelf, h.researcher, h.report.id, "  Researcher's synthetic addition.  ", { work: "WEB-12" });
  assert.equal(a.changed, true);
  const r1 = articleSource(h.shelf, h.janitor, h.report.id)!.revision;
  assert.notEqual(r1, r0);
  assert.deepEqual(addContribution(h.shelf, h.researcher, h.report.id, "Researcher's synthetic addition.", { work: "WEB-12" }), { id: a.id, changed: false });
  assert.equal(articleSource(h.shelf, h.janitor, h.report.id)!.revision, r1, "a retry changes nothing");
  const b = addContribution(h.shelf, h.researcher, h.report.id, "A second, different addition.", { work: "WEB-12" });
  assert.ok(b.changed && b.id !== a.id);
  const c = addContribution(h.shelf, h.writer, h.report.id, "Researcher's synthetic addition.", { work: "WEB-12" });
  assert.deepEqual(c, { id: a.id, changed: false }, "same work and same words from another key do not create an echo");
  assert.ok(addContribution(h.shelf, h.writer, h.report.id, "Researcher's synthetic addition.", { work: "WEB-13" }).changed);
  const src = articleSource(h.shelf, h.owner, h.report.id)!;
  assert.deepEqual(src.additions.map((x) => x.by).sort(), ["researcher", "researcher", "writer"]);
  assert.ok(src.additions.every((x) => x.at && x.text.trim() === x.text));
  for (const bad of ["", "   \n ", "x".repeat(4001), 42 as unknown as string]) assert.throws(() => addContribution(h.shelf, h.researcher, h.report.id, bad, { work: "WEB-12" }), code("invalid"));
  assert.ok(addContribution(h.shelf, h.researcher, h.report.id, "y".repeat(4000), { work: "WEB-12" }).changed);
  // The original itself is untouched.
  assert.equal(h.shelf.getPage({ actor: h.owner, id: h.report.id })!.version, 1);
});

test("saveArticle: bound to a revision, idempotent, stale on any change, editions kept, original readable", () => {
  const h = setup();
  const src = articleSource(h.shelf, h.janitor, h.page.id)!;
  assert.deepEqual(saveArticle(h.shelf, h.janitor, h.page.id, src.revision, draft(1)), { id: h.page.id, changed: true });
  assert.deepEqual(saveArticle(h.shelf, h.janitor, h.page.id, src.revision, draft(1)), { id: h.page.id, changed: false });
  let v = articleViews(h.shelf, h.owner, [h.page.id, h.idea.id]).get(h.page.id)!;
  assert.equal(v.title, "Synthetic article 1");
  assert.equal(v.changes, "Edition 1: rewrote the opening.");
  assert.deepEqual(v.contributors, ["researcher"]);
  assert.equal(articleViews(h.shelf, h.owner, [h.idea.id]).size, 0, "no article yet");
  assert.deepEqual(saveArticle(h.shelf, h.owner, h.page.id, src.revision, draft(2)), { id: h.page.id, changed: true });
  assert.equal(articleViews(h.shelf, h.owner, [h.page.id]).get(h.page.id)!.changes, "Edition 2: rewrote the opening.");

  // An addition makes the article stale: hidden, and a write at the old revision is a conflict.
  addContribution(h.shelf, h.writer, h.page.id, "Writer's synthetic addition.", { work: "WEB-12" });
  assert.equal(articleViews(h.shelf, h.owner, [h.page.id]).size, 0);
  assert.throws(() => saveArticle(h.shelf, h.janitor, h.page.id, src.revision, draft(3)), code("conflict"));
  const next = articleSource(h.shelf, h.janitor, h.page.id)!;
  assert.ok(!next.text.includes("Synthetic article"), "a previous article is never copied into the source");
  saveArticle(h.shelf, h.janitor, h.page.id, next.revision, draft(3));
  v = articleViews(h.shelf, h.owner, [h.page.id]).get(h.page.id)!;
  assert.deepEqual(v.contributors, ["researcher", "writer"]);
  assert.deepEqual(v.additions.map((a) => a.text), ["Writer's synthetic addition."]);

  // A republished page (new version) makes it stale too.
  const changed = structuredClone(h.research);
  changed.body.unknowns = "A changed synthetic unknown.";
  h.shelf.saveTypedPage({ actor: h.researcher, page: changed, id: h.page.id });
  assert.equal(articleViews(h.shelf, h.owner, [h.page.id]).size, 0);
  assert.throws(() => saveArticle(h.shelf, h.janitor, h.page.id, next.revision, draft(4)), code("conflict"));

  // Every edition stays; the original is never changed by any of this.
  assert.equal((h.shelf.db.prepare("SELECT count(*) AS n FROM article_editions WHERE source_id = ?").get(h.page.id) as { n: number }).n, 3);
  assert.equal((h.shelf.getPage({ actor: h.owner, id: h.page.id })!.doc!.body as Research["body"]).unknowns, "A changed synthetic unknown.");
});

test("a hidden original hides its article and refuses writes, and comes back when it is shared again", () => {
  const h = setup();
  const src = articleSource(h.shelf, h.owner, h.idea.id)!;
  saveArticle(h.shelf, h.owner, h.idea.id, src.revision, draft());
  assert.equal(articleViews(h.shelf, h.owner, [h.idea.id]).size, 1);
  h.shelf.setVisibility({ actor: h.owner, id: h.idea.id, visibility: "private" });
  assert.equal(articleViews(h.shelf, h.owner, [h.idea.id]).size, 0);
  assert.equal(articleSource(h.shelf, h.owner, h.idea.id), undefined);
  assert.throws(() => saveArticle(h.shelf, h.owner, h.idea.id, src.revision, draft(2)), code("not-found"));
  assert.throws(() => addContribution(h.shelf, h.owner, h.idea.id, "x", { work: "WEB-12" }), code("not-found"));
  h.shelf.setVisibility({ actor: h.owner, id: h.idea.id, visibility: "shared" });
  assert.equal(articleViews(h.shelf, h.owner, [h.idea.id]).get(h.idea.id)!.title, "Synthetic article 1");
  h.shelf.review({ actor: h.owner, ids: [h.idea.id], action: "toss" });
  assert.equal(articleViews(h.shelf, h.owner, [h.idea.id]).size, 0);
  assert.equal(h.shelf.get({ actor: h.owner, id: h.idea.id })!.text, "A synthetic idea note about reading paths.");
});

test("server-side limits on every field, whoever calls", () => {
  const h = setup();
  const { revision } = articleSource(h.shelf, h.owner, h.report.id)!;
  const bad: Array<Partial<ReturnType<typeof draft>>> = [
    { title: "" }, { title: "   " }, { title: "x".repeat(161) }, { title: "two\nlines" },
    { summary: " " }, { summary: "x".repeat(401) }, { markdown: "" }, { markdown: "x".repeat(30_001) },
    { changes: "\n" }, { changes: "x".repeat(601) }, { title: 7 as unknown as string },
  ];
  for (const b of bad) assert.throws(() => saveArticle(h.shelf, h.owner, h.report.id, revision, { ...draft(), ...b }), code("invalid"), JSON.stringify(b).slice(0, 40));
  assert.throws(() => saveArticle(h.shelf, h.owner, h.report.id, "not-a-revision", draft()), code("invalid"));
  assert.throws(() => saveArticle(h.shelf, h.owner, h.report.id, revision, null as never), code("invalid"));
  const max = { title: "t".repeat(160), summary: "s".repeat(400), markdown: "m".repeat(30_000), changes: "c".repeat(600) };
  assert.equal(saveArticle(h.shelf, h.owner, h.report.id, revision, max).changed, true);
  assert.throws(() => articleViews(h.shelf, h.owner, Array.from({ length: 501 }, () => h.report.id)), code("invalid"));
});

test("articleViews reads 500 originals in one batch", () => {
  const h = setup();
  const ids: string[] = [];
  for (let i = 0; i < 499; i++) ids.push(h.shelf.save({ actor: h.owner, text: `Synthetic batch note ${i}.` }).item!.id);
  for (const id of ids.slice(0, 10)) saveArticle(h.shelf, h.owner, id, articleSource(h.shelf, h.owner, id)!.revision, draft());
  const views = articleViews(h.shelf, h.owner, [...ids, h.page.id]);
  assert.equal(views.size, 10);
});

test("one work-specific observation, visible before editing, stays pinned after a revision", () => {
  const h = setup();
  const { shelf, page: { id }, janitor, researcher, writer } = h;
  const add = { work: "WEB-20", version: 1, finding: 0 };
  const source = articleSource(shelf, janitor, id)!;
  assert.equal(saveArticle(shelf, janitor, id, source.revision, { ...draft(), changes: "" }).changed, true);
  assert.equal(saveArticle(shelf, janitor, id, source.revision, draft(2)).changed, false);
  assert.ok(!articleQueue(shelf, janitor, {}).items.some(i => i.id === id));
  assert.throws(() => articleQueue(shelf, researcher, {}), code("forbidden"));
  assert.throws(() => addContribution(shelf, researcher, id, "x", { work: " " }), code("invalid"));
  assert.throws(() => addContribution(shelf, researcher, id, "x", { ...add, finding: 500 }), code("invalid"));
  assert.throws(() => addContribution(shelf, researcher, id, "x", { ...add, version: 2 }), code("conflict"));
  assert.throws(() => addContribution(shelf, researcher, id, "x", { work: "https://a:b@example.com/" }), code("invalid"));
  const note = addContribution(shelf, researcher, id, "The delay was shorter.", add);
  assert.deepEqual(addContribution(shelf, writer, id, "The delay  was shorter. ", add), { id: note.id, changed: false });
  assert.equal(workNotes(shelf, writer, id)[0]?.work, "WEB-20");
  assert.equal(articleViews(shelf, h.owner, [id]).size, 0);
  const seen = [];
  let cursor: string | undefined;
  do {
    const page = articleQueue(shelf, janitor, { limit: 1, after: cursor });
    seen.push(...page.items.map(i => i.id));
    cursor = page.next;
  } while (cursor);
  assert.equal(new Set(seen).size, 3);
  assert.ok(seen.includes(id));
  shelf.saveTypedPage({ actor: researcher, page: h.research, id });
  assert.equal(workNotes(shelf, writer, id)[0]?.version, 1);
  assert.throws(() => addContribution(shelf, researcher, id, "Different", add), code("conflict"));
});

test("staleArticles: ids only, owner only; only an original whose newest edition missed its current revision (APP-144)", () => {
  const h = setup();
  const ids = [h.page.id, h.idea.id, h.report.id];
  assert.equal(staleArticles(h.shelf, h.owner, ids).size, 0, "never written up is not stale");
  for (const id of ids) saveArticle(h.shelf, h.owner, id, articleSource(h.shelf, h.owner, id)!.revision, draft());
  assert.equal(staleArticles(h.shelf, h.owner, ids).size, 0, "current editions are not stale");
  addContribution(h.shelf, h.writer, h.page.id, "A synthetic addition.", { work: "WEB-12" });
  addContribution(h.shelf, h.writer, h.report.id, "A synthetic addition.", { work: "WEB-12" });
  const stale = staleArticles(h.shelf, h.owner, ids);
  assert.deepEqual([...stale].sort(), [h.page.id, h.report.id].sort());
  // A new edition at the current revision clears it.
  saveArticle(h.shelf, h.owner, h.page.id, articleSource(h.shelf, h.owner, h.page.id)!.revision, draft(2));
  assert.deepEqual([...staleArticles(h.shelf, h.owner, ids)], [h.report.id]);
  // A hidden original crosses no boundary: it is not in the set.
  saveArticle(h.shelf, h.owner, h.idea.id, articleSource(h.shelf, h.owner, h.idea.id)!.revision, draft(2));
  addContribution(h.shelf, h.owner, h.idea.id, "A later synthetic note.", { work: "WEB-12" });
  assert.ok(staleArticles(h.shelf, h.owner, [h.idea.id]).has(h.idea.id));
  h.shelf.setVisibility({ actor: h.owner, id: h.idea.id, visibility: "private" });
  assert.equal(staleArticles(h.shelf, h.owner, [h.idea.id]).size, 0);
  for (const a of [h.janitor, h.researcher, h.writer, h.reader]) assert.throws(() => staleArticles(h.shelf, a, ids), code("forbidden"));
});

test("direct curator saves enforce subject titles while the owner retains editorial control", t => {
  const h = setup();
  t.after(() => h.shelf.close());
  const { revision } = articleSource(h.shelf, h.owner, h.report.id)!;
  const d = { ...draft(), title: "LAB-12: Test results" };
  assert.throws(() => saveArticle(h.shelf, h.janitor, h.report.id, revision, d), /short subject title/);
  assert.ok(saveArticle(h.shelf, h.owner, h.report.id, revision, d).changed);
});
