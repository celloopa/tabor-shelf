import assert from "node:assert/strict";
import { test } from "node:test";
import { COOKIE, createPage } from "../src/server/page/index.ts";
import { wikiChart } from "../src/server/page/wiki-chart.ts";
import { buildRichWiki, seedWikiFixture } from "./wiki-fixture.ts";

test("APP-221 unit & HTTP: Map and Time deduplicate sources honestly, distinguish provenance, honor focus and access, and stay CSP clean", async t => {
  const ctx = await buildRichWiki();
  t.after(ctx.close);
  const { ui, cookie, ids } = ctx;
  const get = async (path: string) => {
    const res = await ui.request(path, { headers: { cookie } });
    assert.equal(res.status, 200, path);
    return res.text();
  };

  // Signed-out requests redirect to /signin across all views and focus params.
  for (const path of ["/wiki", "/wiki?view=map", "/wiki?view=time", `/wiki?view=map&focus=${ids.pMix}`]) {
    assert.equal((await ui.request(path)).status, 303, `signed-out ${path}`);
  }

  // Active visible distinct sources: pMix, pFrames, pSearch, ideaCue, ideaPrompt, linkSwipe = 6 distinct sources
  // (pMix has 3 linked targets: note + finding 1 + finding 0, yet counts ONLY ONCE!).
  const mapHtml = await get("/wiki?view=map");
  assert.match(mapHtml, /6 sources on this page across 3 subjects\. Every line is a reviewed link\./);
  assert.equal(mapHtml.match(/id="source-\d+"/g)?.length, 6, "one article anchor per distinct source");
  assert.equal(mapHtml.match(/class="wiki-hub /g)?.length, 3, "three active subject hubs");
  assert.equal(mapHtml.match(/class="wiki-node /g)?.length, 6, "six distinct source nodes");

  // Reviewed provenance distinctions: gold work-note edge, solid pinned edge, dashed approved edge, and bridge rings.
  assert.match(mapHtml, /wiki-edge-note/);
  assert.match(mapHtml, /wiki-edge-pinned/);
  assert.match(mapHtml, /wiki-edge-reviewed/);
  assert.match(mapHtml, /wiki-bridge-ring/);
  assert.match(mapHtml, /Shared sources count under each linked subject\./);
  assert.match(mapHtml, /Pinned by owner/);
  assert.match(mapHtml, /Reviewed \(idx\)/);

  // Private and archived items never leak when archives are hidden.
  assert.ok(!mapHtml.includes(ids.linkHidden), "private source id must not leak");
  assert.ok(!mapHtml.includes("Private draft never shown"), "private title must not leak");
  assert.ok(!mapHtml.includes("Old sprint"), "archived project hidden by default");
  assert.ok(!mapHtml.includes(ids.linkArchived), "archived source hidden by default");

  // Invalid or hidden ?focus= parameter falls back safely without leaking hidden data.
  const hiddenFocus = await get(`/wiki?view=map&focus=${ids.linkHidden}`);
  assert.ok(!hiddenFocus.includes(ids.linkHidden));
  assert.ok(!hiddenFocus.includes("Private draft never shown"));
  assert.match(hiddenFocus, /id="wiki-evidence"/);

  // Selecting a specific source via ?focus= highlights that node and populates Evidence Panel.
  const focusedMap = await get(`/wiki?view=map&focus=${ids.linkSwipe}`);
  assert.match(focusedMap, /<h2 class="wiki-ev-title">Swipe actions with reversible commit<\/h2>/);
  assert.match(focusedMap, /In 2 subjects/);
  assert.match(focusedMap, new RegExp(`href="/\\?item=${ids.linkSwipe}"`));

  // Time view renders semantic Subject x Date matrix with UTC <time> headers and chronological stepping.
  const timeHtml = await get(`/wiki?view=time&focus=${ids.pFrames}`);
  assert.match(timeHtml, /6 sources on this page by creation date \(UTC\)\. Each column marks the day an item reached the shelf\./);
  assert.match(timeHtml, /<table class="wiki-matrix">/);
  assert.match(timeHtml, /<time>2026-12-08<\/time>/);
  assert.match(timeHtml, /<time>2026-12-10<\/time>/);
  assert.match(timeHtml, /<time>2026-12-12<\/time>/);
  assert.match(timeHtml, /<time>2026-12-13<\/time>/);
  assert.match(timeHtml, /Earlier:/);
  assert.match(timeHtml, /Later:/);
  assert.match(timeHtml, /<h2 class="wiki-ev-title">Skip stale terminal frames without dropping edits<\/h2>/);

  // Archive toggle reveals archived project cleanly in both views.
  const withArchive = await get("/wiki?view=map&archive=1");
  assert.match(withArchive, /7 sources on this page across 4 subjects/);
  assert.match(withArchive, /Old sprint<\/a> \(archived\)/);

  // Strict CSP compliance: zero inline style= attributes and zero inline <script> bodies.
  for (const doc of [mapHtml, focusedMap, timeHtml]) {
    assert.doesNotMatch(doc, /\sstyle=/i, "no inline style attributes allowed under CSP style-src 'self'");
    assert.doesNotMatch(doc, /<script(?![^>]*\bsrc=)/i, "no inline scripts allowed under CSP script-src 'self'");
  }

});

test("APP-221 edge cases: hostile text escaping, undated items, pagination honesty, and empty states", async t => {
  const fx = seedWikiFixture();
  t.after(() => { fx.h.app.page.shutdown(); fx.h.shelf.close(); });
  const { h, call, makeIdea } = fx;

  const evilId = makeIdea('Idea with <script>alert(1)</script> & "quotes"', "2026-12-14T08:00:00Z");
  await call("owner", "shelf_wiki_manage", {
    action: "define", id: "xss-check", kind: "concept", name: '<b>Tag</b> & "Check"', aliases: [],
  });
  await call("owner", "shelf_wiki_manage", {
    action: "pin", id: "xss-check", source: evilId,
    heading: '<img src=x onerror=alert(1)>', relation: "extends",
    reason: 'Reason with <svg onload=alert(1)> payload.',
  });

  const ui = createPage({ shelf: h.shelf, timers: false, log: () => {} });
  t.after(() => ui.shutdown());
  const cookie = COOKIE + "=" + ui.sessions.open(h.owner).id;

  for (const view of ["feed", "map", "time"]) {
    const html = await (await ui.request(`/wiki?view=${view}`, { headers: { cookie } })).text();
    assert.doesNotMatch(html, /<script>alert|<img src=x|<svg onload/i, `XSS escaped in ${view}`);
    assert.match(html, /&lt;b&gt;Tag&lt;\/b&gt;/, `subject name escaped in ${view}`);
  }

  // Empty filter state renders clean recovery link and no chart.
  const empty = await (await ui.request("/wiki?view=map&subject=missing-subject", { headers: { cookie } })).text();
  assert.doesNotMatch(empty, /<figure class="wiki-chart/);
  assert.match(empty, /No linked references match/);
  assert.match(empty, /Show all subjects/);

  // Direct unit check on wikiChart: undated items and pagination honesty (`hasMore: true`).
  const undated = wikiChart({
    view: "time",
    pages: [{
      id: "demo", kind: "concept", name: "Demo", aliases: [], archived: false,
      links: [{ id: "l1", target: "s1", by: "owner", reason: "Synthetic reason.", pinned: true }],
    }],
    sources: [{
      target: "s1", id: "s1", title: "Undated synthetic item", author: "owner",
      finding: null, notes: [], uses: [], backlinks: ["demo"],
    }],
    itemsById: new Map(),
    hasMore: true,
    subjectUrl: id => `/wiki?subject=${id}`,
    focusUrl: id => `/wiki?focus=${id}#wiki-evidence`,
    openUrl: s => ({ href: `/?item=${s.id}`, label: "Open shelf item" }),
  });
  assert.match(undated.html, /Undated/);
  assert.match(undated.html, /Showing this window of up to 20 targets; more follow below\./);
  assert.equal(undated.selectedId, "s1");
});
