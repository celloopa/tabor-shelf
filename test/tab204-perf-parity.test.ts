// APP-204: the page's faster read paths answer exactly what the slower ones did. The trail reads its window's saves in
// one store read (newest) instead of pages of 50, and Home's five-event preview stops once its runs are whole; the
// rail asks which of a project's items have a picture a slice at a time; the agent views read every handoff before
// the rail's waiting counts. Each is checked against the earlier algorithm, kept here as the reference, on synthetic
// data with private, tossed and board-restricted items, picked-up, used and waiting handoffs, and an empty shelf.
import assert from "node:assert/strict";
import test from "node:test";
import type { ShelfItem } from "../src/generated/types.ts";
import { listUses, migrateCitations, recordCitations, type UseRow } from "../src/server/citations.ts";
import { AgentsReader, isWaiting } from "../src/server/page/agents.ts";
import { createPage } from "../src/server/page/index.ts";
import { Library, type TrailEvent, type TrailOnly } from "../src/server/page/library.ts";
import { ulid, type Actor, type Shelf } from "../src/store/index.ts";
import { typedFixtures } from "./fixtures/typed-pages.ts";
import { fakeEmbedder, makeShelf, pageClient } from "./helpers.ts";

const T0 = Date.parse("2026-12-01T18:00:00Z");
const MIN = 60_000;

// ------------------------------------------------------------------ the earlier algorithms, as the reference

/** The trail as it was read before APP-204: pages of 50 through recent with `until`, up to 200 saves. */
function legacyTrail(shelf: Shelf, actor: Actor, uses: UseRow[], days: number, now: number, only: TrailOnly = "", limit = Infinity): TrailEvent[] {
  const cutoff = new Date(now - days * 86_400_000).toISOString();
  const useSets = new Map<TrailEvent, Set<string>>();
  const allEvents: TrailEvent[] = [];

  if (only === "" || only === "save") {
    const paged: ShelfItem[] = [];
    const idsSeen = new Set<string>();
    let cursor: string | undefined;
    while (paged.length < 200) {
      const batch = shelf.recent({ actor, since: cutoff, limit: 50, ...(cursor ? { until: cursor } : {}) });
      const added = batch.items.filter((row) => !idsSeen.has(row.id));
      added.forEach((row) => { idsSeen.add(row.id); paged.push(row); });
      if (!added.length || batch.items.length < 50) break;
      const tail = batch.items.at(-1)!;
      cursor = tail.reference?.at ?? tail.createdAt;
    }
    const citedSet = new Set(uses.map((row) => row.itemId));
    const saveRuns: TrailEvent[] = [];
    for (const entry of paged.slice(0, 200)) {
      const origin = entry.reference ?? entry.savers[0]!;
      const prev = saveRuns.at(-1);
      const prevItem = prev?.items.at(-1);
      const withinHour = prev && prevItem && prev.by === origin.by
        && Date.parse(prevItem.reference?.at ?? prevItem.savers[0]!.at) - Date.parse(origin.at) <= 60 * MIN;
      const target = withinHour ? prev : (() => {
        const next: TrailEvent = { kind: "save", at: origin.at, by: origin.by, items: [], forHandles: [] };
        saveRuns.push(next);
        return next;
      })();
      target.items.push(entry);
      for (const h of entry.savers[0]!.for) if (!target.forHandles!.includes(h)) target.forHandles!.push(h);
    }
    for (const run of saveRuns) run.usedSince = run.items.reduce((n, row) => n + (citedSet.has(row.id) ? 1 : 0), 0);
    allEvents.push(...saveRuns);
  }

  if (only === "" || only === "use") {
    const byWork = new Map<string, TrailEvent>();
    for (const row of uses) {
      if (row.at < cutoff) continue;
      const k = [row.ticket ?? "", row.url ?? "", row.by].join("|");
      const ev = byWork.get(k) ?? (() => {
        const created: TrailEvent = { kind: "use", at: row.at, by: row.by, work: { ticket: row.ticket, url: row.url }, items: [] };
        byWork.set(k, created);
        useSets.set(created, new Set());
        return created;
      })();
      useSets.get(ev)!.add(row.itemId);
    }
    allEvents.push(...byWork.values());
  }

  if (only === "" || only === "janitor") {
    for (const prop of shelf.listProposals({ actor, limit: 20 })) {
      const boardCount = prop.boards.length;
      if (prop.createdAt >= cutoff) {
        allEvents.push({ kind: "janitor", at: prop.createdAt, by: prop.createdBy, items: [], janitor: { op: "proposed", version: prop.version, boards: boardCount } });
      }
      if (prop.decided && prop.decided.at >= cutoff && (prop.state === "approved" || prop.state === "rejected")) {
        allEvents.push({ kind: "janitor", at: prop.decided.at, by: prop.decided.by, items: [], janitor: { op: prop.state, version: prop.version, boards: boardCount } });
      }
    }
  }

  const sliced = allEvents.sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit);
  for (const ev of sliced) {
    const set = useSets.get(ev);
    if (!set) continue;
    const ids = [...set];
    const resolved = ids.length ? shelf.getMany({ actor, ids }) : new Map<string, ShelfItem>();
    for (const id of ids) { const found = resolved.get(id); if (found) ev.items.push(found); }
  }
  return sliced;
}

/** The rail's projects as they were built before APP-204: one picture check over every item any project cited. */
function legacyProjects(shelf: Shelf, actor: Actor, uses: UseRow[]) {
  const grouped = new Map<string, { itemIds: Set<string>; ticketIds: Set<string> }>();
  for (const row of uses) {
    if (!row.project) continue;
    const bucket = grouped.get(row.project) ?? { itemIds: new Set(), ticketIds: new Set() };
    bucket.itemIds.add(row.itemId);
    bucket.ticketIds.add(row.ticket!);
    grouped.set(row.project, bucket);
  }
  const uniqueIds = [...new Set([...grouped.values()].flatMap((g) => [...g.itemIds]))];
  const withPicture = uniqueIds.length ? shelf.visualItemIds({ actor, ids: uniqueIds }) : new Set<string>();
  return [...grouped.entries()].map(([key, g]) => {
    const ordered = [...g.itemIds];
    const topThree = [...ordered.filter((id) => withPicture.has(id)), ...ordered.filter((id) => !withPicture.has(id))].slice(0, 3);
    const hydrated = shelf.getMany({ actor, ids: topThree });
    return { key, items: g.itemIds.size, works: g.ticketIds.size, covers: topThree.map((id) => hydrated.get(id)).filter((i): i is ShelfItem => !!i) };
  }).sort((a, b) => b.items - a.items || a.key.localeCompare(b.key));
}

// ------------------------------------------------------------------ a synthetic shelf with every edge the paths meet

function seed() {
  const clock = { t: T0 };
  const fx = makeShelf({ embedder: fakeEmbedder(), now: () => new Date(clock.t) });
  migrateCitations(fx.shelf.db);
  const { shelf, owner, researcher, writer } = fx;
  const at = (ms: number) => { clock.t = ms; };
  let n = 0;
  const save = (who: Actor, extra: Record<string, unknown> = {}) => {
    const id = shelf.save({ actor: who, url: `https://example.com/tab204/${n++}`, note: `Synthetic ${n}`, ...extra }).item!.id;
    return id;
  };
  const picture = (id: string) => {
    const fid = ulid(clock.t);
    shelf.db.prepare("INSERT INTO item_files (id, item_id, r2_key, mime, bytes, sha256, added_by, added_at) VALUES (?, ?, ?, 'image/png', 64, ?, 'owner', ?)")
      .run(fid, id, `synthetic/${fid}.png`, "0".repeat(64), new Date(clock.t).toISOString());
    shelf.db.prepare("INSERT INTO item_pictures (item_id, state, source_url, file_id, at) VALUES (?, 'done', 'https://example.com/pic.png', ?, ?)")
      .run(id, fid, new Date(clock.t).toISOString());
  };

  // Oldest: 150 saves inside the 30-day window by rotating savers (each its own run), so the window holds over 200.
  at(T0);
  const rotating: string[] = [];
  const savers = [owner, researcher, writer];
  for (let i = 0; i < 150; i++) { at(clock.t + 2 * 60 * MIN); rotating.push(save(savers[i % 3]!, i % 7 === 0 ? { for: ["writer"] } : {})); }
  // Edge items: private, tossed, suggested and kept.
  const priv = rotating[140]!;
  shelf.setVisibility({ actor: owner, id: priv, visibility: "private" });
  const tossed = rotating[141]!;
  shelf.review({ actor: owner, ids: [tossed], action: "toss" });
  shelf.review({ actor: owner, ids: rotating.filter((_, i) => i % 3 === 1 && i % 2 === 0), action: "keep" });
// Shared package documentation.
  at(clock.t + 3 * 60 * MIN);
  const longRun: string[] = [];
  for (let i = 0; i < 70; i++) { at(clock.t + 30_000); longRun.push(save(researcher, i === 10 ? { for: ["writer"] } : {})); }
  // A board set, its last board restricted to researcher, and a referenced research page in the window.
  at(clock.t + 10 * MIN);
  const proposal = shelf.proposeBoardSet({ actor: owner, boards: [
    { name: "Open", intention: "Synthetic open board.", itemIds: [...rotating.slice(0, 40), ...longRun.slice(0, 20)] },
    { name: "Researcher only", intention: "Synthetic restricted board.", itemIds: [...rotating.slice(40, 80), ...longRun.slice(20, 40)] },
  ] }).proposal;
  at(clock.t + MIN);
  const approved = shelf.approveProposal({ actor: owner, id: proposal.id });
  shelf.setBoardAccess({ actor: owner, board: approved.boards[1]!.id, mode: "restricted", handles: ["researcher"] });
  at(clock.t + MIN);
  const study = shelf.saveTypedPage({ actor: researcher, page: typedFixtures[0]! });
  shelf.setPageReference({ actor: researcher, id: study.id, enabled: true });
  // Newest: three single saves by different savers.
  const newest: string[] = [];
  for (const who of [writer, owner, researcher]) { at(clock.t + 90 * MIN); newest.push(save(who)); }

  // Pictures: the three oldest-cited items of project BIG, one early item of EARLY, none in NONE.
  const big = [...rotating.slice(0, 80)];
  for (const id of big.slice(0, 3)) picture(id);
  picture(rotating[100]!);
  // Citations: BIG cites 80 items oldest first (so its pictures sit past the first slice), EARLY and NONE fewer.
  const cite = (who: Actor, ticket: string, ids: string[]) => { at(clock.t + MIN); recordCitations(shelf, who, { work: { ticket }, itemIds: ids }, () => new Date(clock.t)); };
  for (const id of big) cite(id === priv || id === tossed ? owner : researcher, "BIG-1", [id]);
  cite(writer, "EARLY-1", [rotating[100]!, rotating[101]!, rotating[102]!, rotating[103]!]);
  cite(researcher, "EARLY-2", [rotating[104]!]);
  cite(owner, "NONE-1", rotating.slice(110, 120));
  cite(researcher, "APP-9", [study.id, longRun[5]!]);

  // Handoffs: waiting (shared), to a private and a tossed item (not readable by researcher), picked up, used, to writer.
  at(clock.t + MIN);
  const shared = newest[1]!;
  shelf.tag({ actor: owner, id: shared, handles: ["researcher"], note: "Waiting" });
  shelf.tag({ actor: owner, id: priv, handles: ["researcher"], note: "Private" });
  shelf.tag({ actor: owner, id: tossed, handles: ["researcher"], note: "Tossed" });
  shelf.tag({ actor: owner, id: longRun[0]!, handles: ["researcher", "writer"], note: "Two" });
  at(clock.t + MIN);
  shelf.pickUp({ actor: researcher, id: longRun[0]!, via: "get" });
  shelf.tag({ actor: owner, id: rotating[120]!, handles: ["writer"], note: "Used" });
  at(clock.t + MIN);
  recordCitations(shelf, writer, { work: { ticket: "USE-1" }, itemIds: [rotating[120]!] }, () => new Date(clock.t));
  at(clock.t + MIN);
  shelf.tag({ actor: owner, id: rotating[130]!, handles: ["writer"], note: "Waiting for writer" });
  at(clock.t + 5 * MIN);
  return { ...fx, clock, priv, tossed, shared, rotating, longRun, newest, study };
}

const shape = (events: TrailEvent[]) => events.map((e) => ({ ...e, items: e.items }));

test("trail: one read of the window matches pages of 50, for every filter, window and preview size", () => {
  const fx = seed();
  const now = fx.clock.t;
  const uses = listUses(fx.shelf, fx.owner);
  for (const days of [7, 30] as const) {
    for (const only of ["", "save", "use", "janitor"] as const) {
      for (const limit of [1, 2, 3, 4, 5, 6, 12, Infinity]) {
        const lib = new Library(fx.shelf, fx.owner);
        assert.deepEqual(shape(lib.trail(days, now, only, limit)), shape(legacyTrail(fx.shelf, fx.owner, uses, days, now, only, limit)), `days ${days} only "${only}" limit ${limit}`);
      }
    }
  }
// Shared package documentation.
  const full = new Library(fx.shelf, fx.owner).trail(30, now, "save");
  assert.equal(full.reduce((s, e) => s + e.items.length, 0), 200);
// Shared package documentation.
  assert.ok(full.some((e) => e.by === "researcher" && e.items.length === 71 && e.items.some((i) => i.kind === "page")));
  assert.ok(full.some((e) => e.items.some((i) => i.id === fx.priv)), "a private save is on the owner's trail");
  assert.ok(!full.some((e) => e.items.some((i) => i.id === fx.tossed)), "a tossed save is not");
  assert.ok(full.some((e) => e.items.some((i) => i.kind === "page")), "a chosen reference is on the trail");
});

test("Home's preview of five stops at one page of 50 when its runs are whole, and reads the rest when they aren't", () => {
  const fx = seed();
  const reads: number[] = [];
  const newest = fx.shelf.newest.bind(fx.shelf);
  fx.shelf.newest = (input) => { reads.push(input.limit); return newest(input); };
  new Library(fx.shelf, fx.owner).trail(30, fx.clock.t, "save", 3);
  assert.deepEqual(reads, [50], "three single saves and the start of Researcher's run: one page");
  reads.length = 0;
  new Library(fx.shelf, fx.owner).trail(30, fx.clock.t, "save", 5);
  assert.deepEqual(reads, [50, 200], "the fourth run (Researcher's) isn't whole in the first page: read the window");
  reads.length = 0;
  new Library(fx.shelf, fx.owner).trail(30, fx.clock.t, "save");
  assert.deepEqual(reads, [200]);
});

test("newest: the same items, order and hydration as recent, for the owner and for agents behind a restricted board", () => {
  const fx = seed();
  for (const actor of [fx.owner, fx.researcher, fx.writer]) {
    for (const filters of [{}, { state: ["kept" as const] }, { state: ["suggested" as const] }, { state: ["suggested" as const, "kept" as const, "tossed" as const] }, { savedBy: "researcher" }, { since: new Date(fx.clock.t - 86_400_000).toISOString() }]) {
      for (const limit of [1, 24, 50]) {
        assert.deepEqual(fx.shelf.newest({ actor, limit, ...filters }), fx.shelf.recent({ actor, limit, ...filters }).items, `${actor.handle} ${JSON.stringify(filters)} ${limit}`);
      }
    }
    // Up to 200 equals paging recent by `until`.
    const paged: ShelfItem[] = [];
    const ids = new Set<string>();
    let until: string | undefined;
    while (paged.length < 200) {
      const r = fx.shelf.recent({ actor, limit: 50, ...(until ? { until } : {}) }).items;
      const fresh = r.filter((i) => !ids.has(i.id));
      for (const i of fresh) { ids.add(i.id); paged.push(i); }
      if (!fresh.length || r.length < 50) break;
      until = r.at(-1)!.reference?.at ?? r.at(-1)!.createdAt;
    }
    assert.deepEqual(fx.shelf.newest({ actor, limit: 200 }), paged.slice(0, 200), actor.handle);
  }
  const forGrok = fx.shelf.newest({ actor: fx.researcher, limit: 200 });
  assert.ok(!forGrok.some((i) => i.id === fx.priv || i.id === fx.tossed), "an agent never reads a private or tossed item");
  assert.ok(forGrok.some((i) => i.boards?.some((b) => b.name === "Researcher only")), "researcher sees its restricted board");
  assert.ok(!fx.shelf.newest({ actor: fx.writer, limit: 200 }).some((i) => i.boards?.some((b) => b.name === "Researcher only")), "writer doesn't");
  assert.throws(() => fx.shelf.newest({ actor: fx.owner, limit: 201 }), /limit: 1 to 200/);
});

test("rail: projects' covers picked a slice at a time match one check over every cited item", () => {
  const fx = seed();
  const lib = new Library(fx.shelf, fx.owner);
  const rail = lib.rail();
  assert.deepEqual(rail.projects, legacyProjects(fx.shelf, fx.owner, listUses(fx.shelf, fx.owner)));
  const big = rail.projects.find((p) => p.key === "BIG")!;
  assert.equal(big.items, 80);
  assert.equal(big.covers.filter((i) => i.picture).length, 3, "BIG's pictures sit past the first slice and are still found");
  assert.ok(rail.projects.find((p) => p.key === "NONE")!.covers.every((i) => !i.picture));
  assert.ok(rail.projects.find((p) => p.key === "EARLY")!.covers[0]!.picture);
});

test("waiting: counts read after the agent views' handoffs equal the standalone counts, and only readable passes wait", async () => {
  const fx = seed();
  const now = fx.clock.t;
  const standalone = new AgentsReader(fx.shelf, fx.owner, now, new Library(fx.shelf, fx.owner)).waiting();
  const primed = new AgentsReader(fx.shelf, fx.owner, now, new Library(fx.shelf, fx.owner));
  const all = primed.handoffs();
  assert.deepEqual(primed.waiting(), standalone);
  const counted = new Map<string, number>();
  for (const h of all) if (isWaiting(h)) counted.set(h.to, (counted.get(h.to) ?? 0) + 1);
  assert.deepEqual(standalone, counted);
  // researcher: the shared pass waits; the private and tossed ones don't; the one it picked up doesn't. writer: one waits, one was used.
  assert.equal(standalone.get("researcher"), 1);
  // writer: the two-handle tag and the newest pass wait (the used one doesn't), with the saves others made for it.
  const forMuse = fx.rotating.filter((_, i) => i % 7 === 0 && i % 3 !== 2).length + 1;
  assert.equal(standalone.get("writer"), 2 + forMuse);

  // A pass made before pickups were tracked never waits, on either path.
  fx.shelf.db.prepare("UPDATE schema_migrations SET applied_at = ? WHERE version = 13").run(new Date(now - 2 * MIN).toISOString());
  const later = new AgentsReader(fx.shelf, fx.owner, now, new Library(fx.shelf, fx.owner)).waiting();
  const laterPrimed = new AgentsReader(fx.shelf, fx.owner, now, new Library(fx.shelf, fx.owner));
  laterPrimed.handoffs();
  assert.deepEqual(laterPrimed.waiting(), later);
  assert.equal(later.get("researcher"), undefined);

  // On the page: the rail's badge is the same on Home and on the Agents view.
  fx.shelf.db.prepare("UPDATE schema_migrations SET applied_at = ? WHERE version = 13").run(new Date(T0).toISOString());
  const app = createPage({ shelf: fx.shelf, now: () => now, timers: false, log: () => {}, mentions: { queue: () => ({ queued: [], unknown: [] }), kick: () => {} } });
  const pc = pageClient(app, fx.keys.owner!);
  const s = await pc.session();
  const badges = async (path: string) => {
    const html = await (await pc.req(path, { cookie: s.cookie })).text();
    return [...html.matchAll(/data-agent="([^"]+)"[^]*?<span class="cnt">(?:<span class="newn"[^>]*>(\d+)<\/span>)?<\/span>/g)].map((m) => `${m[1]}:${m[2] ?? 0}`);
  };
  const home = await badges("/");
  assert.ok(home.includes("researcher:1") && home.includes(`writer:${standalone.get("writer")}`), home.join(" "));
  for (const path of ["/?view=agents", "/?view=handoffs", "/?view=agent&agent=researcher", "/?view=trail"]) assert.deepEqual(await badges(path), home, path);
});

test("an empty shelf: no trail, no projects, no waiting, and the pages render", async () => {
  const fx = makeShelf({ embedder: fakeEmbedder(), now: () => new Date(T0) });
  migrateCitations(fx.shelf.db);
  const lib = new Library(fx.shelf, fx.owner);
  assert.deepEqual(lib.trail(7, T0, "", 5), []);
  assert.deepEqual(lib.trail(30, T0), []);
  assert.deepEqual(lib.rail().projects, []);
  assert.deepEqual(lib.covers("kept"), []);
  assert.deepEqual(fx.shelf.newest({ actor: fx.owner, limit: 200 }), []);
  assert.deepEqual(new AgentsReader(fx.shelf, fx.owner, T0, lib).waiting(), new Map());
  const app = createPage({ shelf: fx.shelf, now: () => T0, timers: false, log: () => {}, mentions: { queue: () => ({ queued: [], unknown: [] }), kick: () => {} } });
  const pc = pageClient(app, fx.keys.owner!);
  const s = await pc.session();
  for (const path of ["/", "/?view=agents", "/?view=trail"]) assert.equal((await pc.req(path, { cookie: s.cookie })).status, 200, path);
});
