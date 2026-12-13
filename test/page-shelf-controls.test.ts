// APP-121: his signed-in controls on a research page (Save to shelf / Remove from shelf, no script needed), its real
// recorded uses by finding, and the way between the library and the original /p/<id>. Synthetic pages only.
import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./server-harness.ts";
import { recordCitations } from "../src/server/citations.ts";
import { typedFixtures } from "./fixtures/typed-pages.ts";
import type { WorkerPage } from "../src/generated/types.ts";

type Research = Extract<WorkerPage, { type: "research" }>;
const ORIGIN = "http://localhost";
const A = { claim: "Synthetic claim alpha.", evidence: "Synthetic evidence alpha." };
const B = { claim: "Synthetic claim beta.", evidence: "Synthetic evidence beta." };
const research = (findings: Research["body"]["findings"]): Research => {
  const p = structuredClone(typedFixtures.find((f) => f.type === "research")!) as Research;
  p.body.findings = findings;
  delete p.body.sources;
  p.body.findings.forEach((f) => delete f.source);
  return p;
};

function setup() {
  const h = harness({ deps: { basePath: "/shelf", ticketUrl: "https://hive.example.com/app/t/{key}" } });
  const { id: sid, session } = h.app.page.sessions.open(h.owner);
  const cookie = `tabor_session=${sid}`;
  const page = h.shelf.saveTypedPage({ actor: h.researcher, page: research([A, B]) });
  const get = async (path: string) => {
    const r = await h.app.request(`/shelf${path}`, { headers: { cookie } });
    return { status: r.status, text: await r.text() };
  };
  const post = (path: string, fields: Record<string, string>, headers: Record<string, string> = { origin: ORIGIN }, withCookie = true) =>
    h.app.request(`/shelf${path}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...(withCookie ? { cookie } : {}), ...headers }, body: new URLSearchParams(fields).toString() });
  const json = (path: string, body: unknown) =>
    h.app.request(`/shelf${path}`, { method: "POST", headers: { "content-type": "application/json", cookie, origin: ORIGIN, "x-csrf-token": session.csrf }, body: JSON.stringify(body) });
  const chosen = () => h.shelf.isPageReference({ actor: h.owner, id: page.id });
  return { h, id: page.id, csrf: session.csrf, get, post, json, chosen, close: () => { h.app.page.shutdown(); h.shelf.close(); } };
}

test("research page: Save to shelf and Remove from shelf without script, idempotent, never touching visibility", async () => {
  const t = setup();
  try {
    let p = await t.get(`/p/${t.id}`);
    assert.equal(p.status, 200);
    assert.match(p.text, /<button type="submit" class="kit-button" data-style="secondary" data-size="compact">Save to shelf<\/button>/);
    assert.match(p.text, /Add this study to recent items and let the janitor file it on your boards/);
    assert.match(p.text, new RegExp(`action="/shelf/p/${t.id}/reference"`));
    assert.match(p.text, /Visible to shelf readers/);
    assert.doesNotMatch(p.text, /Private · Share/);
    assert.match(p.text, /Still to check/);
    assert.match(p.text, /<a class="back" href="\/shelf\/">/);
    assert.match(p.text, /No work has cited it yet/);

    const saved = await t.post(`/p/${t.id}/reference`, { csrf: t.csrf, action: "save" });
    assert.equal(saved.status, 303);
    assert.equal(saved.headers.get("location"), `/shelf/p/${t.id}?said=page-saved`);
    assert.equal(t.chosen(), true);
    p = await t.get(`/p/${t.id}?said=page-saved`);
    assert.match(p.text, /On your shelf/);
    assert.match(p.text, /<button type="submit" class="kit-button" data-style="secondary" data-size="compact">Remove from shelf<\/button>/);
    assert.match(p.text, /Saved to your shelf\./);
    assert.doesNotMatch(p.text, />Save to shelf</);
    const visibility = () => (t.h.shelf.db.prepare("SELECT visibility FROM pages WHERE id = ?").get(t.id) as { visibility: string }).visibility;
    assert.equal(visibility(), "private", "saving is not a visibility change");

    // Again is idempotent; JSON answers the store's result.
    assert.equal((await t.post(`/p/${t.id}/reference`, { csrf: t.csrf, action: "save" })).status, 303);
    assert.deepEqual(await (await t.json(`/p/${t.id}/reference`, { action: "save" })).json(), { id: t.id, enabled: true, changed: false });

    const removed = await t.post(`/p/${t.id}/reference`, { csrf: t.csrf, action: "remove", back: "/shelf/?view=all" });
    assert.equal(removed.status, 303);
    assert.equal(removed.headers.get("location"), `/shelf/p/${t.id}?back=%2Fshelf%2F%3Fview%3Dall&said=page-removed`);
    assert.equal(t.chosen(), false);
    p = await t.get(`/p/${t.id}?back=%2Fshelf%2F%3Fview%3Dall&said=page-removed`);
    assert.equal(p.status, 200, "the page stays");
    assert.match(p.text, /The page and its uses are still here/);
    assert.match(p.text, /<a class="back" href="\/shelf\/\?view=all">/);
    assert.deepEqual(await (await t.json(`/p/${t.id}/reference`, { action: "remove" })).json(), { id: t.id, enabled: false, changed: false });
    assert.equal(visibility(), "private");
    assert.equal((await t.json(`/p/${t.id}/reference`, { action: "toggle" })).status, 400, "only explicit actions");
  } finally { t.close(); }
});

test("research page reference: refused without a session, CSRF token or same origin; nothing changes", async () => {
  const t = setup();
  try {
    const f = { csrf: t.csrf, action: "save" };
    assert.equal((await t.post(`/p/${t.id}/reference`, f, { origin: ORIGIN }, false)).status, 401);
    assert.equal((await t.post(`/p/${t.id}/reference`, { ...f, csrf: "wrong" })).status, 403);
    assert.equal((await t.post(`/p/${t.id}/reference`, { action: "save" })).status, 403);
    assert.equal((await t.post(`/p/${t.id}/reference`, f, { origin: "https://evil.example.com" })).status, 403);
    assert.equal((await t.post(`/p/${t.id}/reference`, f, {})).status, 403, "no Origin");
    assert.equal((await t.post(`/p/${t.id}/reference`, f, { origin: "null" })).status, 403);
    assert.equal((await t.post(`/p/${t.id}/reference`, { ...f, pad: "x".repeat(70_000) })).status, 413);
    // An outside back is never followed.
    const odd = await t.post(`/p/${t.id}/reference`, { ...f, back: "//evil.example.com/" });
    assert.equal(odd.headers.get("location"), `/shelf/p/${t.id}?said=page-saved`);
    assert.equal(t.chosen(), true);
  } finally { t.close(); }
});

test("an ordinary report and other typed pages get no shelf control; a forced save comes back refused", async () => {
  const t = setup();
  try {
    const report = t.h.shelf.savePage({ actor: t.h.researcher, title: "A synthetic report", body: "Plain words." });
    const r = await t.get(`/p/${report.id}`);
    assert.equal(r.status, 200);
    assert.doesNotMatch(r.text, /Save to shelf|On your shelf|Visible to shelf readers/);
    const back = await t.post(`/p/${report.id}/reference`, { csrf: t.csrf, action: "save" });
    assert.equal(back.headers.get("location"), `/shelf/p/${report.id}?said=reference-failed`);
    assert.equal((await t.json(`/p/${report.id}/reference`, { action: "save" })).status, 400);
    const concept = t.h.shelf.saveTypedPage({ actor: t.h.researcher, page: typedFixtures.find((f) => f.type === "concept")! });
    const c = await t.get(`/p/${concept.id}`);
    assert.doesNotMatch(c.text, /Save to shelf/);
    assert.match(c.text, /Visible to shelf readers/);
  } finally { t.close(); }
});

test("recorded uses: work, agent and note by numbered finding or whole page; a stale use links only unchanged findings", async () => {
  const t = setup();
  try {
    const cite = (actor: typeof t.h.researcher, ticket: string, extra: Record<string, unknown>) =>
      recordCitations(t.h.shelf, actor, { work: { ticket }, itemIds: [t.id], ...extra } as never);
    cite(t.h.writer, "WEB-30", { work: { ticket: "WEB-30", url: "https://example.com/editor" }, note: "Used <b>beta</b>.", pages: [{ id: t.id, version: 1, findings: [1] }] });
    cite(t.h.researcher, "WEB-31", {});
    let p = await t.get(`/p/${t.id}`);
    assert.match(p.text, /<li id="f-2">/);
    assert.match(p.text, /href="https:\/\/hive\.example\.com\/app\/t\/WEB-30"/);
    assert.ok(p.text.includes('href="https://example.com/editor"') && p.text.includes(">example.com/editor</a>"));
    assert.match(p.text, /Finding <a href="#f-2">02<\/a>/);
    assert.match(p.text, /Used &lt;b&gt;beta&lt;\/b&gt;\./);
    assert.match(p.text, /writer ·/);
    assert.match(p.text, /WEB-31.*Whole page/s);

    // Republished with beta moved first: the use is stale and links where the same finding is now.
    t.h.shelf.saveTypedPage({ actor: t.h.researcher, id: t.id, page: research([B, A]) });
    p = await t.get(`/p/${t.id}`);
    assert.match(p.text, /Cited v1 · Now v2/);
    assert.match(p.text, /Finding 02, now <a href="#f-1">01<\/a>/);

    // Changed again: beta's evidence differs, so the use names its old number and links nothing; no old text.
    t.h.shelf.saveTypedPage({ actor: t.h.researcher, id: t.id, page: research([A, { claim: "Synthetic claim gamma.", evidence: "New evidence." }]) });
    p = await t.get(`/p/${t.id}`);
    assert.match(p.text, /Finding 02 \(no exact match\)/);
    assert.doesNotMatch(p.text, /Synthetic claim beta/);
    assert.doesNotMatch(p.text, /Finding 02 \(no exact match\)<\/span><a/);

    for (let i = 0; i < 24; i++) cite(t.h.researcher, `WEB-${100 + i}`, {});
    p = await t.get(`/p/${t.id}`);
    assert.match(p.text, /Showing the newest 20 of 26\./);
    assert.equal((p.text.match(/<li><span class="w">/g) ?? []).length, 20);
  } finally { t.close(); }
});

test("library: a page's card and item skip Private and item-only actions, and open the original page with a way back", async () => {
  const t = setup();
  try {
    t.h.shelf.setPageReference({ actor: t.h.owner, id: t.id, enabled: true });
    const lib = await t.get(`/?view=all&item=${t.id}`);
    assert.equal(lib.status, 200);
    const back = encodeURIComponent(`/shelf/?view=all&item=${t.id}`);
    assert.ok(lib.text.includes(`href="/shelf/p/${t.id}?back=${back.replace(/&/g, "&amp;")}">Open the page</a>`), "Open the page");
    assert.doesNotMatch(lib.text, /action="\/shelf\/visibility"/);
    assert.ok(lib.text.includes(`id="i-${t.id}"`), "the chosen study is on the wall");
    assert.doesNotMatch(lib.text, /badge priv/);
    assert.match(lib.text, /id="dt-boards"/, "board navigation stays");
    assert.match(lib.text, /Saved to the shelf by you/);
    assert.match(lib.text, /Written by researcher/);
    assert.doesNotMatch(lib.text, /Title is from the page/);
    assert.ok(lib.text.includes(t.h.shelf.get({ actor: t.h.reader, id: t.id })!.body!));
    assert.match(lib.text, /id="dt-use"/);
    assert.match(lib.text, /class="kit-button" data-style="secondary" data-size="compact" data-action="life">Clear my mark/);
    const p = await t.get(`/p/${t.id}?back=${back}`);
    assert.ok(p.text.includes(`<a class="back" href="/shelf/?view=all&amp;item=${t.id}">`));
    t.h.shelf.setPageReference({ actor: t.h.owner, id: t.id, enabled: false });
    const removed = await t.get(`/?view=all&item=${t.id}`);
    assert.doesNotMatch(removed.text, /id="dt-boards"|data-file |Saved to the shelf by/);
    assert.match(removed.text, /Open the page/);
    const evil = await t.get(`/p/${t.id}?back=https%3A%2F%2Fevil.example.com%2F`);
    assert.match(evil.text, /<a class="back" href="\/shelf\/">/);
  } finally { t.close(); }
});
