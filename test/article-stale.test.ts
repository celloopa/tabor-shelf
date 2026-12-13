// APP-144: a write-up whose original changed is never shown; the page says once, quietly, that it reads the latest
// original. Never written up: no line. Old words never appear, and only the owner's page asks. Synthetic only.
import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./server-harness.ts";
import { typedFixtures } from "./fixtures/typed-pages.ts";
import { addContribution, articleSource, saveArticle } from "../src/server/articles.ts";
import type { WorkerPage } from "../src/generated/types.ts";

type Research = Extract<WorkerPage, { type: "research" }>;
const LINE = '<p class="stale-note">The source changed. You’re reading the latest original.</p>';
const OLD = { title: "Old synthetic edition title", summary: "Old synthetic edition dek.", markdown: "# Old\n\nOld synthetic edition body.", changes: "Old synthetic changes." };
const count = (s: string, sub: string) => s.split(sub).length - 1;

function setup() {
  const h = harness({ deps: { basePath: "/shelf" } });
  const { id: sid } = h.app.page.sessions.open(h.owner);
  const cookie = `tabor_session=${sid}`;
  const research = h.shelf.saveTypedPage({ actor: h.researcher, page: structuredClone(typedFixtures.find((f) => f.type === "research")!) as Research });
  const report = h.shelf.savePage({ actor: h.writer, title: "Synthetic report", body: "# Synthetic report\n\nA synthetic Markdown report." });
  const idea = h.shelf.save({ actor: h.owner, text: "A synthetic idea note.\n\nWith a second paragraph about reading paths." }).item!;
  const write = (id: string) => saveArticle(h.shelf, h.owner, id, articleSource(h.shelf, h.owner, id)!.revision, OLD);
  const get = async (path: string) => (await h.app.request(`/shelf${path}`, { headers: { cookie } })).text();
  return { h, research: research.id, report: report.id, idea: idea.id, write, get, close: () => { h.app.page.shutdown(); h.shelf.close(); } };
}

test("never written up: no stale line on a research page, a report or the detail sheet", async () => {
  const t = setup();
  try {
    for (const path of [`/p/${t.research}`, `/p/${t.report}`, `/?view=all&item=${t.idea}`, `/?view=all&item=${t.research}`]) {
      assert.ok(!(await t.get(path)).includes("stale-note"), path);
    }
  } finally { t.close(); }
});

test("a current write-up shows the article and no stale line", async () => {
  const t = setup();
  try {
    t.write(t.research);
    const html = await t.get(`/p/${t.research}`);
    assert.match(html, /<h1>Old synthetic edition title<\/h1>/);
    assert.ok(!html.includes("stale-note"));
  } finally { t.close(); }
});

test("stale research: one quiet line under the title, the current answer in body font, no old words", async () => {
  const t = setup();
  try {
    t.write(t.research);
    addContribution(t.h.shelf, t.h.owner, t.research, "A synthetic addition after the write-up.", { work: "WEB-12" });
    const html = await t.get(`/p/${t.research}`);
    assert.equal(count(html, LINE), 1);
    assert.match(html, new RegExp(`<h1>[^<]+</h1>${LINE.replace(/[.?]/g, "\\$&")}<p class="answer stale-answer">`));
    for (const old of [OLD.title, OLD.summary, "Old synthetic edition body", OLD.changes]) assert.ok(!html.includes(old), old);
    assert.doesNotMatch(html, /process|regenerat|rewrit|soon|queued/i, "the line promises no new write-up");
    // Republishing the page keeps it stale, still with no old copy.
    t.write(t.research);
    const changed = structuredClone(typedFixtures.find((f) => f.type === "research")!) as Research;
    changed.title = "A republished synthetic title";
    t.h.shelf.saveTypedPage({ actor: t.h.researcher, page: changed, id: t.research });
    const again = await t.get(`/p/${t.research}`);
    assert.equal(count(again, LINE), 1);
    assert.match(again, /<h1>A republished synthetic title<\/h1>/);
    assert.ok(!again.includes(OLD.title));
  } finally { t.close(); }
});

test("stale report and stale detail sheet say it once; a hidden original says nothing", async () => {
  const t = setup();
  try {
    t.write(t.report);
    t.write(t.idea);
    addContribution(t.h.shelf, t.h.owner, t.report, "A synthetic report addition.", { work: "WEB-12" });
    addContribution(t.h.shelf, t.h.owner, t.idea, "A synthetic note addition.", { work: "WEB-12" });
    const report = await t.get(`/p/${t.report}`);
    assert.equal(count(report, LINE), 1);
    assert.match(report, new RegExp(`<h1>Synthetic report</h1>\\n${LINE.replace(/[.?]/g, "\\$&")}`));
    assert.ok(!report.includes(OLD.title));
    for (const id of [t.idea, t.report]) {
      const detail = await t.get(`/?view=all&item=${id}`);
      assert.equal(count(detail, LINE), 1, id);
      assert.ok(!detail.includes(OLD.title) && !detail.includes(OLD.summary), id);
    }
    // A private original is no article source at all: no line, nothing about an edition.
    t.h.shelf.setVisibility({ actor: t.h.owner, id: t.idea, visibility: "private" });
    assert.ok(!(await t.get(`/?view=all&item=${t.idea}`)).includes("stale-note"));
  } finally { t.close(); }
});
