// APP-159: bounded batched queries for Library.rail, AgentsReader.waiting/handles, and board paths.
// Verifies SQL query-count and audit-write budgets on synthetic datasets alongside visibility, audit intent, sort and counts.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Topic } from "../src/generated/types.ts";
import { vocabulary } from "../src/generated/contract.ts";
import { listUses, migrateCitations, recordCitations } from "../src/server/citations.ts";
import { AgentsReader, isWaiting } from "../src/server/page/agents.ts";
import { createPage } from "../src/server/page/index.ts";
import { Library } from "../src/server/page/library.ts";
import { ItemFiles } from "../src/store/files.ts";
import { Shelf, ShelfError, ulid, type Actor } from "../src/store/index.ts";
import { png } from "./fixtures/images.ts";
import { typedFixtures } from "./fixtures/typed-pages.ts";
import { fakeEmbedder, makeShelf, pageClient } from "./helpers.ts";

const T0 = Date.parse("2026-12-10T18:00:00Z");
const TOPICS: readonly Topic[] = vocabulary.topics.slice(0, 6).map((t) => t.slug as Topic);

interface SyntheticScale {
  items: number;
  boards: number;
  agents: number;
  citations: number;
  handoffs: number;
}

async function seedSynthetic(scale: SyntheticScale) {
  const dir = mkdtempSync(join(tmpdir(), "tab159-synth-"));
  let tick = T0;
  const fx = makeShelf({ embedder: fakeEmbedder(), now: () => new Date(tick) });
  migrateCitations(fx.shelf.db);
  const files = new ItemFiles(fx.shelf, { localDir: join(dir, "files"), spoolDir: join(dir, "spool"), caps: { daily: 500 } });

  const janitorKey = fx.shelf.mintKey({ name: "janitor", handle: "janitor", scopes: ["shelf:read", "shelf:curate"] });
  const janitor = fx.shelf.authenticate(janitorKey)!;
  const pageOnlyKey = fx.shelf.mintKey({ name: "page-only", handle: "pager", scopes: ["shelf:page"] });
  const pageOnly = fx.shelf.authenticate(pageOnlyKey)!;

  const agentActors: Actor[] = [fx.researcher, fx.writer];
  for (let i = 2; i < scale.agents; i++) {
    const k = fx.shelf.mintKey({ name: `agent-${i}`, handle: `agent-${i}`, scopes: ["shelf:read", "shelf:write"] });
    agentActors.push(fx.shelf.authenticate(k)!);
  }

  const itemIds: string[] = [];
  const privateIds: string[] = [];
  const tossedIds: string[] = [];
  const suggestedIds: string[] = [];
  const visualIds = new Set<string>();

  for (let i = 0; i < scale.items; i++) {
    tick += 1000;
    const saver = i % 3 === 0 ? fx.owner : agentActors[i % agentActors.length]!;
    const saved = fx.shelf.save({
      actor: saver,
      url: `https://example.com/synth/${i}`,
      note: `Synthetic note ${i}`,
      ...(i % 11 === 0 ? { for: [agentActors[(i + 1) % agentActors.length]!.handle] } : {}),
    });
    const id = saved.item!.id;
    itemIds.push(id);
    const t1 = TOPICS[i % TOPICS.length]!;
    const t2 = TOPICS[(i + 2) % TOPICS.length]!;
    fx.shelf.setEnrichment(id, {
      state: "done",
      title: `Synthetic item ${i}`,
      description: `Description for synthetic item ${i}.`,
      classifiers: { type: "article", topics: t1 === t2 ? [t1] : [t1, t2], source: "example.com", why: "Synthetic." },
      model: "fake",
    });
    if (i % 10 === 0) {
      // Attach a real synthetic PNG file so coversOf visual-first ordering is exercised.
      const body = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(png(2, 2)); c.close(); } });
      await files.attach(fx.owner, id, body);
      visualIds.add(id);
    } else if (i % 10 === 5) {
      // Also exercise link preview pictures (item_pictures state='done').
      const fid = ulid(tick);
      fx.shelf.db.prepare("INSERT INTO item_files (id, item_id, r2_key, mime, bytes, sha256, added_by, added_at) VALUES (?, ?, ?, 'image/png', 64, ?, 'owner', ?)")
        .run(fid, id, `synth/${fid}.png`, "0".repeat(64), new Date(tick).toISOString());
      fx.shelf.db.prepare("INSERT INTO item_pictures (item_id, state, source_url, file_id, at) VALUES (?, 'done', 'https://example.com/pic.png', ?, ?)")
        .run(id, fid, new Date(tick).toISOString());
      visualIds.add(id);
    }
    if (i % 9 === 1) {
      fx.shelf.setVisibility({ actor: fx.owner, id, visibility: "private" });
      privateIds.push(id);
    } else if (i % 13 === 2) {
      fx.shelf.review({ actor: fx.owner, ids: [id], action: "toss" });
      tossedIds.push(id);
    } else if (saved.item!.state === "suggested") {
      if (i % 4 !== 0) fx.shelf.review({ actor: fx.owner, ids: [id], action: "keep" });
      else suggestedIds.push(id);
    }
  }

  // Add one referenced research page and one page-only report to test page visibility & board filing.
  tick += 1000;
  const refPage = fx.shelf.saveTypedPage({ actor: fx.researcher, page: typedFixtures[0]! });
  fx.shelf.setPageReference({ actor: fx.researcher, id: refPage.id, enabled: true });
  tick += 1000;
  const ownPage = fx.shelf.savePage({ actor: pageOnly, title: "Private pager report", body: "Synthetic page body." });

  // Build boards: board 0 holds many items (for board wall testing), last board is restricted to researcher.
  const proposedBoards: Array<{ name: string; intention: string; itemIds: string[] }> = [];
  for (let b = 0; b < scale.boards; b++) {
    const members: string[] = [];
    for (let i = 0; i < itemIds.length; i++) {
      if (b === 0 ? i % 2 === 0 : i % scale.boards === b) members.push(itemIds[i]!);
    }
    if (b === 0) members.push(refPage.id);
    proposedBoards.push({ name: `Board ${String(b).padStart(2, "0")}`, intention: `Synthetic intention ${b}.`, itemIds: members });
  }
  const prop = fx.shelf.proposeBoardSet({ actor: fx.owner, boards: proposedBoards }).proposal;
  const approved = fx.shelf.approveProposal({ actor: fx.owner, id: prop.id });
  const restrictedBoard = approved.boards.at(-1)!;
  fx.shelf.setBoardAccess({ actor: fx.owner, board: restrictedBoard.id, mode: "restricted", handles: ["researcher"] });

  // Citations across multiple synthetic projects.
  const projectKeys = ["ALP", "BET", "GAM", "DEL", "EPS", "ZET"];
  for (let c = 0; c < scale.citations; c++) {
    tick += 1000;
    const targetId = c === 0 ? refPage.id : itemIds[c % itemIds.length]!;
    const proj = projectKeys[c % projectKeys.length]!;
    const by = c % 5 === 0 ? fx.owner : agentActors[c % agentActors.length]!;
    recordCitations(fx.shelf, by, { work: { ticket: `${proj}-${(c % 15) + 1}` }, itemIds: [targetId], again: c % 7 === 0 }, () => new Date(tick));
  }

  // Handoffs across agents + owner, with a mix of waiting, picked-up, used, and private targets.
  for (let h = 0; h < scale.handoffs; h++) {
    tick += 1000;
    const itemId = itemIds[(h * 3) % itemIds.length]!;
    const to = h % 12 === 0 ? fx.owner : agentActors[h % agentActors.length]!;
    const from = to.handle === fx.owner.handle ? fx.researcher : fx.owner;
    if (from.handle !== to.handle) {
      try {
        fx.shelf.tag({ actor: from, id: itemId, handles: [to.handle], note: `Synthetic handoff ${h}` });
      } catch {
        // Ignore if non-owner can't tag a private/tossed item.
      }
      if (h % 3 === 0) {
        tick += 500;
        fx.shelf.pickUp({ actor: to, id: itemId, via: "get" });
      }
    }
  }

  const close = () => {
    fx.shelf.close();
    rmSync(dir, { recursive: true, force: true });
  };

  return {
    ...fx, janitor, pageOnly, agentActors, itemIds, privateIds, tossedIds, suggestedIds, visualIds,
    refPageId: refPage.id, ownPageId: ownPage.id, boards: approved.boards, bigBoard: approved.boards[0]!, restrictedBoard,
    now: () => tick, close,
  };
}

/** Counts SQL executions and audit rows added during a synchronous or async callback. */
async function countSql<T>(shelf: Shelf, fn: () => T | Promise<T>): Promise<{ result: T; sqlExecs: number; auditWrites: number }> {
  const db = shelf.db as unknown as { prepare: (sql: string) => Record<string, unknown> };
  const origPrepare = db.prepare.bind(db);
  const auditCount = () => Number((origPrepare("SELECT COUNT(*) AS n FROM audit").get as () => { n: number })().n);
  const beforeAudit = auditCount();
  let sqlExecs = 0;
  db.prepare = (sql: string) => {
    const stmt = origPrepare(sql);
    for (const method of ["all", "get", "run"] as const) {
      const orig = (stmt[method] as (...args: unknown[]) => unknown).bind(stmt);
      stmt[method] = (...args: unknown[]) => {
        sqlExecs++;
        return orig(...args);
      };
    }
    return stmt;
  };
  try {
    const result = await fn();
    db.prepare = origPrepare;
    return { result, sqlExecs, auditWrites: auditCount() - beforeAudit };
  } finally {
    db.prepare = origPrepare;
  }
}

test("APP-159 performance budget: rail, waiting/handles, board wall and HTTP renders stay bounded as data scales", async () => {
  const small = await seedSynthetic({ items: 60, boards: 4, agents: 4, citations: 30, handoffs: 25 });
  const large = await seedSynthetic({ items: 300, boards: 12, agents: 8, citations: 180, handoffs: 120 });
  try {
    const runBreakdown = async (fx: Awaited<ReturnType<typeof seedSynthetic>>) => {
      const lib = new Library(fx.shelf, fx.owner);
      const agents = new AgentsReader(fx.shelf, fx.owner, fx.now(), lib);
      const rail = await countSql(fx.shelf, () => lib.rail());
      const waiting = await countSql(fx.shelf, () => agents.waiting());
      const handlesAgain = await countSql(fx.shelf, () => agents.handles());
      const board = await countSql(fx.shelf, () => lib.board({ kind: "board", board: fx.bigBoard.id, show: "all", topic: "" }));
      const openHandoffs = await countSql(fx.shelf, () => agents.handoffsForItem(fx.itemIds[0]!));
      return { rail, waiting, handlesAgain, board, openHandoffs };
    };

    const s = await runBreakdown(small);
    const l = await runBreakdown(large);

    // Strict bounded query and audit budgets on the 300-item / 12-board / 180-citation / 120-handoff synthetic shelf.
    assert.ok(l.rail.sqlExecs <= 65, `rail sqlExecs=${l.rail.sqlExecs}`);
    assert.ok(l.rail.auditWrites <= 7, `rail auditWrites=${l.rail.auditWrites}`);
    assert.ok(l.waiting.sqlExecs <= 25, `waiting sqlExecs=${l.waiting.sqlExecs}`);
    assert.ok(l.waiting.auditWrites <= 2, `waiting auditWrites=${l.waiting.auditWrites}`);
    assert.equal(l.handlesAgain.sqlExecs, 0, "handles() is cached after waiting()");
    assert.equal(l.handlesAgain.auditWrites, 0, "cached handles() writes no audit row");
    assert.ok(l.board.sqlExecs <= 25, `board sqlExecs=${l.board.sqlExecs}`);
    assert.ok(l.board.auditWrites <= 2, `board auditWrites=${l.board.auditWrites}`);
    assert.ok(l.openHandoffs.sqlExecs <= 10, `handoffsForItem sqlExecs=${l.openHandoffs.sqlExecs}`);

    // Scale invariance: 5x more items, 3x more boards, 6x more citations, ~5x more handoffs should not scale SQL linearly.
    assert.ok(l.rail.sqlExecs <= s.rail.sqlExecs + 10, `rail grew too much: small=${s.rail.sqlExecs}, large=${l.rail.sqlExecs}`);
    assert.ok(l.waiting.sqlExecs <= s.waiting.sqlExecs + 8, `waiting grew too much: small=${s.waiting.sqlExecs}, large=${l.waiting.sqlExecs}`);
    assert.ok(l.board.sqlExecs <= s.board.sqlExecs + 6, `board grew too much: small=${s.board.sqlExecs}, large=${l.board.sqlExecs}`);

    // Full HTTP board and board+item renders stay bounded too.
    const app = createPage({ shelf: large.shelf, now: large.now, timers: false, log: () => {} });
    try {
      const pc = pageClient(app, large.keys.owner!);
      const sess = await pc.session();
      const boardReq = await countSql(large.shelf, async () => {
        const res = await pc.req(`/?board=${large.bigBoard.id}`, { cookie: sess.cookie });
        assert.equal(res.status, 200);
        return res.text();
      });
      const itemReq = await countSql(large.shelf, async () => {
        const res = await pc.req(`/?board=${large.bigBoard.id}&item=${large.itemIds[0]}`, { cookie: sess.cookie });
        assert.equal(res.status, 200);
        return res.text();
      });
      const boardPath = "/?board=" + large.bigBoard.id;
      const panel = (suffix: string) => countSql(large.shelf, async () => {
        const res = await pc.req(boardPath + suffix, { cookie: sess.cookie, headers: { "X-Tabor-Panel": "1" } });
        assert.equal(res.status, 200);
        return res.text();
      });
      const detail = (s: string) => s.match(/<aside class="side detail".*?<\/aside>/s)?.[0];
      const link = await panel("&item=" + large.itemIds[0]);
      assert.ok(detail(link.result));
      assert.equal(detail(link.result), detail(itemReq.result));
      assert.ok(link.result.length < itemReq.result.length / 5);
      assert.ok(link.sqlExecs < 80, `open panel sqlExecs=${link.sqlExecs}`);
      const pageSuffix = "&item=" + large.refPageId;
      const research = await panel(pageSuffix);
      assert.ok(detail(research.result));
      assert.equal(detail(research.result), detail(await (await pc.req(boardPath + pageSuffix, { cookie: sess.cookie })).text()));
      const close = await panel("");
      assert.ok(close.result.length < 1024);
      assert.ok(close.sqlExecs < 15, `close panel sqlExecs=${close.sqlExecs}`);
      assert.throws(() => large.shelf.boardChoices(large.researcher), ShelfError);
      assert.ok(boardReq.sqlExecs <= 120, `GET /?board sqlExecs=${boardReq.sqlExecs}`);
      assert.ok(boardReq.auditWrites <= 10, `GET /?board auditWrites=${boardReq.auditWrites}`);
      assert.ok(itemReq.sqlExecs <= 140, `GET /?board&item sqlExecs=${itemReq.sqlExecs}`);
      assert.ok(itemReq.auditWrites <= 12, `GET /?board&item auditWrites=${itemReq.auditWrites}`);
    } finally {
      app.shutdown();
    }
  } finally {
    small.close();
    large.close();
  }
});

test("APP-159 verification: batched paths preserve visibility, sort, counts and audit intent", async () => {
  const fx = await seedSynthetic({ items: 90, boards: 5, agents: 5, citations: 50, handoffs: 40 });
  try {
    // 1. Rail counts, board summaries, covers, topics and projects match direct store reads.
    const lib = new Library(fx.shelf, fx.owner);
    const rail = lib.rail();
    assert.equal(rail.counts.suggested, fx.shelf.recent({ actor: fx.owner, state: ["suggested"], limit: 1 }).total);
    assert.equal(rail.counts.kept, fx.shelf.recent({ actor: fx.owner, state: ["kept"], limit: 1 }).total);
    assert.equal(rail.counts.tossed, fx.shelf.recent({ actor: fx.owner, state: ["tossed"], limit: 1 }).total);

    const directBoards = fx.shelf.listBoards({ actor: fx.owner });
    assert.deepEqual(rail.boards.map((b) => [b.board.id, b.board.itemCount]), directBoards.map((b) => [b.id, b.itemCount]));
    for (const summary of rail.boards) {
      const sample = fx.shelf.boardItems({ actor: fx.owner, board: summary.board.id, limit: 24 });
      const suggested = fx.shelf.boardItems({ actor: fx.owner, board: summary.board.id, state: ["suggested"], limit: 1 });
      assert.equal(summary.newCount, suggested.total, summary.board.name);
      const visual = (i: { picture?: unknown; files?: Array<{ mime: string }> }) => !!i.picture || (i.files ?? []).some((f) => f.mime.startsWith("image/"));
      const expectedCovers = [...sample.items.filter(visual), ...sample.items.filter((i) => !visual(i))].slice(0, 3).map((i) => i.id);
      assert.deepEqual(summary.covers.map((c) => c.id), expectedCovers, `covers order for ${summary.board.name}`);
      const topicMap = new Map<string, number>();
      for (const it of sample.items) for (const t of it.classifiers?.topics ?? []) topicMap.set(t, (topicMap.get(t) ?? 0) + 1);
      const expectedTopics = [...topicMap].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 3).map(([t]) => t);
      assert.deepEqual(summary.topics, expectedTopics, `topics order for ${summary.board.name}`);
    }

    // 2. AgentsReader.waiting(), handles(), and handoffsForItem() match full handoffs().
    const agentsA = new AgentsReader(fx.shelf, fx.owner, fx.now(), lib);
    const fastWaiting = agentsA.waiting();
    const fastHandles = agentsA.handles();
    const sampleHandoffId = fx.shelf.handoffs({ actor: fx.owner })[0]!.itemId;
    const fastForItem = agentsA.handoffsForItem(sampleHandoffId);

    const agentsB = new AgentsReader(fx.shelf, fx.owner, fx.now(), new Library(fx.shelf, fx.owner));
    const fullHandoffs = agentsB.handoffs();
    const expectedWaiting = new Map<string, number>();
    for (const h of fullHandoffs) if (isWaiting(h)) expectedWaiting.set(h.to, (expectedWaiting.get(h.to) ?? 0) + 1);
    assert.deepEqual([...fastWaiting.entries()].sort(), [...expectedWaiting.entries()].sort());
    assert.deepEqual(fastHandles, agentsB.handles());
    assert.deepEqual(fastForItem, fullHandoffs.filter((h) => h.itemId === sampleHandoffId));

    // 3. Board wall order, counts and total match boardItems/recent.
    const wall = lib.board({ kind: "board", board: fx.bigBoard.id, show: "all", topic: "" });
    assert.equal(wall.total, fx.bigBoard.itemCount);
    assert.equal(wall.counts.all, wall.items.length);
    assert.equal(wall.counts.new + wall.counts.again + wall.counts.unused + wall.counts.done, wall.counts.all);
    // In show=all, suggested items come before non-suggested items.
    const firstNonSuggested = wall.items.findIndex((i) => i.state !== "suggested");
    if (firstNonSuggested !== -1) {
      assert.ok(wall.items.slice(firstNonSuggested).every((i) => i.state !== "suggested"));
    }

    // 4. Non-owner visibility: private, tossed, and restricted boards never leak through any batched method.
    const hiddenSet = new Set([...fx.privateIds, ...fx.tossedIds]);
    const allProbeIds = [...fx.itemIds, fx.refPageId, fx.ownPageId];
    for (const actor of [fx.writer, fx.reader]) {
      const got = fx.shelf.getMany({ actor, ids: allProbeIds });
      const vis = fx.shelf.visibleIdsFor({ actor, ids: allProbeIds });
      const visual = fx.shelf.visualItemIds({ actor, ids: allProbeIds });
      for (const hId of hiddenSet) {
        assert.ok(!got.has(hId), `getMany leaked ${hId}`);
        assert.ok(!vis.has(hId), `visibleIdsFor leaked ${hId}`);
        assert.ok(!visual.has(hId), `visualItemIds leaked ${hId}`);
      }
      assert.deepEqual([...got.keys()].sort(), [...vis].sort(), "getMany and visibleIdsFor agree");
      const summaries = fx.shelf.boardSummaries({ actor });
      assert.ok(!summaries.some((s) => s.board.id === fx.restrictedBoard.id), "restricted board hidden from unnamed agent");
      for (const s of summaries) {
        assert.ok(s.covers.every((c) => !hiddenSet.has(c.id)), "no hidden cover in boardSummaries");
      }
      const sc = fx.shelf.stateCounts({ actor });
      assert.equal(sc.tossed, 0, "non-owner never sees tossed count");
      assert.equal(sc.kept, fx.shelf.recent({ actor, state: ["kept"], limit: 1 }).total);
      assert.equal(sc.suggested, fx.shelf.recent({ actor, state: ["suggested"], limit: 1 }).total);
      assert.throws(() => fx.shelf.boardWall({ actor, board: fx.restrictedBoard.id }), (e: unknown) => e instanceof ShelfError && e.code === "not-found");
      assert.ok(!fx.shelf.boardItemIds({ actor, boardIds: [fx.restrictedBoard.id] }).has(fx.restrictedBoard.id));
      for (const u of listUses(fx.shelf, actor)) assert.ok(!hiddenSet.has(u.itemId), "listUses leaked hidden item");
    }
    // Named handle (researcher) sees the restricted board, still never hidden items.
    assert.ok(fx.shelf.boardSummaries({ actor: fx.researcher }).some((s) => s.board.id === fx.restrictedBoard.id));
    assert.ok(fx.shelf.boardWall({ actor: fx.researcher, board: fx.restrictedBoard.id }).items.every((i) => !hiddenSet.has(i.id)));

    // 5. Page-only key sees only its own page through getMany/visibleIdsFor and is refused shelf-wide reads.
    assert.deepEqual([...fx.shelf.visibleIdsFor({ actor: fx.pageOnly, ids: allProbeIds })], [fx.ownPageId]);
    assert.deepEqual([...fx.shelf.getMany({ actor: fx.pageOnly, ids: allProbeIds }).keys()], [fx.ownPageId]);
    for (const fn of [
      () => fx.shelf.stateCounts({ actor: fx.pageOnly }),
      () => fx.shelf.boardSummaries({ actor: fx.pageOnly }),
      () => fx.shelf.boardWall({ actor: fx.pageOnly, board: fx.bigBoard.id }),
      () => fx.shelf.boardItemIds({ actor: fx.pageOnly, boardIds: [fx.bigBoard.id] }),
      () => fx.shelf.visualItemIds({ actor: fx.pageOnly, ids: fx.itemIds.slice(0, 5) }),
    ]) {
      assert.throws(fn, (e: unknown) => e instanceof ShelfError && e.code === "forbidden");
    }

    // 6. Audit intent: each batched call records one audit row with op, key_name, ok, and never arguments/content.
    const beforeAudit = Number((fx.shelf.db.prepare("SELECT COUNT(*) AS n FROM audit").get() as { n: number }).n);
    fx.shelf.stateCounts({ actor: fx.researcher });
    fx.shelf.boardSummaries({ actor: fx.researcher });
    fx.shelf.boardWall({ actor: fx.researcher, board: fx.bigBoard.id, limit: 20 });
    fx.shelf.visibleIdsFor({ actor: fx.researcher, ids: fx.itemIds.slice(0, 5) });
    fx.shelf.getMany({ actor: fx.researcher, ids: fx.itemIds.slice(0, 5) });
    const rows = fx.shelf.db.prepare("SELECT op, key_name, item_id, ok FROM audit ORDER BY seq").all().slice(beforeAudit) as Array<Record<string, unknown>>;
    assert.deepEqual(rows.map((r) => [r.op, r.key_name, r.item_id, r.ok]), [
      ["counts", "researcher", null, 1],
      ["boards.summaries", "researcher", null, 1],
      ["board.items", "researcher", null, 1],
      ["ids.visible", "researcher", null, 1],
      ["get.many", "researcher", null, 1],
    ]);
  } finally {
    fx.close();
  }
});

test("Home loads only visible citation groups and preserves the full Trail's first five events", () => {
  let tick = T0;
  const fx = makeShelf({ now: () => new Date(tick) });
  try {
    migrateCitations(fx.shelf.db);
    const ids = Array.from({ length: 9 }, (_, i) => fx.shelf.save({ actor: fx.owner, url: "https://example.com/event/" + i }).item!.id);
    for (const [i, id] of ids.entries()) {
      tick += 1000;
      recordCitations(fx.shelf, fx.owner, { work: { ticket: "APP-" + (i === 0 ? 9 : i + 1) }, itemIds: [id] }, () => new Date(tick));
    }
    const full = new Library(fx.shelf, fx.owner).trail(7, tick);
    const preview = new Library(fx.shelf, fx.owner);
    const getMany = preview.getMany.bind(preview);
    const loaded: string[] = [];
    preview.getMany = ids => { loaded.push(...ids); return getMany(ids); };
    assert.deepEqual(preview.trail(7, tick, "", 5), full.slice(0, 5));
    assert.deepEqual(loaded, [ids[8], ids[0], ids[7], ids[6], ids[5], ids[4]]);
  } finally {
    fx.shelf.close();
  }
});
