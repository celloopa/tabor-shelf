// Citations (shelf_cite): which piece of work (a ticket, or a page by its URL) drew on which shelf items, so the owner
// can see what his shelf fed. Its own table in the shelf's database, made by migrateCitations (run beside the store's
// and the mentions' migrations). An item is cited only when the citing key can see it, through the store's own read
// path (Shelf.get), and only by a key the store lets write; nothing here reads items any other way.
//
// Uses and life (APP-103): itemUses reads an item's citations, only when the key can see the item. An item's life comes
// from the distinct pieces of work that cited it (a work is its ticket, else its URL): none is unused, one is one-off,
// two or more is resource, and a citation marked `again` makes it resource at once. The owner may correct it either way
// (item_life, with who and when) and clear the correction. A use's project is its ticket's key prefix.
//
// Exact research citations (APP-118): a citation of a research page may carry the page's version and the findings used,
// each kept as its index and a key of its content (src/server/research.ts), so after a republish shelf_uses says the
// citation is stale and where each unchanged finding sits now, without keeping old versions or showing old evidence.
import type { DatabaseSync } from "node:sqlite";
import type { ItemLife, ShelfUsePage, ShelfUsesResult } from "../generated/types.ts";
import { ShelfError, ulid, type Actor, type Shelf } from "../store/index.ts";
import { THIRD_PARTY_RULE } from "../tools/third-party.ts";
import { currentPage, findingKey } from "./research.ts";

export function migrateCitations(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS citations (
      id TEXT PRIMARY KEY,
      item_id TEXT NOT NULL,
      work_ticket TEXT,
      work_url TEXT,
      work_key TEXT NOT NULL,
      note TEXT,
      by TEXT NOT NULL,
      key_name TEXT NOT NULL,
      at TEXT NOT NULL,
      UNIQUE (item_id, work_key, key_name)
    );
    CREATE INDEX IF NOT EXISTS citations_item ON citations (item_id);
    CREATE INDEX IF NOT EXISTS citations_recent ON citations (at DESC, id DESC);
    CREATE TABLE IF NOT EXISTS item_life (
      item_id TEXT PRIMARY KEY,
      state TEXT NOT NULL CHECK (state IN ('one-off', 'resource')),
      by TEXT NOT NULL,
      at TEXT NOT NULL
    );
  `);
  // Added in APP-103 to a table that may already hold rows: a plain additive column, 0 for every earlier citation.
  const cols = db.prepare("PRAGMA table_info(citations)").all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "again")) db.exec("ALTER TABLE citations ADD COLUMN again INTEGER NOT NULL DEFAULT 0 CHECK (again IN (0, 1))");
  // APP-118, additive the same way: null for every earlier citation and every citation made without a page version.
  if (!cols.some((c) => c.name === "page_version")) db.exec("ALTER TABLE citations ADD COLUMN page_version INTEGER");
  if (!cols.some((c) => c.name === "findings")) db.exec("ALTER TABLE citations ADD COLUMN findings TEXT");
}

/** A cited finding as stored: its index in the cited version and the key of its content. */
type Pinned = { i: number; k: string };
interface Pin { version: number; findings: Pinned[] }

interface CiteInput {
  work: { ticket?: string; url?: string };
  itemIds: string[];
  note?: string;
  again?: boolean;
  pages?: Array<{ id: string; version: number; findings?: number[] }>;
}
interface CiteResult {
  recorded: number;
  skipped: Array<{ id: string; reason: "not-found" | "already-cited" }>;
}

export function recordCitations(shelf: Shelf, actor: Actor, input: CiteInput, now: () => Date = () => new Date()): CiteResult {
  if (shelf.accessLevel(actor) !== "write") throw new ShelfError("forbidden", "this key can't write to the shelf");
  const { ticket, url } = input.work ?? {};
  if (!ticket && !url) throw new ShelfError("invalid", "work needs a ticket, a url or both");
  const workKey = `${ticket ?? ""}|${url ?? ""}`;
  const pins = pinsFor(shelf, actor, input);
  const out: CiteResult = { recorded: 0, skipped: [] };
  const again = input.again === true ? 1 : 0;
  const insert = shelf.db.prepare(`INSERT INTO citations (id, item_id, work_ticket, work_url, work_key, note, by, key_name, at, again, page_version, findings)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`);
  // A repeat citation that now says "use again" keeps its row and gains the flag; it still answers already-cited.
  const markAgain = shelf.db.prepare("UPDATE citations SET again = 1 WHERE item_id = ? AND work_key = ? AND key_name = ?");
  for (const id of input.itemIds) {
    if (!shelf.get({ actor, id })) {
      out.skipped.push({ id, reason: "not-found" });
      continue;
    }
    const at = now();
    const pin = pins.get(id);
    const r = insert.run(ulid(at.getTime()), id, ticket ?? null, url ?? null, workKey, input.note ?? null, actor.handle, actor.keyName, at.toISOString(), again,
      pin?.version ?? null, pin ? JSON.stringify(pin.findings) : null);
    if (Number(r.changes) > 0) out.recorded++;
    else {
      if (again) markAgain.run(id, workKey, actor.keyName);
      if (pin) repin(shelf.db, id, workKey, actor.keyName, pin);
      out.skipped.push({ id, reason: "already-cited" });
    }
  }
  return out;
}

/** Checks every page selection before anything is recorded: a page this key reads as research, also in itemIds, at its
 *  current version, with findings it has. Any stale or invalid selection refuses the whole call. */
function pinsFor(shelf: Shelf, actor: Actor, input: CiteInput): Map<string, Pin> {
  const pins = new Map<string, Pin>();
  for (const [n, sel] of (input.pages ?? []).entries()) {
    const at = `pages/${n}`;
    if (!input.itemIds.includes(sel.id)) throw new ShelfError("invalid", `${at}/id: list the page in itemIds too`);
    if (pins.has(sel.id)) throw new ShelfError("invalid", `${at}/id: one entry per page`);
    const page = currentPage(shelf, actor, sel.id);
    if (!page?.body) throw new ShelfError("invalid", `${at}/id: not a research page this key can read`);
    if (sel.version !== page.version) throw new ShelfError("conflict", `${at}/version: the page is now version ${page.version}; read it again with shelf_get and cite that`);
    const idx = [...new Set(sel.findings ?? [])].sort((a, b) => a - b);
    const bad = idx.find((i) => !Number.isInteger(i) || i < 0 || i >= page.body!.findings.length);
    if (bad !== undefined) throw new ShelfError("invalid", `${at}/findings: this page has findings 0 to ${page.body.findings.length - 1}`);
    pins.set(sel.id, { version: page.version, findings: idx.map((i) => ({ i, k: findingKey(page.body!, i) })) });
  }
  return pins;
}

/** A repeat citation stays one use. At the same version it adds the findings not yet recorded; at the page's newer
 *  version (the only one pinsFor lets through) it moves the use there, since the work now cites that version. */
function repin(db: DatabaseSync, itemId: string, workKey: string, keyName: string, pin: Pin): void {
  const row = db.prepare("SELECT page_version, findings FROM citations WHERE item_id = ? AND work_key = ? AND key_name = ?").get(itemId, workKey, keyName) as { page_version: number | null; findings: string | null } | undefined;
  if (!row) return;
  let findings = pin.findings;
  if (row.page_version === pin.version) {
    const had = JSON.parse(row.findings ?? "[]") as Pinned[];
    findings = [...had, ...pin.findings.filter((f) => !had.some((h) => h.i === f.i))].sort((a, b) => a.i - b.i);
  }
  db.prepare("UPDATE citations SET page_version = ?, findings = ? WHERE item_id = ? AND work_key = ? AND key_name = ?")
    .run(pin.version, JSON.stringify(findings), itemId, workKey, keyName);
}

type LifeState = ItemLife["state"];
type LifeOverride = { state: "one-off" | "resource"; by: string; at: string };

function lifeOf(works: number, again: boolean, o: LifeOverride | undefined): ItemLife {
  const derived: LifeState = again || works >= 2 ? "resource" : works === 1 ? "one-off" : "unused";
  return { state: o ? o.state : derived, derived, works, again, ...(o ? { override: { state: o.state, by: o.by, at: o.at } } : {}) };
}

/** An item's life: derived from its citations, with the owner's correction on top when there is one. */
function itemLife(db: DatabaseSync, itemId: string): ItemLife {
  const c = db.prepare(`SELECT count(DISTINCT coalesce(work_ticket, work_url)) AS works, coalesce(max(again), 0) AS again
    FROM citations WHERE item_id = ?`).get(itemId) as { works: number; again: number };
  const o = db.prepare("SELECT state, by, at FROM item_life WHERE item_id = ?").get(itemId) as LifeOverride | undefined;
  return lifeOf(Number(c.works), Number(c.again) === 1, o);
}

/** The lives of many items at once, for the owner's page: the caller has already read each item through the store, so
 *  this only counts their citations. An id with no citation and no correction is unused. */
export function itemLives(db: DatabaseSync, ids: readonly string[]): Map<string, ItemLife> {
  const out = new Map<string, ItemLife>();
  for (let i = 0; i < ids.length; i += 500) {
    const part = ids.slice(i, i + 500);
    const marks = part.map(() => "?").join(",");
    const counts = new Map((db.prepare(`SELECT item_id, count(DISTINCT coalesce(work_ticket, work_url)) AS works, coalesce(max(again), 0) AS again
      FROM citations WHERE item_id IN (${marks}) GROUP BY item_id`).all(...part) as Array<{ item_id: string; works: number; again: number }>).map((r) => [r.item_id, r]));
    const overrides = new Map((db.prepare(`SELECT item_id, state, by, at FROM item_life WHERE item_id IN (${marks})`).all(...part) as Array<LifeOverride & { item_id: string }>).map((r) => [r.item_id, r]));
    for (const id of part) {
      const c = counts.get(id);
      const o = overrides.get(id);
      out.set(id, lifeOf(Number(c?.works ?? 0), Number(c?.again ?? 0) === 1, o ? { state: o.state, by: o.by, at: o.at } : undefined));
    }
  }
  return out;
}

/** One citation, for the owner's page: which work used which item, when and by whom. */
export interface UseRow {
  itemId: string;
  ticket?: string;
  url?: string;
  project?: string;
  note?: string;
  by: string;
  at: string;
}

const USE_ROWS_MAX = 2000;

/** The newest citations (at most 2,000) of items this key can see, read through the store, newest first. A project is
 *  narrowed by its ticket prefix; since is an ISO time. */
export function listUses(shelf: Shelf, actor: Actor, opts: { project?: string; since?: string; panel?: { id: string; known: string[] } } = {}): UseRow[] {
  const where: string[] = [];
  const params: string[] = [];
  if (opts.project) { where.push("work_ticket LIKE ? ESCAPE '\\'"); params.push(`${opts.project.replace(/[\\%_]/g, "\\$&")}-%`); }
  if (opts.since) { where.push("at >= ?"); params.push(opts.since); }
  // The detail panel needs this item's uses and any handles known only through citations.
  // Filter *after* the global limit so both paths see the same window and visibility checks.
  const window = `SELECT item_id, work_ticket, work_url, note, by, at FROM citations ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
    ORDER BY at DESC, id DESC LIMIT ${USE_ROWS_MAX}`;
  const query = opts.panel
    ? `SELECT * FROM (${window}) WHERE item_id = ? OR by NOT IN (SELECT value FROM json_each(?))`
    : window;
  if (opts.panel) params.push(opts.panel.id, JSON.stringify(opts.panel.known));
  const rows = shelf.db.prepare(query).all(...params) as Array<{ item_id: string; work_ticket: string | null; work_url: string | null; note: string | null; by: string; at: string }>;
  if (!rows.length) return [];
  const visible = shelf.visibleIdsFor({ actor, ids: [...new Set(rows.map((r) => r.item_id))] });
  return rows.filter((r) => visible.has(r.item_id)).map((r) => ({
    itemId: r.item_id,
    ...(r.work_ticket ? { ticket: r.work_ticket, project: r.work_ticket.slice(0, r.work_ticket.lastIndexOf("-")) } : {}),
    ...(r.work_url ? { url: r.work_url } : {}),
    ...(r.note ? { note: r.note } : {}),
    by: r.by, at: r.at,
  }));
}

const USES_LIMIT = 100;
const NOTE_PARTY: ShelfUsesResult["thirdParty"] = { fields: ["uses.note"], rule: THIRD_PARTY_RULE };

/** An item's citations, newest first, and its life; notFound for an item this key can't see. */
export function itemUses(shelf: Shelf, actor: Actor, id: string): ShelfUsesResult {
  if (!shelf.get({ actor, id })) return { id, notFound: true, thirdParty: NOTE_PARTY };
  const rows = shelf.db.prepare(`SELECT work_ticket, work_url, note, by, at, again, page_version, findings FROM citations WHERE item_id = ?
    ORDER BY at DESC, id DESC LIMIT ?`).all(id, USES_LIMIT) as Array<{ work_ticket: string | null; work_url: string | null; note: string | null; by: string; at: string; again: number; page_version: number | null; findings: string | null }>;
  const total = Number((shelf.db.prepare("SELECT count(*) AS n FROM citations WHERE item_id = ?").get(id) as { n: number }).n);
  // The page as it stands now, read once and only when a use was pinned to a version.
  let page: PagePositions | undefined;
  const now = () => {
    if (!page) {
      const p = currentPage(shelf, actor, id);
      const at = new Map<string, number | null>();
      const body = p?.body;
      body?.findings.forEach((_, i) => {
        const k = findingKey(body, i);
        // After a revision there is no way to choose between two identical copies.
        at.set(k, at.has(k) ? null : i);
      });
      page = { version: p?.version ?? 0, at };
    }
    return page;
  };
  const uses = rows.map((r) => ({
    work: { ...(r.work_ticket ? { ticket: r.work_ticket } : {}), ...(r.work_url ? { url: r.work_url } : {}) },
    ...(r.work_ticket ? { project: r.work_ticket.slice(0, r.work_ticket.lastIndexOf("-")) } : {}),
    ...(r.note ? { note: r.note } : {}),
    by: r.by, at: r.at, again: r.again === 1,
    ...(r.page_version !== null ? { page: usePage(now(), Number(r.page_version), JSON.parse(r.findings ?? "[]") as Pinned[]) } : {}),
  }));
  return { id, life: itemLife(shelf.db, id), uses, total, thirdParty: NOTE_PARTY };
}

type PagePositions = { version: number; at: Map<string, number | null> };

/** A pinned use against the page now: stale after a republish, and where each finding sits now only when its claim,
 *  evidence and source are unchanged, so a use never points at different evidence than it cited. */
function usePage(now: PagePositions, version: number, pinned: Pinned[]): ShelfUsePage {
  return {
    version, currentVersion: Math.max(now.version, 1), stale: version !== now.version,
    ...(pinned.length ? { findings: pinned.map((f) => {
      const currentIndex = version === now.version ? f.i : now.at.get(f.k);
      return { index: f.i, ...(currentIndex != null ? { currentIndex } : {}) };
    }) } : {}),
  };
}

/** The owner's correction of an item's life (one-off or resource), or with "derived" its removal. Owner key only. */
export function setItemLife(shelf: Shelf, actor: Actor, id: string, life: "one-off" | "resource" | "derived", now: () => Date = () => new Date()): { id: string; life: ItemLife } {
  if (actor.handle !== shelf.ownerHandle || !actor.scopes.includes("shelf:owner") || !shelf.actorFor(actor.keyName)) throw new ShelfError("forbidden", "only the owner corrects an item's life");
  if (!shelf.get({ actor, id })) throw new ShelfError("not-found", "no such item");
  if (life === "derived") shelf.db.prepare("DELETE FROM item_life WHERE item_id = ?").run(id);
  else if (life === "one-off" || life === "resource") {
    shelf.db.prepare(`INSERT INTO item_life (item_id, state, by, at) VALUES (?, ?, ?, ?)
      ON CONFLICT (item_id) DO UPDATE SET state = excluded.state, by = excluded.by, at = excluded.at`).run(id, life, actor.handle, now().toISOString());
  } else throw new ShelfError("invalid", "life: one-off, resource or derived");
  return { id, life: itemLife(shelf.db, id) };
}
