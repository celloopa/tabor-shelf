import { test } from "node:test";
import assert from "node:assert/strict";
import { readOwnerWiki, readWiki, Wiki } from "../src/server/wiki.ts";
import { COOKIE, createPage } from "../src/server/page/index.ts";
import { buildReviewWiki, seedWikiFixture } from "./wiki-fixture.ts";

test("APP-227 strict boundary: unapproved suggestions never leak to readWiki, MCP shelf_wiki, search entries, Home highlights, or non-owners", async t => {
  const ctx = await buildReviewWiki();
  t.after(ctx.close);
  const { h, ui, cookie, ids } = ctx;
  const readerActor = h.shelf.authenticate(h.keys.reader!)!;
  const idxActor = h.shelf.authenticate(h.keys.idx!)!;

  // Non-owners cannot call readOwnerWiki or Wiki.ownerView.
  assert.throws(() => readOwnerWiki(h.shelf, readerActor, {}), /Owner required/);
  assert.throws(() => readOwnerWiki(h.shelf, idxActor, {}), /Owner required/);
  assert.throws(() => new Wiki(h.shelf).ownerView(readerActor), /Owner required/);

  // readWiki (used by MCP shelf_wiki) returns ONLY approved/pinned links even for the owner.
  for (const actor of [h.owner, readerActor, idxActor]) {
    const pub = readWiki(h.shelf, actor, {});
    assert.deepEqual(pub.pages.map(p => p.id), ["sound"]);
    assert.equal(pub.pages[0]!.links.length, 1);
    assert.equal(pub.sources.length, 1);
    assert.equal(pub.sources[0]!.id, ids.pMix);
  }

  // MCP shelf_wiki and shelf_search subjects see zero unapproved suggestions.
  const mcpWikiOwner = await h.call("owner", "shelf_wiki", {});
  assert.equal(mcpWikiOwner.out.pages.length, 1);
  assert.equal(mcpWikiOwner.out.sources.length, 1);
  const mcpWikiReader = await h.call("reader", "shelf_wiki", {});
  assert.equal(mcpWikiReader.out.pages.length, 1);
  assert.equal(mcpWikiReader.out.sources.length, 1);

  assert.deepEqual(new Wiki(h.shelf).entries(h.owner, "Reversible gestures"), []);
  assert.deepEqual(new Wiki(h.shelf).entries(readerActor, "Reversible gestures"), []);
  const mcpSearch = await h.call("reader", "shelf_search", { q: "Reversible gestures" });
  assert.equal(mcpSearch.out.subjects, undefined);

  // Boards highlights and Boards HTML never expose pending drafts or pending links; owner root renders Wiki Feed.
  const highlights = new Wiki(h.shelf).highlights(h.owner);
  assert.equal(highlights.length, 1);
  assert.equal(highlights[0]!.subject, "sound");
  assert.equal(highlights[0]!.item.id, ids.pMix);
  const boardsHtml = await (await ui.request("/?view=boards", { headers: { cookie } })).text();
  assert.ok(!boardsHtml.includes("Reversible gestures"), "draft topic must not appear on Boards");
  assert.ok(!boardsHtml.includes("Frame-snapped cue markers"), "pending link must not appear on Boards");
  const rootHtml = await (await ui.request("/", { headers: { cookie } })).text();
  assert.match(rootHtml, /class="wiki-review-bar"/);
  const readerCookie = `${COOKIE}=${ui.sessions.open(readerActor).id}`;
  const readerRoot = await (await ui.request("/", { headers: { cookie: readerCookie } })).text();
  assert.ok(!readerRoot.includes("Reversible gestures"), "draft topic must not appear for non-owners");
  assert.ok(!readerRoot.includes("Frame-snapped cue markers"), "pending link must not appear for non-owners");
  assert.doesNotMatch(readerRoot, /data-count="wiki-pending"/);

  // Owner readOwnerWiki includes valid drafts and pending links with accurate counts and filter support.
  const ownerAll = readOwnerWiki(h.shelf, h.owner, {});
  assert.equal(ownerAll.suggestedTopicsCount, 2);
  assert.equal(ownerAll.suggestedLinksCount, 1);
  const draftPage = ownerAll.pages.find(p => p.id === ids.draftAcceptId);
  assert.ok(draftPage);
  assert.equal(draftPage.suggested, true);
  assert.equal(draftPage.reviewKind, "draft");
  assert.equal(draftPage.reviewId, ids.draftAcceptId);
  assert.equal(draftPage.links.every(l => l.suggested), true);
  const soundPage = ownerAll.pages.find(p => p.id === "sound");
  assert.ok(soundPage);
  assert.equal(soundPage.suggested, false);
  assert.equal(soundPage.links.length, 2);
  assert.equal(soundPage.links.filter(l => l.suggested && l.reviewKind === "link" && l.reviewId === ids.pendingLinkId).length, 1);

  // show="approved" omits suggestions while preserving pending counts for the review banner.
  const ownerApproved = readOwnerWiki(h.shelf, h.owner, { show: "approved" });
  assert.equal(ownerApproved.suggestedTopicsCount, 2);
  assert.equal(ownerApproved.suggestedLinksCount, 1);
  assert.deepEqual(ownerApproved.pages.map(p => p.id), ["sound"]);
  assert.equal(ownerApproved.pages[0]!.links.length, 1);
  assert.equal(ownerApproved.pages[0]!.links[0]!.suggested, false);

  // show="suggested" returns only pending drafts and pending links.
  const ownerSuggested = readOwnerWiki(h.shelf, h.owner, { show: "suggested" });
  assert.equal(ownerSuggested.pages.length, 3);
  assert.equal(ownerSuggested.pages.every(p => p.links.every(l => l.suggested)), true);

  // Making a draft source private immediately hides that stale draft from ownerView and counts.
  h.shelf.setVisibility({ actor: h.owner, id: ids.ideaBounce, visibility: "private" });
  const afterPrivate = readOwnerWiki(h.shelf, h.owner, {});
  assert.equal(afterPrivate.suggestedTopicsCount, 1);
  assert.ok(!afterPrivate.pages.some(p => p.id === ids.draftDismissId));
});

test("APP-227 HTTP /wiki Feed/Map/Time & POST /wiki/review: approve, dismiss, stale/conflict, CSRF/auth, and open-redirect defense", async t => {
  const ctx = await buildReviewWiki();
  t.after(ctx.close);
  const { h, ui, session, cookie, ids } = ctx;
  const origin = "http://localhost";

  const fetchHtml = async (urlPath: string) => {
    const r = await ui.request(urlPath, { headers: { cookie } });
    assert.equal(r.status, 200, `GET ${urlPath}`);
    return r.text();
  };
  const get = fetchHtml;
  const postForm = (fields: Record<string, string>, opts: { cookie?: string; origin?: string } = {}) =>
    ui.request("/wiki/review", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        ...(opts.cookie !== undefined ? (opts.cookie ? { cookie: opts.cookie } : {}) : { cookie }),
        ...(opts.origin !== undefined ? (opts.origin ? { origin: opts.origin } : {}) : { origin }),
      },
      body: new URLSearchParams(fields).toString(),
    });
  const postJson = (body: Record<string, unknown>, opts: { cookie?: string; origin?: string; csrf?: string } = {}) =>
    ui.request("/wiki/review", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(opts.cookie !== undefined ? (opts.cookie ? { cookie: opts.cookie } : {}) : { cookie }),
        ...(opts.origin !== undefined ? (opts.origin ? { origin: opts.origin } : {}) : { origin }),
        ...(opts.csrf !== undefined ? (opts.csrf ? { "x-csrf-token": opts.csrf } : {}) : { "x-csrf-token": session.csrf }),
      },
      body: JSON.stringify(body),
    });

  // 1. Feed, Map, and Time all render suggested topics & pending links cleanly and stay CSP-clean.
  const feedHtml = await get("/wiki");
  assert.match(feedHtml, /2 suggested topics and 1 suggested link waiting for review\./);
  assert.match(feedHtml, /wiki-badge-suggested">Suggested<\/span>/);
  assert.match(feedHtml, /Approve topic/);
  assert.match(feedHtml, /value="accept"/);
  assert.match(feedHtml, /value="approve"/);
  assert.match(feedHtml, /value="dismiss"/);
  assert.match(feedHtml, /Pinned/);

  const mapHtml = await get(`/wiki?view=map&focus=${ids.linkSwipe}`);
  assert.match(mapHtml, /wiki-hub [^"]*is-suggested/);
  assert.match(mapHtml, /wiki-edge-suggested/);
  assert.match(mapHtml, /wiki-node [^"]*is-suggested/);
  assert.match(mapHtml, /Suggested topics and links stay private until approved\./);
  assert.match(mapHtml, /id="wiki-evidence"[\s\S]*Approve topic[\s\S]*Dismiss/);

  const timeHtml = await get(`/wiki?view=time&focus=${ids.ideaCue}`);
  assert.match(timeHtml, /wiki-row-suggested/);
  assert.match(timeHtml, /wiki-tmark [^"]*is-suggested/);
  assert.match(timeHtml, /id="wiki-evidence"[\s\S]*>Approve<[\s\S]*>Dismiss</);

  const showSuggestedHtml = await get("/wiki?view=map&show=suggested");
  assert.match(showSuggestedHtml, /show=suggested/);
  assert.ok(!showSuggestedHtml.includes("Holding the active mix"), "approved link hidden in show=suggested");
  assert.ok(showSuggestedHtml.includes("Reversible gestures"), "suggested topic visible in show=suggested");

  const showApprovedHtml = await get("/wiki?show=approved");
  assert.match(showApprovedHtml, /2 suggested topics and 1 suggested link waiting for review\./, "review bar stays visible so owner can switch back");
  assert.ok(showApprovedHtml.includes("Holding the active mix"));
  assert.ok(!showApprovedHtml.includes("Reversible gestures"));

  for (const doc of [feedHtml, mapHtml, timeHtml, showSuggestedHtml, showApprovedHtml]) {
    assert.doesNotMatch(doc, /\sstyle=/i, "CSP: no inline style attributes");
    assert.doesNotMatch(doc, /<script(?![^>]*\bsrc=)/i, "CSP: no inline scripts");
  }

  // 2. Security checks on POST /wiki/review.
  // Signed out -> 401.
  assert.equal((await postForm({ csrf: session.csrf, action: "accept", id: ids.draftAcceptId }, { cookie: "" })).status, 401);
  // Missing / foreign origin -> 403.
  assert.equal((await postForm({ csrf: session.csrf, action: "accept", id: ids.draftAcceptId }, { origin: "" })).status, 403);
  assert.equal((await postForm({ csrf: session.csrf, action: "accept", id: ids.draftAcceptId }, { origin: "https://evil.example" })).status, 403);
  // Wrong CSRF -> 403.
  assert.equal((await postForm({ csrf: "wrong-token", action: "accept", id: ids.draftAcceptId })).status, 403);
  // Non-owner session is rejected at session verification (401 on POST, 303 sign-in redirect on GET).
  const readerActor = h.shelf.authenticate(h.keys.reader!)!;
  const readerOpened = ui.sessions.open(readerActor);
  assert.equal((await postForm(
    { csrf: readerOpened.session.csrf, action: "accept", id: ids.draftAcceptId },
    { cookie: `${COOKIE}=${readerOpened.id}` },
  )).status, 401);
  assert.equal((await ui.request("/wiki", { headers: { cookie: `${COOKIE}=${readerOpened.id}` } })).status, 303);

  // 3. Open-redirect attempts in `back` are rejected to local /wiki.
  for (const evil of ["https://evil.example/wiki", "//evil.example/wiki", "/\\evil.example/wiki", "/wikievil", "/?tab=review"]) {
    const res = await postForm({ csrf: session.csrf, action: "dismiss", id: "missing-id", back: evil });
    assert.equal(res.status, 303, evil);
    assert.equal(res.headers.get("location"), "/wiki?said=wiki-stale", `open redirect blocked for ${evil}`);
  }

  // 4. Accept suggested draft topic via form POST -> approved & immediately visible to MCP/search/Home!
  const acceptRes = await postForm({
    csrf: session.csrf,
    action: "accept",
    id: ids.draftAcceptId,
    back: "/wiki?view=map",
  });
  assert.equal(acceptRes.status, 303);
  assert.equal(acceptRes.headers.get("location"), "/wiki?view=map&said=wiki-approved");
  const afterAcceptHtml = await get(acceptRes.headers.get("location")!);
  assert.match(afterAcceptHtml, /role="status">Approved for your Wiki\.</);

  // Now visible to MCP shelf_wiki, search entries, and Home highlights!
  const mcpAfterAccept = await h.call("reader", "shelf_wiki", { subject: "Reversible gestures" });
  assert.equal(mcpAfterAccept.out.pages.length, 1);
  assert.equal(mcpAfterAccept.out.sources.length, 2);
  assert.equal(new Wiki(h.shelf).entries(readerActor, "Reversible gestures").length, 1);
  assert.ok(new Wiki(h.shelf).highlights(h.owner).some(x => x.topic === "Reversible gestures"));

  // Re-accepting the same draft ID returns 409 (JSON) and wiki-stale (form).
  const staleAcceptJson = await postJson({ action: "accept", id: ids.draftAcceptId });
  assert.equal(staleAcceptJson.status, 409);
  const staleAcceptForm = await postForm({ csrf: session.csrf, action: "accept", id: ids.draftAcceptId, back: "/wiki" });
  assert.equal(staleAcceptForm.status, 303);
  assert.equal(staleAcceptForm.headers.get("location"), "/wiki?said=wiki-stale");

  // 5. Approve pending link via JSON POST -> visible to MCP shelf_wiki & Home.
  const approveRes = await postJson({ action: "approve", id: ids.pendingLinkId });
  assert.equal(approveRes.status, 200);
  const approveBody = await approveRes.json() as { ok: boolean; action: string; id: string };
  assert.equal(approveBody.ok, true);
  assert.equal(approveBody.action, "approve");
  assert.equal((await h.call("reader", "shelf_wiki", { subject: "sound" })).out.sources.length, 2);

  // CRITICAL: Stale dismiss on an already-approved link MUST return 409 and MUST NOT delete the approved link!
  const staleDismissApproved = await postJson({ action: "dismiss", id: ids.pendingLinkId });
  assert.equal(staleDismissApproved.status, 409);
  assert.equal((await h.call("reader", "shelf_wiki", { subject: "sound" })).out.sources.length, 2, "approved link must remain intact");

  // 6. Dismiss remaining draft topic via form POST -> cleanly removed, never leaks to MCP.
  const dismissRes = await postForm({
    csrf: session.csrf,
    action: "dismiss",
    id: ids.draftDismissId,
    back: "/wiki?view=feed",
  });
  assert.equal(dismissRes.status, 303);
  assert.equal(dismissRes.headers.get("location"), "/wiki?view=feed&said=wiki-dismissed");
  const afterDismissHtml = await get(dismissRes.headers.get("location")!);
  assert.match(afterDismissHtml, /role="status">Suggestion dismissed\.</);
  assert.ok(!afterDismissHtml.includes("Loudness checks"));
  assert.ok(!afterDismissHtml.includes("waiting for review."), "review bar disappears when queue is empty");
  assert.equal((await h.call("reader", "shelf_wiki", { subject: "Loudness checks" })).out.pages.length, 0);

  // Re-dismissing the same ID returns 409 / wiki-stale.
  assert.equal((await postJson({ action: "dismiss", id: ids.draftDismissId })).status, 409);
});

test("APP-227 basePath and hostile XSS escaping in suggested topics and links", async t => {
  const ctx = await buildReviewWiki({ basePath: "/shelf" });
  t.after(ctx.close);
  const { call, ui, session, cookie, ids } = ctx;

  // Submit a draft with XSS payloads in label & reason.
  await call("idx", "shelf_wiki_suggest", {
    kind: "concept",
    label: '<img src=x onerror=alert(1)> & "XSS"',
    links: [
      { source: ids.linkSwipe, reason: '<script>alert("a")</script> first reason' },
      { source: ids.ideaCue, reason: '<svg onload=alert(1)> second reason' },
    ],
  });

  for (const view of ["feed", "map", "time"]) {
    const html = await (await ui.request(`/shelf/wiki?view=${view}`, { headers: { cookie } })).text();
    assert.doesNotMatch(html, /<script>alert|<img src=x|<svg onload/i, `XSS escaped in ${view}`);
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/, `escaped label in ${view}`);
    assert.match(html, /action="\/shelf\/wiki\/review"/, `basePath on form in ${view}`);
  }

  // Open-redirect and wrong-basePath rejection under /shelf.
  const wrongBase = await ui.request("/shelf/wiki/review", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie, origin: "http://localhost" },
    body: new URLSearchParams({ csrf: session.csrf, action: "dismiss", id: "missing", back: "/wiki?view=map" }).toString(),
  });
  assert.equal(wrongBase.status, 303);
  assert.equal(wrongBase.headers.get("location"), "/shelf/wiki?said=wiki-stale");

  const validBase = await ui.request("/shelf/wiki/review", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie, origin: "http://localhost" },
    body: new URLSearchParams({ csrf: session.csrf, action: "dismiss", id: ids.draftDismissId, back: "/shelf/wiki?view=time" }).toString(),
  });
  assert.equal(validBase.status, 303);
  assert.equal(validBase.headers.get("location"), "/shelf/wiki?view=time&said=wiki-dismissed");
});
