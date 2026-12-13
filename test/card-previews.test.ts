// APP-160: clear, safe, meaningful card previews with automatic fallback for every non-video shelf item kind.
// End-to-end synthetic coverage over the real SQLite store and server-rendered shelf views; no network, no external fetches.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { articleSource, saveArticle } from "../src/server/articles.ts";
import { recordCitations } from "../src/server/citations.ts";
import { extractPrototypeSnapshot } from "../src/server/page/typed.ts";
import { card, readTime, type Ctx } from "../src/server/page/views.ts";
import type { ItemLife, ShelfItem, WorkerPage } from "../src/generated/types.ts";
import { png } from "./fixtures/images.ts";
import { typedFixtures } from "./fixtures/typed-pages.ts";
import { harness } from "./server-harness.ts";

const NOW = Date.parse("2026-12-12T20:00:00Z");
const LIFE: ItemLife = { state: "unused", derived: "unused", works: 0, again: false };

function setup() {
  const h = harness({
    shelf: { now: () => new Date(NOW) },
    deps: {
      basePath: "/shelf",
      publicUrl: "https://shelf.example.com/shelf",
      setup: { agentKeyFile: "/nonexistent", storage: "Synthetic test storage", publicUrl: "https://shelf.example.com/shelf" },
      ticketUrl: "https://hive.example.com/app/t/{key}",
    },
  });
  h.keys.worker = h.shelf.mintKey({ name: "worker-key", handle: "builder", scopes: ["shelf:page"] });
  const worker = h.shelf.authenticate(h.keys.worker)!;
  const cookie = `tabor_session=${h.app.page.sessions.open(h.owner).id}`;
  const get = async (path: string) => {
    const res = await h.app.request(`/shelf${path}`, { headers: { cookie } });
    assert.equal(res.status, 200, path);
    return res.text();
  };
  const close = () => { h.app.page.shutdown(); h.shelf.close(); };
  return { ...h, worker, cookie, get, close };
}

function cardHtml(html: string, id: string): string {
  const m = new RegExp(`<article class="card" id="i-${id}"[\\s\\S]*?<\\/article>`).exec(html);
  assert.ok(m, `missing card for ${id}`);
  return m[0];
}

test("APP-160 e2e: every page kind (research, report, edited article, comparison, concept + clip fallback, prototype) gets a clear safe card preview", async () => {
  const h = setup();
  try {
    const media = await h.shelf.uploadMedia({ actor: h.worker, bytes: png(4, 4), contentType: "image/png" });
    const localUrl = `https://shelf.example.com/shelf/m/${media.id}`;

    // 1. Research page with local shelf cover
    const researchLocal = structuredClone(typedFixtures.find((f) => f.type === "research")!) as Extract<WorkerPage, { type: "research" }>;
    researchLocal.title = "Local figure research study";
    researchLocal.body.figures = [{ image: localUrl, caption: "Local synthetic figure." }];
    const researchLocalId = h.shelf.saveTypedPage({ actor: h.worker, page: researchLocal }).id;

    // 2. Research page with remote-only figure (must never fetch remote image on a card)
    const researchRemote = structuredClone(typedFixtures.find((f) => f.type === "research")!) as Extract<WorkerPage, { type: "research" }>;
    researchRemote.title = "Remote figure research study";
    researchRemote.body.figures = [{ image: "https://remote.example.com/blocked.png", caption: "Remote synthetic figure." }];
    const researchRemoteId = h.shelf.saveTypedPage({ actor: h.worker, page: researchRemote }).id;

    // 3. Markdown report (duplicate # Title and Markdown formatting must be cleaned)
    const reportBody = "# Weekly layout audit\n\n## **Key takeaways**\n\n- Keep card heights steady across [all views](https://example.com/views).\n\n" + "Synthetic word ".repeat(240);
    const reportId = h.shelf.savePage({ actor: h.worker, title: "Weekly layout audit", body: reportBody, ticket: "PRV-1" }).id;

    // 4. Edited article over a research page (summary, local cover, reading time) + edited article over a note (coverless fallback)
    const researchArt = structuredClone(typedFixtures.find((f) => f.type === "research")!) as Extract<WorkerPage, { type: "research" }>;
    researchArt.title = "Raw edited study";
    researchArt.body.figures = [{ image: localUrl, caption: "Cover figure." }];
    const researchArtId = h.shelf.saveTypedPage({ actor: h.worker, page: researchArt }).id;
    const resSrc = articleSource(h.shelf, h.owner, researchArtId)!;
    saveArticle(h.shelf, h.owner, researchArtId, resSrc.revision, {
      title: "Clearer shelf previews",
      summary: "Every item kind carries its own scannable preview without contacting remote sites.",
      markdown: "# Clearer shelf previews\n\n" + "Edited prose words for timing. ".repeat(85),
      changes: "Initial edition.",
    });

    const noteArtId = h.shelf.save({ actor: h.owner, text: "# Draft note\n\nLong raw synthetic note body for article compilation." }).item!.id;
    const noteSrc = articleSource(h.shelf, h.owner, noteArtId)!;
    saveArticle(h.shelf, h.owner, noteArtId, noteSrc.revision, {
      title: "Coverless edited article",
      summary: "Text tiles carry summary, attribution and reading time when there is no cover.",
      markdown: "# Coverless edited article\n\n" + "Short readable sentences. ".repeat(140),
      changes: "Initial edition.",
    });

    // 5. Comparison page (verdict + key differences)
    const cmp = structuredClone(typedFixtures.find((f) => f.type === "comparison")!) as Extract<WorkerPage, { type: "comparison" }>;
    const cmpId = h.shelf.saveTypedPage({ actor: h.worker, page: cmp }).id;

    // 6. Concept page with local shelf image, concept with remote image, and concept with clip fallback
    const conceptLocal = structuredClone(typedFixtures.find((f) => f.type === "concept")!) as Extract<WorkerPage, { type: "concept" }>;
    conceptLocal.title = "Concept with local cover";
    conceptLocal.body.figure = { image: localUrl, caption: "Local concept visual." };
    const conceptLocalId = h.shelf.saveTypedPage({ actor: h.worker, page: conceptLocal }).id;

    const conceptRemote = structuredClone(typedFixtures.find((f) => f.type === "concept")!) as Extract<WorkerPage, { type: "concept" }>;
    conceptRemote.title = "Concept with remote image";
    const conceptRemoteId = h.shelf.saveTypedPage({ actor: h.worker, page: conceptRemote }).id;

    const conceptClip = structuredClone(typedFixtures.find((f) => f.type === "concept")!) as Extract<WorkerPage, { type: "concept" }>;
    conceptClip.title = "Concept with motion clip";
    conceptClip.body.figure = { clip: "https://clips.example.com/walkthrough.mp4", caption: "Motion walkthrough clip." };
    const conceptClipId = h.shelf.saveTypedPage({ actor: h.worker, page: conceptClip }).id;

    // 7. Prototype page with rich content + live sandbox entry, and script-only prototype with fallback
    const proto = structuredClone(typedFixtures.find((f) => f.type === "prototype")!) as Extract<WorkerPage, { type: "prototype" }>;
    const protoId = h.shelf.saveTypedPage({ actor: h.worker, page: proto }).id;

    const protoFallback = structuredClone(typedFixtures.find((f) => f.type === "prototype")!) as Extract<WorkerPage, { type: "prototype" }>;
    protoFallback.title = "Script-drawn prototype";
    protoFallback.body.bundle = "<!doctype html><html><body><div id='app'></div><script>document.getElementById('app').textContent='live'</script></body></html>";
    const protoFallbackId = h.shelf.saveTypedPage({ actor: h.worker, page: protoFallback }).id;

    // Cite all of them under project PRV so the project wall renders every page kind end-to-end.
    recordCitations(h.shelf, h.researcher, {
      work: { ticket: "PRV-1" },
      itemIds: [researchLocalId, researchRemoteId, reportId, researchArtId, noteArtId, cmpId, conceptLocalId, conceptRemoteId, conceptClipId, protoId, protoFallbackId],
    });

    const html = await h.get("/?project=PRV");

    // Research (local cover)
    const cResLocal = cardHtml(html, researchLocalId);
    assert.match(cResLocal, new RegExp(`<img src="/shelf/m/${media.id}"`));
    assert.match(cResLocal, /<p class="card-dek">A clear answer at the top helps readers find the decision\.<\/p>/);
    assert.match(cResLocal, /<p class="card-attr">Research by builder · 2 findings · 1 source<\/p>/);

    // Research (remote figure fallback: no remote <img>)
    const cResRemote = cardHtml(html, researchRemoteId);
    assert.doesNotMatch(cResRemote, /<img |remote\.example\.com/);
    assert.match(cResRemote, /preview-research/);
    assert.match(cResRemote, /<span class="pv-kind">Research<\/span><span class="pv-meta">2 findings<\/span>/);
    assert.match(cResRemote, /Research by builder · 1 source/);

    // Markdown report (cleaned Markdown, title once, reading time)
    const cReport = cardHtml(html, reportId);
    assert.match(cReport, /preview-report/);
    assert.match(cReport, /<span class="pv-kind">Report<\/span><span class="pv-meta">3 min read<\/span>/);
    assert.match(cReport, /<span class="q">Key takeaways Keep card heights steady across all views\.<\/span>/);
    assert.doesNotMatch(cReport, /\*\*Key takeaways\*\*|\[all views\]/);
    assert.equal(cReport.split("Weekly layout audit").length - 1, 1, "report title not repeated in preview tile");
    assert.match(cReport, /Report by builder · PRV-1/);

    // Edited article with cover (summary, cover, reading time)
    const cArtCover = cardHtml(html, researchArtId);
    assert.match(cArtCover, new RegExp(`<img src="/shelf/m/${media.id}"`));
    assert.match(cArtCover, /<p class="card-dek">Every item kind carries its own scannable preview without contacting remote sites\.<\/p>/);
    assert.match(cArtCover, /<p class="card-attr">Research by builder<\/p>/);
    assert.match(cArtCover, /<p class="card-meta">Article · 3 min read<\/p>/);

    // Edited article without cover (summary, attribution, reading time)
    const cArtTile = cardHtml(html, noteArtId);
    assert.match(cArtTile, /<span class="pv-kind">Article<\/span><span class="pv-meta">3 min read<\/span>/);
    assert.match(cArtTile, /Text tiles carry summary, attribution and reading time when there is no cover\./);
    assert.match(cArtTile, /Research by you/);

    // Comparison (verdict + key differences)
    const cCmp = cardHtml(html, cmpId);
    assert.match(cCmp, /preview-comparison/);
    assert.match(cCmp, /<span class="pv-kind">Comparison<\/span><span class="pv-meta">2 options<\/span>/);
    assert.match(cCmp, /Winner: <b>Answer first<\/b>/);
    assert.match(cCmp, /Decision found/);
    assert.match(cCmp, /<b>6 of 6<\/b> vs 4 of 6/);
    assert.match(cCmp, /Phone scroll/);
    assert.match(cCmp, /<b>2 screens<\/b> vs 5 screens/);

    // Concept with local cover
    const cConLocal = cardHtml(html, conceptLocalId);
    assert.match(cConLocal, new RegExp(`<img src="/shelf/m/${media.id}"`));
    assert.match(cConLocal, /<p class="card-dek">Show the current step and keep the next action close to the answer\.<\/p>/);
    assert.match(cConLocal, /<p class="card-attr">Concept by builder · 2\/3 steps<\/p>/);

    // Concept with remote image (never fetches external image)
    const cConRemote = cardHtml(html, conceptRemoteId);
    assert.doesNotMatch(cConRemote, /<img |images\.example\.com/);
    assert.match(cConRemote, /preview-concept/);
    assert.match(cConRemote, /<span class="pv-kind">Concept<\/span><span class="pv-meta">2\/3 steps<\/span>/);
    assert.match(cConRemote, /Synthetic concept: the answer stays beside its next step\./);

    // Concept with clip fallback (never mounts remote <video>)
    const cConClip = cardHtml(html, conceptClipId);
    assert.doesNotMatch(cConClip, /<video|src="https:\/\/clips\.example\.com/);
    assert.match(cConClip, /<span class="pv-kind">Concept<\/span><span class="pv-meta">Clip · 2\/3 steps<\/span>/);
    assert.match(cConClip, /pv-clip/);
    assert.match(cConClip, /Motion walkthrough clip\. · clips\.example\.com/);
    assert.match(cConClip, /Open page to watch/);

    // Prototype (safe static visual snapshot + live sandbox entry)
    const cProto = cardHtml(html, protoId);
    assert.doesNotMatch(cProto, /<iframe|<script|onclick=/i, "prototype card never executes or embeds live iframe");
    assert.match(cProto, /preview-proto/);
    assert.match(cProto, /<span class="pv-kind">Prototype<\/span><span class="pv-meta">Static preview<\/span>/);
    assert.match(cProto, /<span class="pv-shot-h">Step 1: read the answer<\/span>/);
    assert.match(cProto, /<span class="pv-shot-p">Sample reading flow<\/span>/);
    assert.match(cProto, /<span class="pv-shot-ctl">Next<\/span>/);
    assert.match(cProto, /Prototype by builder · 2 things to try/);
    const liveHref = new RegExp(`href="(/shelf/p/${protoId}\\?back=[^"]+)"[^>]*>Open live sandbox<\\/a>`).exec(cProto);
    assert.ok(liveHref, "prototype card exposes live sandbox entry link");
    const livePage = await h.get(liveHref[1]!.replace(/^\/shelf/, "").replace(/&amp;/g, "&"));
    assert.match(livePage, /sandbox="allow-scripts"/);

    // Script-only prototype falls back inside snapshot cleanly
    const cProtoFb = cardHtml(html, protoFallbackId);
    assert.doesNotMatch(cProtoFb, /<script|document\.getElementById/);
    assert.match(cProtoFb, /Press Next to advance to the second step\./);
    assert.match(cProtoFb, /Open live sandbox/);
  } finally {
    h.close();
  }
});

test("APP-160 e2e: links (with/without picture, description, saver note, bare) and short/long notes show excerpt and attribution; videoOf unchanged", async () => {
  const h = setup();
  try {
    const linkDesc = h.shelf.save({ actor: h.owner, url: "https://guides.example.com/grid-layout" }).item!;
    h.shelf.setEnrichment(linkDesc.id, { state: "done", title: "Grid layout notes", description: "Consistent column rhythm keeps mixed walls legible.", classifiers: { type: "article", topics: ["design"], source: "guides.example.com", why: "Synthetic." } });

    const linkNote = h.shelf.save({ actor: h.researcher, url: "https://tools.example.com/palette", note: "Useful contrast palette reference for dark mode." }).item!;
    h.shelf.review({ actor: h.owner, ids: [linkNote.id], action: "keep" });

    const linkBare = h.shelf.save({ actor: h.owner, url: "https://bare.example.com/item-9" }).item!;

    const longNote = h.shelf.save({ actor: h.researcher, text: "# Spacing scale\n\nUse 4px increments across tiles and metadata rows." }).item!;
    h.shelf.review({ actor: h.owner, ids: [longNote.id], action: "keep" });

    const shortNote = h.shelf.save({ actor: h.researcher, text: "Check focus ring contrast." }).item!;
    h.shelf.review({ actor: h.owner, ids: [shortNote.id], action: "keep" });

    const shortWithSaverNote = h.shelf.save({ actor: h.owner, text: "Check tab order.", note: "Especially on mobile sheets." }).item!;

    const html = await h.get("/?view=all&state=kept");

    const cDesc = cardHtml(html, linkDesc.id);
    assert.match(cDesc, /Consistent column rhythm keeps mixed walls legible\./);
    assert.match(cDesc, /<span class="src">guides\.example\.com<\/span>/);

    const cNote = cardHtml(html, linkNote.id);
    assert.match(cNote, /Useful contrast palette reference for dark mode\./);
    assert.match(cNote, /<span class="src">tools\.example\.com<\/span>/);

    const cBare = cardHtml(html, linkBare.id);
    assert.match(cBare, /<span class="pic-none host"[^>]*><span class="q">bare\.example\.com<\/span><span class="src">Link<\/span><\/span>/);

    const cLong = cardHtml(html, longNote.id);
    assert.match(cLong, /Use 4px increments across tiles and metadata rows\./);
    assert.match(cLong, /By researcher ·/);

    const cShort = cardHtml(html, shortNote.id);
    assert.match(cShort, /researcher&#39;s note/);

    const cShortMeta = cardHtml(html, shortWithSaverNote.id);
    assert.match(cShortMeta, /Especially on mobile sheets\./);
    assert.match(cShortMeta, /Your note ·/);

    // Direct card() checks for picture-bearing links, short notes with picture, and untouched videoOf cards.
    const c: Ctx = {
      base: "/shelf", csrf: "t", now: NOW, owner: "owner", back: "/shelf/", q: {},
      rail: { counts: { suggested: 0, kept: 3, tossed: 0 }, boards: [], projects: [] },
      ticketHref: () => null, agents: [],
    };
    const baseItem: ShelfItem = {
      id: "01JPRV00000000000000000001", kind: "link", state: "kept", visibility: "shared",
      savers: [{ by: "researcher", at: "2026-12-12T10:00:00Z", for: [] }],
      enrichment: { state: "done" }, tags: [], createdAt: "2026-12-12T10:00:00Z", updatedAt: "2026-12-12T10:00:00Z",
    };
    const picLink = card(c, {
      ...baseItem, url: "https://media.example.com/post/1", title: "Illustrated guide",
      description: "Visual notes on density.", classifiers: { type: "article", topics: ["design"], source: "media.example.com", why: "Synthetic." },
      picture: { id: "p1", url: "/f/p1.png", mime: "image/png", bytes: 10 } as NonNullable<ShelfItem["picture"]>,
    }, LIFE);
    assert.match(picLink, /<img src="\/shelf\/f\/p1\.png"/);
    assert.match(picLink, /<p class="card-dek">Visual notes on density\.<\/p>/);
    assert.match(picLink, /<p class="card-attr">media\.example\.com · Article<\/p>/);

    const picShortNote = card(c, {
      ...baseItem, id: "01JPRV00000000000000000002", kind: "idea", text: "Quick sketch",
      picture: { id: "p2", url: "/f/p2.png", mime: "image/png", bytes: 10 } as NonNullable<ShelfItem["picture"]>,
    }, LIFE);
    assert.match(picShortNote, /<p class="card-attr">researcher&#39;s note<\/p>/);

    // videoOf branch stays untouched
    const vidCard = card(c, {
      ...baseItem, id: "01JPRV00000000000000000003", url: "https://video.example.com/v/1", title: "Motion reel",
      description: "Ignored on video card",
      files: [{ id: "v1", url: "/f/v1.mp4", mime: "video/mp4", bytes: 100, added_by: "researcher", added_at: "2026-12-12T10:00:00Z" }] as NonNullable<ShelfItem["files"]>,
    }, LIFE);
    assert.match(vidCard, /<div class="pic" data-media="video"><video preload="none"/);
    assert.match(vidCard, /data-play/);
    assert.doesNotMatch(vidCard, /<p class="card-dek">/);
  } finally {
    h.close();
  }
});

test("APP-160 safety: hostile prototype bundles never execute, leak attributes, contact remote hosts, or backtrack", async () => {
  const h = setup();
  try {
    const media = await h.shelf.uploadMedia({ actor: h.worker, bytes: png(2, 2), contentType: "image/png" });
    const localUrl = `https://shelf.example.com/shelf/m/${media.id}`;
    const hostile = structuredClone(typedFixtures.find((f) => f.type === "prototype")!) as Extract<WorkerPage, { type: "prototype" }>;
    hostile.title = "Hostile prototype check";
    hostile.body.bundle = `<!doctype html><html><head><style>${"/* pad */".repeat(15_000)}body{background:url(https://evil.example/bg.png)}</style></head><body>`
      + `<script>alert("xss")</script>`
      + `<img src="https://evil.example/pixel.png">`
      + `<img src="${localUrl}">`
      + `<h1><img src=x onerror=alert(1)>Safe &amp; &quot;escaped&quot; heading</h1>`
      + `<p>&lt;script&gt;literal&lt;/script&gt; visible copy.</p>`
      + `<button onclick="steal()">Run <svg onload=alert(2)></svg>action</button>`
      + `<iframe src="https://evil.example/frame"></iframe>`
      + `</body></html>`;
    const id = h.shelf.saveTypedPage({ actor: h.worker, page: hostile }).id;
    recordCitations(h.shelf, h.researcher, { work: { ticket: "SEC-1" }, itemIds: [id] });

    const html = await h.get("/?project=SEC");
    const c = cardHtml(html, id);
    assert.doesNotMatch(c, /<script>alert|onerror=|onclick=|onload=|<iframe|evil\.example/i);
    assert.match(c, new RegExp(`<img class="pv-proto-img" src="/shelf/m/${media.id}"`));
    assert.match(c, /Safe &amp; &quot;escaped&quot; heading/);
    assert.match(c, /&lt;script&gt;literal&lt;\/script&gt; visible copy\./);
    assert.match(c, /<span class="pv-shot-ctl">Run action<\/span>/);

    // Direct unit check for extractPrototypeSnapshot with unclosed tags / missing closers.
    const snap = extractPrototypeSnapshot("<script>evil()<p>hidden<style>x<h1>ok", []);
    assert.deepEqual(snap, { lines: [], controls: [] });
  } finally {
    h.close();
  }
});

test("APP-160 performance: page previews load in one batched query (no N+1) and zero queries when no pages are shown", async () => {
  const h = setup();
  try {
    const ids: string[] = [];
    for (const fixture of typedFixtures) {
      ids.push(h.shelf.saveTypedPage({ actor: h.worker, page: structuredClone(fixture) }).id);
    }
    ids.push(h.shelf.savePage({ actor: h.worker, title: "Batch report", body: "# Batch report\n\nBody text." }).id);
    recordCitations(h.shelf, h.researcher, { work: { ticket: "BAT-1" }, itemIds: ids });
    h.shelf.save({ actor: h.owner, url: "https://only-links.example.com/a" });

    let previewQueries = 0;
    const origPrepare = h.shelf.db.prepare.bind(h.shelf.db);
    (h.shelf.db as unknown as { prepare: typeof origPrepare }).prepare = ((sql: string) => {
      if (sql.includes("LEFT JOIN page_bundles")) previewQueries++;
      return origPrepare(sql);
    }) as typeof origPrepare;

    await h.get("/?project=BAT");
    assert.equal(previewQueries, 1, "all 5 pages loaded in a single batched preview query");
  } finally {
    h.close();
  }

  // Separate shelf with no pages anywhere (neither cards nor rail covers): 0 preview queries.
  const linksOnly = setup();
  try {
    linksOnly.shelf.save({ actor: linksOnly.owner, url: "https://only-links.example.com/a" });
    let queries = 0;
    const origPrepare = linksOnly.shelf.db.prepare.bind(linksOnly.shelf.db);
    (linksOnly.shelf.db as unknown as { prepare: typeof origPrepare }).prepare = ((sql: string) => {
      if (sql.includes("LEFT JOIN page_bundles")) queries++;
      return origPrepare(sql);
    }) as typeof origPrepare;
    await linksOnly.get("/?view=all&state=kept");
    assert.equal(queries, 0, "no preview query when no pages appear in the view");
  } finally {
    linksOnly.close();
  }
});

test("APP-160 helpers and CSS: readTime scales cleanly and shelf.css stays token-based with no remote URLs", () => {
  assert.equal(readTime("short note"), "1 min read");
  assert.equal(readTime("word ".repeat(450)), "3 min read");
  const css = readFileSync(new URL("../src/server/page/assets/shelf.css", import.meta.url), "utf8");
  assert.match(css, /\.pv-proto-shot \{/);
  assert.match(css, /\.pv-verdict \{/);
  assert.match(css, /\.pv-clip \{/);
  assert.doesNotMatch(css, /@import|https?:\/\//i);
});
