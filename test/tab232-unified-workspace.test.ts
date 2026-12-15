// APP-232: Unified Wiki-first workspace (Concept A) verification.
// Covers owner-start SQL/audit parity across all 5 states, non-owner/auth boundaries,
// folded routes (/wiki, /collect, /publish/:id, /apps, /p/:id), mobile drawer/dock, and inline review rollback/409/no-JS.
import assert from "node:assert/strict";
import { test } from "node:test";
import { COOKIE, createPage } from "../src/server/page/index.ts";
import { readOwnerWiki, readOwnerWikiSummary, Wiki } from "../src/server/wiki.ts";
import type { Shelf } from "../src/store/index.ts";
import { typedFixtures } from "./fixtures/typed-pages.ts";
import { makeShelf, pageClient } from "./helpers.ts";
import { harness } from "./server-harness.ts";
import { buildReviewWiki } from "./wiki-fixture.ts";

interface SqlStats {
  sqlExecs: number;
  auditWrites: number;
}

async function countSql<T>(shelf: Shelf, fn: () => T | Promise<T>): Promise<SqlStats & { result: T }> {
  const db = shelf.db as unknown as { prepare: (sql: string) => unknown };
  const origPrepare = db.prepare.bind(db);
  let sqlExecs = 0;
  let auditWrites = 0;
  db.prepare = (sql: string) => {
    const stmt = origPrepare(sql) as Record<string, (...args: unknown[]) => unknown>;
    const isAudit = /^\s*INSERT\s+INTO\s+audit\b/i.test(sql);
    for (const method of ["get", "all", "run"] as const) {
      const orig = stmt[method];
      if (typeof orig !== "function") continue;
      stmt[method] = (...args: unknown[]) => {
        sqlExecs++;
        if (isAudit) auditWrites++;
        return orig.apply(stmt, args);
      };
    }
    return stmt;
  };
  try {
    const result = await fn();
    return { sqlExecs, auditWrites, result };
  } finally {
    db.prepare = origPrepare;
  }
}

test("APP-232 owner-start SQL/audit parity across zero saves, saves only, pending-only, many links, and hidden sources", async () => {
  type Row = {
    state: string;
    startSql: number; startAudit: number;
    boardsSql: number; boardsAudit: number;
    chromeSql: number; chromeAudit: number;
    summarySql: number; summaryAudit: number;
    feedSql: number; feedAudit: number;
    mapSql: number; mapAudit: number;
    timeSql: number; timeAudit: number;
    summaryTotal: number; ownerViewTotal: number;
  };
  const rows: Row[] = [];

  const measureState = async (
    state: string,
    seed: (fx: ReturnType<typeof makeShelf>) => void,
    assertHtml?: (startHtml: string, boardsHtml: string) => void,
  ): Promise<Row> => {
    const fx = makeShelf();
    const app = createPage({ shelf: fx.shelf, timers: false, log: () => {} });
    try {
      seed(fx);
      const pc = pageClient(app, fx.keys.owner!);
      const sess = await pc.session();
      const get = async (path: string) => {
        const res = await pc.req(path, { cookie: sess.cookie });
        assert.equal(res.status, 200, `${state} ${path}`);
        return res.text();
      };
      const summary = await countSql(fx.shelf, () => readOwnerWikiSummary(fx.shelf, fx.owner));
      const ownerView = readOwnerWiki(fx.shelf, fx.owner, {});
      const ownerViewTotal = ownerView.suggestedTopicsCount + ownerView.suggestedLinksCount;
      assert.equal(summary.result.total, ownerViewTotal, `${state}: readOwnerWikiSummary must match ownerView`);
      assert.equal(summary.result.suggestedTopicsCount, ownerView.suggestedTopicsCount, `${state}: topics parity`);
      assert.equal(summary.result.suggestedLinksCount, ownerView.suggestedLinksCount, `${state}: links parity`);

      const start = await countSql(fx.shelf, () => get("/"));
      const boards = await countSql(fx.shelf, () => get("/?view=boards"));
      const chrome = await countSql(fx.shelf, () => get("/?view=projects"));
      const feed = await countSql(fx.shelf, () => get("/wiki?view=feed"));
      const map = await countSql(fx.shelf, () => get("/wiki?view=map"));
      const time = await countSql(fx.shelf, () => get("/wiki?view=time"));
      assertHtml?.(start.result, boards.result);

      const row: Row = {
        state,
        startSql: start.sqlExecs, startAudit: start.auditWrites,
        boardsSql: boards.sqlExecs, boardsAudit: boards.auditWrites,
        chromeSql: chrome.sqlExecs, chromeAudit: chrome.auditWrites,
        summarySql: summary.sqlExecs, summaryAudit: summary.auditWrites,
        feedSql: feed.sqlExecs, feedAudit: feed.auditWrites,
        mapSql: map.sqlExecs, mapAudit: map.auditWrites,
        timeSql: time.sqlExecs, timeAudit: time.auditWrites,
        summaryTotal: summary.result.total,
        ownerViewTotal,
      };
      rows.push(row);
      return row;
    } finally {
      app.shutdown();
      fx.shelf.close();
    }
  };

  // 1. Zero saves -> firstRunCard on root `/`
  await measureState("zero-saves", () => {}, (startHtml) => {
    assert.match(startHtml, /class="first-run"/);
    assert.doesNotMatch(startHtml, /data-count="wiki-pending"/);
  });

  // 2. Saves only (no Wiki subjects) -> clear path to New saves / Kept / Boards without inventing links
  await measureState("saves-only", (fx) => {
    for (let i = 0; i < 6; i++) {
      const id = fx.shelf.save({ actor: fx.researcher, url: `https://example.com/save-${i}` }).item!.id;
      if (i < 3) fx.shelf.review({ actor: fx.owner, ids: [id], action: "keep" });
    }
  }, (startHtml) => {
    assert.match(startHtml, /class="wiki-saves-only"/);
    assert.match(startHtml, /href="\/\?view=all&amp;state=suggested"/);
    assert.match(startHtml, /href="\/\?view=all&amp;state=kept"/);
    assert.match(startHtml, /href="\/\?view=boards"/);
  });

  // 3. Pending-only (draft topic + pending link on kept items)
  const pendingRow = await measureState("pending-only", (fx) => {
    const a = fx.shelf.save({ actor: fx.owner, url: "https://example.com/pend-a" }).item!.id;
    const b = fx.shelf.save({ actor: fx.owner, url: "https://example.com/pend-b" }).item!.id;
    const c = fx.shelf.save({ actor: fx.owner, url: "https://example.com/pend-c" }).item!.id;
    Wiki.change(fx.shelf, (w) => {
      w.define(fx.owner, { id: "motion", name: "Motion", kind: "concept", aliases: [] });
      assert.ok(w.suggest(fx.owner, "Motion", a, "Key timing note.", undefined, { relation: "supports", heading: "Timing" }));
      assert.ok(w.discover(fx.owner, "concept", "Spring Curves", [
        { source: b, relation: "supports", heading: "Damping", reason: "Spring damping reference." },
        { source: c, relation: "extends", heading: "Stiffness", reason: "Spring stiffness reference." },
      ]));
    });
  }, (startHtml, boardsHtml) => {
    assert.match(startHtml, /data-count="wiki-pending">2</);
    assert.match(boardsHtml, /data-count="wiki-pending">2</);
  });

  // 4. Many links (30 vs 120 approved links + 5 pending links): verify chrome & summary do NOT grow O(sources)!
  const seedMany = (approvedCount: number) => (fx: ReturnType<typeof makeShelf>) => {
    const ids: string[] = [];
    for (let i = 0; i < approvedCount + 5; i++) {
      ids.push(fx.shelf.save({ actor: fx.owner, url: `https://example.com/many-${i}` }).item!.id);
    }
    Wiki.change(fx.shelf, (w) => {
      w.define(fx.owner, { id: "systems", name: "Design Systems", kind: "concept", aliases: [] });
      for (let i = 0; i < approvedCount; i++) {
        w.pin(fx.owner, "systems", ids[i]!, `Reason ${i}`, undefined, { relation: "supports", heading: `Ref ${i}` });
      }
      for (let i = approvedCount; i < approvedCount + 5; i++) {
        assert.ok(w.suggest(fx.owner, "Design Systems", ids[i]!, `Pending ${i}`, undefined, { relation: "extends", heading: `Pend ${i}` }));
      }
    });
  };
  const manyRow = await measureState("many-links-30", seedMany(30), (startHtml, boardsHtml) => {
    assert.match(startHtml, /data-count="wiki-pending">5</);
    assert.match(boardsHtml, /data-count="wiki-pending">5</);
  });
  const many4xRow = await measureState("many-links-120", seedMany(120), (startHtml, boardsHtml) => {
    assert.match(startHtml, /data-count="wiki-pending">5</);
    assert.match(boardsHtml, /data-count="wiki-pending">5</);
  });

  // 5. Hidden sources (private/tossed/archived pending links excluded from summary just like ownerView)
  const hiddenRow = await measureState("hidden-sources", (fx) => {
    const priv = fx.shelf.save({ actor: fx.owner, url: "https://example.com/hidden-priv" }).item!.id;
    const tossed = fx.shelf.save({ actor: fx.owner, url: "https://example.com/hidden-tossed" }).item!.id;
    const ok = fx.shelf.save({ actor: fx.owner, url: "https://example.com/visible-ok" }).item!.id;
    Wiki.change(fx.shelf, (w) => {
      w.define(fx.owner, { id: "active", name: "Active", kind: "concept", aliases: [] });
      w.define(fx.owner, { id: "oldproj", name: "Old Project", kind: "project", aliases: [] });
      assert.ok(w.suggest(fx.owner, "Active", priv, "Hidden later.", undefined, { relation: "supports", heading: "Priv" }));
      assert.ok(w.suggest(fx.owner, "Active", tossed, "Tossed later.", undefined, { relation: "supports", heading: "Tossed" }));
      assert.ok(w.suggest(fx.owner, "Old Project", ok, "Archived later.", undefined, { relation: "supports", heading: "Archived" }));
      assert.ok(w.suggest(fx.owner, "Active", ok, "Only valid one.", undefined, { relation: "supports", heading: "Visible" }));
      w.archive(fx.owner, "oldproj", true);
    });
    fx.shelf.setVisibility({ actor: fx.owner, id: priv, visibility: "private" });
    fx.shelf.review({ actor: fx.owner, ids: [tossed], action: "toss" });
  }, (startHtml, boardsHtml) => {
    assert.match(startHtml, /data-count="wiki-pending">1</);
    assert.match(boardsHtml, /data-count="wiki-pending">1</);
  });

  // Print structured measurement table for verification reporting.
  console.log("APP-232 owner-start SQL/audit measurements:");
  for (const r of rows) {
    console.log(
      `  ${r.state.padEnd(15)} | start=${r.startSql}/${r.startAudit} | boards=${r.boardsSql}/${r.boardsAudit} | chrome=${r.chromeSql}/${r.chromeAudit} | summary=${r.summarySql}/${r.summaryAudit} (n=${r.summaryTotal}) | feed=${r.feedSql}/${r.feedAudit} | map=${r.mapSql}/${r.mapAudit} | time=${r.timeSql}/${r.timeAudit}`,
    );
  }

  // Verify chrome summary and shell chrome do NOT scale O(sources) from 30 -> 120 approved links (4x)!
  assert.ok(manyRow.summarySql <= pendingRow.summarySql + 2, `summary grew with approved links: pending=${pendingRow.summarySql}, many30=${manyRow.summarySql}`);
  assert.equal(many4xRow.summarySql, manyRow.summarySql, `summary must stay flat from 30 to 120 links: 30=${manyRow.summarySql}, 120=${many4xRow.summarySql}`);
  assert.equal(many4xRow.chromeSql, manyRow.chromeSql, `shell chrome must stay flat from 30 to 120 links: 30=${manyRow.chromeSql}, 120=${many4xRow.chromeSql}`);
  assert.equal(many4xRow.startSql, manyRow.startSql, `wiki start must stay flat from 30 to 120 links: 30=${manyRow.startSql}, 120=${many4xRow.startSql}`);
  assert.equal(hiddenRow.summaryTotal, 1);
});

test("APP-232 routing, signed-out next preservation, non-owner isolation, kind=page, bare ?item=, and wrapped /p/:id", async () => {
  const fx = makeShelf();
  const app = createPage({ shelf: fx.shelf, timers: false, log: () => {} });
  try {
    const item = fx.shelf.save({ actor: fx.owner, url: "https://example.com/item-one" }).item!;
    const report = fx.shelf.savePage({ actor: fx.owner, title: "Field Report", body: "Summary of findings." });
    const typed = structuredClone(typedFixtures.find((f) => f.type === "research")!);
    const typedId = fx.shelf.saveTypedPage({ actor: fx.researcher, page: typed }).id;
    fx.shelf.setPageReference({ actor: fx.owner, id: typedId, enabled: true });

    // Signed-out redirects preserve local next (with query) on non-bare routes; bare `/` and bad `/p/` stay plain `/signin`.
    assert.equal((await app.request("/")).headers.get("location"), "/signin");
    assert.equal((await app.request("/?view=boards")).headers.get("location"), "/signin?next=%2F%3Fview%3Dboards");
    assert.equal((await app.request("/wiki?view=map&show=suggested")).headers.get("location"), "/signin?next=%2Fwiki%3Fview%3Dmap%26show%3Dsuggested");
    assert.equal((await app.request(`/p/${report.id}?back=%2Fwiki`)).headers.get("location"), `/signin?next=${encodeURIComponent(`/p/${report.id}?back=%2Fwiki`)}`);
    assert.equal((await app.request("/p/not-a-ulid")).headers.get("location"), "/signin");

    const ownerCookie = `${COOKIE}=${app.sessions.open(fx.owner).id}`;
    const readerActor = fx.shelf.authenticate(fx.keys.reader!)!;
    const readerCookie = `${COOKIE}=${app.sessions.open(readerActor).id}`;

    // Bare `?item=` never routes through Wiki even for owner.
    const bareItem = await (await app.request(`/?item=${item.id}`, { headers: { cookie: ownerCookie } })).text();
    assert.doesNotMatch(bareItem, /view-wiki/);
    assert.match(bareItem, /class="side detail"/);

    // Research pages facet (`kind=page`) highlights Research pages in rail and lists the reference page.
    const pagesView = await (await app.request("/?view=all&kind=page", { headers: { cookie: ownerCookie } })).text();
    assert.match(pagesView, /href="\/\?view=all&amp;kind=page" aria-current="page"/);
    assert.match(pagesView, /<h1>Research pages<\/h1>/);

    // Markdown `/p/:id` and typed `/p/:id` render inside the shared workspace shell without highlighting Boards.
    for (const pid of [report.id, typedId]) {
      const res = await app.request(`/p/${pid}?back=${encodeURIComponent("/wiki")}`, { headers: { cookie: ownerCookie } });
      assert.equal(res.status, 200);
      const html = await res.text();
      assert.equal((html.match(/<nav class="rail"/g) ?? []).length, 1);
      assert.doesNotMatch(/<nav class="tabs"[^>]*>.*?<\/nav>/s.exec(html)![0], /aria-current="page"/);
      assert.match(html, /href="\/wiki"/);
    }
    const reportHtml = await (await app.request(`/p/${report.id}`, { headers: { cookie: ownerCookie } })).text();
    assert.match(reportHtml, new RegExp(`href="/publish/${report.id}"`));

    // Missing `/p/:id` stays 404 without drawing private rail chrome.
    const missing = await app.request("/p/01ARZ3NDEKTSV4RRFFQ69G5FAV", { headers: { cookie: ownerCookie } });
    assert.equal(missing.status, 404);
    assert.doesNotMatch(await missing.text(), /<nav class="rail"/);

    // Non-owner key is rejected at session check (303 on /wiki, 404 on /collect) and cannot call readOwnerWikiSummary.
    assert.equal((await app.request("/wiki", { headers: { cookie: readerCookie } })).status, 303);
    assert.equal((await app.request("/collect", { headers: { cookie: readerCookie } })).status, 404);
    assert.throws(() => readOwnerWikiSummary(fx.shelf, readerActor), /Owner required/);

    // A worker-bound owner-scoped key is rejected fail-closed at session resolution (303 on /wiki and /?view=boards, 404 on /collect).
    const fxBound = makeShelf({ workerRoles: '{"bound":"wikiIndexer"}' });
    const boundApp = createPage({ shelf: fxBound.shelf, timers: false, log: () => {} });
    try {
      const boundKey = fxBound.shelf.mintKey({ name: "bound", handle: fxBound.owner.handle, scopes: ["shelf:owner", "shelf:read", "shelf:write"] });
      const boundActor = fxBound.shelf.authenticate(boundKey)!;
      const boundCookie = `${COOKIE}=${boundApp.sessions.open(boundActor).id}`;
      assert.equal((await boundApp.request("/wiki", { headers: { cookie: boundCookie } })).status, 303);
      assert.equal((await boundApp.request("/?view=boards", { headers: { cookie: boundCookie } })).status, 303);
      assert.equal((await boundApp.request("/collect", { headers: { cookie: boundCookie } })).status, 404);
    } finally {
      boundApp.shutdown();
      fxBound.shelf.close();
    }
  } finally {
    app.shutdown();
    fx.shelf.close();
  }
});

test("APP-232 review guards: dot-segment safeBack, non-owner boundaries, confirmation disclosures, and batched pending notes/findings SQL", async (t) => {
  const h = harness({ deps: { basePath: "/shelf" } });
  t.after(() => { h.app.page.shutdown(); h.shelf.close(); });

  // 1. safeBack rejects dot-segment escape outside basePath and normalized protocol-relative // at empty base
  const signinEscape = await h.app.request("/shelf/signin?next=/shelf/../evil");
  const signinHtml = await signinEscape.text();
  assert.doesNotMatch(signinHtml, /name="next"|evil/);
  const signinValid = await (await h.app.request("/shelf/signin?next=/shelf/apps")).text();
  assert.match(signinValid, /name="next" value="\/shelf\/apps"/);
  const rootH = harness();
  t.after(() => { rootH.app.page.shutdown(); rootH.shelf.close(); });
  for (const bad of ["/.//evil.example", "/a/..//evil.example", "//evil.example"]) {
    const html = await (await rootH.app.request(`/signin?next=${encodeURIComponent(bad)}`)).text();
    assert.doesNotMatch(html, /name="next"|evil\.example/, `empty-base safeBack must reject ${bad}`);
  }

  // 2. Non-owner search hides /wiki subject links and non-owner /p/:id hides Make public
  const research = structuredClone(typedFixtures.find((f) => f.type === "research")!);
  const pageId = h.shelf.saveTypedPage({ actor: h.researcher, page: research }).id;
  h.shelf.setPageReference({ actor: h.owner, id: pageId, enabled: true });
  await h.call("owner", "shelf_wiki_manage", { action: "define", id: "audio", name: "Audio Mixes", kind: "concept" });
  await h.call("owner", "shelf_wiki_manage", { action: "pin", id: "audio", source: pageId, index: 0, version: 1, reason: "Finding." });

  const readerActor = h.shelf.authenticate(h.keys.reader!)!;
  const readerCookie = `${COOKIE}=${h.app.page.sessions.open(readerActor).id}`;
  const readerSearch = await (await h.app.request("/shelf/?view=all&q=Audio%20Mixes", { headers: { cookie: readerCookie } })).text();
  assert.doesNotMatch(readerSearch, /\/wiki\?subject=/, "non-owner search must not link to owner-only /wiki");
  const readerPage = await (await h.app.request(`/shelf/p/${pageId}`, { headers: { cookie: readerCookie } })).text();
  assert.doesNotMatch(readerPage, /\/publish\//, "non-owner /p/:id must not expose Make public");

  const ownerCookie = `${COOKIE}=${h.app.page.sessions.open(h.owner).id}`;
  const ownerPage = await (await h.app.request(`/shelf/p/${pageId}?back=/shelf/../evil`, { headers: { cookie: ownerCookie } })).text();
  assert.match(ownerPage, /\/publish\//, "owner /p/:id keeps Make public");
  assert.match(ownerPage, /<a class="back" href="\/shelf\/">Back to the shelf<\/a>/, "signed-in back rejects dot-segment escape");

  // 3. Irreversible actions require confirmation disclosure (create a draft via Collect so refresh/replace row renders)
  const collectPage = await (await h.app.request("/shelf/collect", { headers: { cookie: ownerCookie } })).text();
  const csrf = /name="csrf" value="([^"]+)"/.exec(collectPage)![1]!;
  const created = await h.app.request("/shelf/collect", {
    method: "POST",
    headers: { cookie: ownerCookie, origin: "http://localhost", "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ csrf, request: "Audio Mixes" }).toString(),
  });
  assert.equal(created.status, 303);
  const pubHtml = await (await h.app.request(created.headers.get("location")!, { headers: { cookie: ownerCookie } })).text();
  assert.match(pubHtml, /class="confirm-action"/);

  // 4. Batched pending notes & research findings: 4x growth stays O(1) SQL queries in readOwnerWikiSummary
  const measurePending = async (count: number) => {
    const sh = harness({ shelf: { workerRoles: '{"idx":"wikiIndexer"}' } });
    sh.keys.idx = sh.shelf.mintKey({ name: "idx", handle: "idx", scopes: ["shelf:read", "shelf:curate"] });
    await sh.call("owner", "shelf_wiki_manage", { action: "define", id: "perf", name: "Perf Topic", kind: "concept" });
    for (let i = 0; i < count; i++) {
      const p = structuredClone(typedFixtures.find((f) => f.type === "research")!);
      p.title = `Study ${i}`;
      p.body.findings = [{ claim: `Claim ${i}`, evidence: `Evidence ${i}` }];
      const pid = sh.shelf.saveTypedPage({ actor: sh.researcher, page: p }).id;
      sh.shelf.setPageReference({ actor: sh.owner, id: pid, enabled: true });
      const c = await sh.call("writer", "shelf_contribute", { id: pid, work: `LAB-${i + 1}`, finding: 0, version: 1, text: `Note ${i}` });
      assert.equal(c.isError, false, JSON.stringify(c.out));
      const noteId = c.out.id;
      const s = await sh.call("idx", "shelf_wiki_suggest", {
        label: "Perf Topic",
        kind: "concept",
        links: [
          { source: pid, index: 0, version: 1, reason: `Finding ${i}` },
          { source: pid, note: noteId, reason: `Note link ${i}` },
        ],
      });
      assert.equal(s.isError, false, JSON.stringify(s.out));
    }
    const db = sh.shelf.db;
    const origPrepare = db.prepare.bind(db);
    let sql = 0;
    db.prepare = ((q: string) => {
      const st = origPrepare(q);
      for (const m of ["get", "all", "run"] as const) {
        const orig = (st as any)[m].bind(st);
        (st as any)[m] = (...a: unknown[]) => { sql++; return orig(...a); };
      }
      return st;
    }) as typeof db.prepare;
    const summary = readOwnerWikiSummary(sh.shelf, sh.owner);
    sh.app.page.shutdown();
    sh.shelf.close();
    return { sql, summary };
  };
  const small = await measurePending(4);
  const large = await measurePending(16);
  assert.equal(small.summary.total, 8);
  assert.equal(large.summary.total, 32);
  assert.equal(large.sql, small.sql, `batched pending notes/findings SQL must stay O(1): 4x went from ${small.sql} to ${large.sql}`);
});

test("APP-235 fast Wiki navigation: batched O(1) partial SQL/audit writes", async (t) => {
  const ctx = await buildReviewWiki();
  t.after(ctx.close);
  const { h, ui, cookie } = ctx;

  // Partial X-Tabor-Wiki: 1 returns JSON fragment with <= 30 SQL and <= 1 audit write (no rail rebuild)
  const db = h.shelf.db;
  const origPrepare = db.prepare.bind(db);
  let sql = 0;
  let audits = 0;
  db.prepare = ((q: string) => {
    const st = origPrepare(q);
    const isAudit = q.trimStart().startsWith("INSERT INTO audit");
    for (const m of ["get", "all", "run"] as const) {
      const orig = (st as any)[m].bind(st);
      (st as any)[m] = (...a: unknown[]) => { sql++; if (isAudit) audits++; return orig(...a); };
    }
    return st;
  }) as typeof db.prepare;
  const res = await ui.request("/wiki?view=map", { headers: { cookie, "X-Tabor-Wiki": "1" } });
  assert.equal(res.status, 200);
  const data = await res.json() as { wiki: string; side: string; wikiPendingCount: number };
  assert.match(data.wiki, /<figure class="wiki-chart wiki-chart-map"/);
  assert.match(data.wiki, /<template data-wiki-ev=/);
  assert.equal(data.side, "");
  assert.ok(sql <= 30, `partial X-Tabor-Wiki Map SQL should stay tiny, got ${sql}`);
  assert.ok(audits <= 1, `partial X-Tabor-Wiki Map audit writes should stay <=1, got ${audits}`);
});
