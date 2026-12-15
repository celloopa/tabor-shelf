// What the signed-in shelf page shows (spec part 7, the library): every read goes through the store's own calls with
// the session's actor (recent, newest, search, get, listBoards, boardItems, listProposals, proposalExamples) or through
// citations.ts, which reads an item's uses only after the store has shown the item to that actor. Nothing here writes.
import type { ItemLife, ShelfBoard, ShelfBoardProposal, ShelfItem } from "../../generated/types.ts";
import { ShelfError, type Actor, type Filters, type Shelf } from "../../store/index.ts";
import { discovery } from "./discover.ts";
import { Wiki } from "../wiki.ts";
import { itemLives, itemUses, listUses, type UseRow } from "../citations.ts";
import type { Handoff } from "./agents.ts";

const PAGE = 50;
/** A board's wall reads at most this many items (four pages of the store's 50). */
const WALL_MAX = 200;
/** Each board's summary reads its newest items for the stack's pictures and its top tags. */
const SUMMARY_ITEMS = 24;
/** A project's covers ask which of its items have a picture this many at a time. */
const VISUAL_SLICE = 60;
/** Saves by one saver this close together are one run on the trail. */
const RUN_MS = 60 * 60_000;

export type Show = "all" | "new" | "again" | "unused" | "done";
export type AllState = "" | "suggested" | "kept" | "tossed";
export type TrailOnly = "" | "save" | "use" | "janitor";

/** The page's place: which view, and its own narrowing. Parsed from the query in index.ts. */
export type View =
  | { kind: "home" }
  | { kind: "boards" }
  | { kind: "board"; board: string; show: Show; topic: string }
  | { kind: "all"; state: AllState; q: string; topic: string; saver: string; type: string; source: string; itemKind?: "page" }
  | { kind: "projects" }
  | { kind: "project"; project: string }
  | { kind: "trail"; only: TrailOnly; days: 7 | 30 }
  | { kind: "janitor"; archived: boolean }
  | { kind: "agents"; hand: boolean }
  | { kind: "handoffs"; more: boolean; hand: boolean }
  | { kind: "agent"; agent: string; hand: boolean };

export interface BoardSummary {
  board: ShelfBoard;
  newCount: number;
  /** Up to three items for the stack, those with a picture first. */
  covers: ShelfItem[];
  topics: string[];
}

export interface ProjectSummary {
  key: string;
  items: number;
  works: number;
  /** Up to three of its items, those with a picture first. */
  covers: ShelfItem[];
}

export interface Rail {
  boards: BoardSummary[];
  projects: ProjectSummary[];
  counts: { suggested: number; kept: number; tossed: number };
  /** The newest pending board set, when there is one. */
  proposal?: ShelfBoardProposal | undefined;
}

export interface TrailEvent {
  kind: "save" | "use" | "janitor";
  at: string;
  by: string;
  /** For a use: the work's ticket or URL. For a save run: the handles it was saved for. */
  work?: { ticket?: string | undefined; url?: string | undefined } | undefined;
  forHandles?: string[] | undefined;
  items: ShelfItem[];
  /** For the janitor: what happened to which set. */
  janitor?: { op: "proposed" | "approved" | "rejected"; version: number; boards: number } | undefined;
  /** For a save run: how many of its items some work has used since. */
  usedSince?: number | undefined;
}

export interface ImageDims {
  width: number;
  height: number;
}

export interface WallData {
  subjects?: ReturnType<Wiki["entries"]>;
  passages?: Map<string, string>;
  items: ShelfItem[];
  total: number;
  lives: Map<string, ItemLife>;
  dims?: Map<string, ImageDims> | undefined;
  counts: Record<Show, number>;
  topics: Array<[string, number]>;
  projects: string[];
  meaningUnavailable?: boolean | undefined;
  stateCounts?: Record<AllState, number> | undefined;
}

export interface ProjectData {
  key: string;
  again: ShelfItem[];
  done: ShelfItem[];
  other: ShelfItem[];
  usedHere: Map<string, number>;
  works: Array<{ label: string; ticket?: string | undefined; url?: string | undefined; items: ShelfItem[]; by: string; at: string }>;
  boards: BoardSummary[];
  lives: Map<string, ItemLife>;
  dims?: Map<string, ImageDims> | undefined;
}

export interface ItemDetail {
  item: ShelfItem;
  life: ItemLife;
  dims?: Map<string, ImageDims> | undefined;
  uses: Array<{ work: { ticket?: string; url?: string }; project?: string; note?: string; by: string; at: string }>;
  usesTotal: number;
  /** Its handoffs (spec part 17), newest first. */
  handoffs?: Handoff[] | undefined;
}

export interface JanitorData {
  proposal?: ShelfBoardProposal | undefined;
  examples: ShelfItem[][];
  archived: ShelfBoard[];
  changes: SetChange[] | null;
}

/** One way a proposed set differs from the current boards, matched by name and then by the items they share. */
export interface SetChange {
  kind: "added" | "renamed" | "folded" | "removed";
  name: string;
  /** The new name (renamed) or the board it goes into (folded). */
  to?: string | undefined;
  items: number;
}

/** A set against the boards it would replace: a current board missing from the set is renamed when most of its items
 *  form a new board, folded when they go into a board that stays, else removed; a new name left over is added. */
export function setChanges(current: Array<{ name: string; ids: Set<string> }>, proposed: Array<{ name: string; ids: Set<string> }>): SetChange[] {
  const names = new Set(current.map((b) => b.name));
  const kept = new Set(proposed.map((b) => b.name));
  const out: SetChange[] = [];
  const taken = new Set<string>();
  for (const b of current) {
    if (kept.has(b.name)) continue;
    let best: { name: string; n: number } | undefined;
    for (const p of proposed) {
      let n = 0;
      for (const id of b.ids) if (p.ids.has(id)) n++;
      if (n && (!best || n > best.n)) best = { name: p.name, n };
    }
    if (best && best.n * 2 >= b.ids.size) {
      const isNew = !names.has(best.name);
      if (isNew && !taken.has(best.name)) { taken.add(best.name); out.push({ kind: "renamed", name: b.name, to: best.name, items: best.n }); continue; }
      if (!isNew) { out.push({ kind: "folded", name: b.name, to: best.name, items: best.n }); continue; }
    }
    out.push({ kind: "removed", name: b.name, items: b.ids.size });
  }
  for (const p of proposed) if (!names.has(p.name) && !taken.has(p.name)) out.push({ kind: "added", name: p.name, items: p.ids.size });
  const order = { renamed: 0, folded: 1, added: 2, removed: 3 };
  return out.sort((a, b) => order[a.kind] - order[b.kind]);
}

/** Items with a picture or a playable file come first, then the rest, keeping order within each. */
function coversOf(items: ShelfItem[], n: number): ShelfItem[] {
  const visual = (i: ShelfItem) => !!i.picture || (i.files ?? []).some((f) => f.mime.startsWith("image/") || !!f.preview?.poster);
  return [...items.filter(visual), ...items.filter((i) => !visual(i))].slice(0, n);
}

function topTopics(items: ShelfItem[]): Array<[string, number]> {
  const n = new Map<string, number>();
  for (const i of items) for (const t of i.classifiers?.topics ?? []) n.set(t, (n.get(t) ?? 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

export function lifeShow(item: ShelfItem, life: ItemLife | undefined): Show {
  if (item.state === "suggested") return "new";
  const s = life?.state ?? "unused";
  return s === "resource" ? "again" : s === "one-off" ? "done" : "unused";
}

export class Library {
  private readonly shelf: Shelf;
  private readonly actor: Actor;
  private readonly items = new Map<string, ShelfItem | null>();
  private readonly fileDims = new Map<string, ImageDims | null>();
  private readonly itemDims = new Map<string, ImageDims | null>();
  private usesCache: UseRow[] | undefined;

  constructor(shelf: Shelf, actor: Actor) {
    this.shelf = shelf;
    this.actor = actor;
  }

  /** One item through the store's read filter, remembered for this page. */
  get(id: string): ShelfItem | null {
    if (!this.items.has(id)) this.items.set(id, this.shelf.get({ actor: this.actor, id }));
    return this.items.get(id)!;
  }

  /** Many items through the store's batched read filter, filling the page's cache once per missing batch. */
  getMany(ids: readonly string[]): Map<string, ShelfItem | null> {
    const missing = [...new Set(ids)].filter((id) => !this.items.has(id));
    for (let i = 0; i < missing.length; i += 2000) {
      const chunk = missing.slice(i, i + 2000);
      const found = this.shelf.getMany({ actor: this.actor, ids: chunk });
      for (const id of chunk) this.items.set(id, found.get(id) ?? null);
    }
    const out = new Map<string, ShelfItem | null>();
    for (const id of ids) out.set(id, this.items.get(id) ?? null);
    return out;
  }

  /** The newest citations this key can see, read once per page. */
  uses(): UseRow[] {
    this.usesCache ??= listUses(this.shelf, this.actor);
    return this.usesCache;
  }

  suggestions(rail: Rail, now: number) {
    return discovery(this.shelf.ownerHandle, new Wiki(this.shelf).highlights(this.actor), rail.boards, this.uses(), now);
  }

  rail(): Rail {
    const counts = this.shelf.stateCounts({ actor: this.actor });
    const boards = this.shelf.boardSummaries({ actor: this.actor, sampleLimit: SUMMARY_ITEMS, coverLimit: 3 });
    for (const b of boards) for (const it of b.covers) this.items.set(it.id, it);
    const byProject = new Map<string, { items: Set<string>; works: Set<string> }>();
    for (const u of this.uses()) {
      if (!u.project) continue;
      const p = byProject.get(u.project) ?? { items: new Set(), works: new Set() };
      p.items.add(u.itemId);
      p.works.add(u.ticket!);
      byProject.set(u.project, p);
    }
    // A project's covers are its first three items with a picture, then the rest in order. Ask which items have one a
    // slice of every project at a time, in one read per round, only until each project has three or has none left.
    const visual = new Set<string>();
    const asked = new Set<string>();
    const lists = [...byProject].map(([key, p]) => ({ key, list: [...p.items], seen: 0, found: 0 }));
    for (let open = lists; open.length; open = open.filter((l) => l.seen < l.list.length && l.found < 3)) {
      const ask = new Set<string>();
      for (const l of open) for (const id of l.list.slice(l.seen, l.seen + VISUAL_SLICE)) if (!asked.has(id)) ask.add(id);
      const ids = [...ask];
      for (const id of ids) asked.add(id);
      for (let i = 0; i < ids.length; i += 2000) {
        for (const id of this.shelf.visualItemIds({ actor: this.actor, ids: ids.slice(i, i + 2000) })) visual.add(id);
      }
      for (const l of open) {
        const slice = l.list.slice(l.seen, l.seen + VISUAL_SLICE);
        l.found += slice.filter((id) => visual.has(id)).length;
        l.seen += slice.length;
      }
    }
    const coverIdsByProject = new Map<string, string[]>();
    const allCoverIds: string[] = [];
    for (const { key, list, seen } of lists) {
      const picked = [...list.slice(0, seen).filter((id) => visual.has(id)), ...list.filter((id) => !visual.has(id))].slice(0, 3);
      coverIdsByProject.set(key, picked);
      allCoverIds.push(...picked);
    }
    if (allCoverIds.length) this.getMany(allCoverIds);
    const projects = [...byProject].map(([key, p]) => ({
      key, items: p.items.size, works: p.works.size,
      covers: (coverIdsByProject.get(key) ?? []).map((id) => this.items.get(id)).filter((i): i is ShelfItem => !!i),
    })).sort((a, b) => b.items - a.items || a.key.localeCompare(b.key));
    const proposal = this.shelf.listProposals({ actor: this.actor, state: ["pending"], limit: 1 })[0];
    return { boards, projects, counts, proposal };
  }

  /** Three items of one state for a stack, those with a picture first. */
  covers(state: "suggested" | "kept"): ShelfItem[] {
    return coversOf(this.shelf.newest({ actor: this.actor, state: [state], limit: SUMMARY_ITEMS }), 3);
  }

  /** Batched stored pixel dimensions keyed by local file URL (`/f/<id>`), for layout-stable image cards (APP-113). */
  private dimsFor(items: readonly ShelfItem[]): Map<string, ImageDims> {
    const fileIds: string[] = [];
    const fallbackItems: Array<{ id: string; picUrl: string }> = [];
    for (const it of items) {
      if (it.picture?.id) fileIds.push(it.picture.id);
      for (const f of it.files ?? []) if (f.mime.startsWith("image/")) fileIds.push(f.id);
      const picUrl = it.picture?.url ?? (it.files ?? []).find((f) => f.mime.startsWith("image/"))?.url;
      if (picUrl) fallbackItems.push({ id: it.id, picUrl });
    }
    const out = new Map<string, ImageDims>();
    const missingFiles = [...new Set(fileIds)].filter((id) => !this.fileDims.has(id));
    if (missingFiles.length) {
      const byFile = this.shelf.fileDimensions(missingFiles);
      for (const id of missingFiles) this.fileDims.set(id, byFile.get(id) ?? null);
    }
    for (const id of fileIds) {
      const d = this.fileDims.get(id);
      if (d) out.set(`/f/${id}`, d);
    }
    const missingItems = [...new Set(fallbackItems.filter(({ picUrl }) => !out.has(picUrl)).map((x) => x.id))].filter((id) => !this.itemDims.has(id));
    if (missingItems.length) {
      const byItem = this.shelf.itemImageDimensions(missingItems);
      for (const id of missingItems) this.itemDims.set(id, byItem.get(id) ?? null);
    }
    for (const { id, picUrl } of fallbackItems) {
      if (!out.has(picUrl)) {
        const d = this.itemDims.get(id);
        if (d) out.set(picUrl, d);
      }
    }
    return out;
  }

  /** A board's wall: up to 200 items, their lives, the counts for each filter and the tags of what the filter shows. */
  board(view: Extract<View, { kind: "board" }>): WallData & { board: ShelfBoard } {
    const all = this.shelf.boardWall({ actor: this.actor, board: view.board, limit: WALL_MAX });
    for (const it of all.items) this.items.set(it.id, it);
    const lives = itemLives(this.shelf.db, all.items.map((i) => i.id));
    const counts: Record<Show, number> = { all: all.items.length, new: 0, again: 0, unused: 0, done: 0 };
    for (const i of all.items) counts[lifeShow(i, lives.get(i.id))]++;
    let shown = view.show === "all"
      ? [...all.items.filter((i) => i.state === "suggested"), ...all.items.filter((i) => i.state !== "suggested")]
      : all.items.filter((i) => lifeShow(i, lives.get(i.id)) === view.show);
    const topics = topTopics(shown);
    if (view.topic) shown = shown.filter((i) => i.classifiers?.topics.includes(view.topic as never));
    const ids = new Set(all.items.map((i) => i.id));
    const projects = [...new Set(this.uses().filter((u) => ids.has(u.itemId) && u.project).map((u) => u.project!))].sort();
    return { board: all.board, items: shown, total: all.total, lives, dims: this.dimsFor(shown), counts, topics, projects };
  }

  /** Every item, or one state, by search or newest first: the store's own search and recent, 50 at a time. */
  async all(view: Extract<View, { kind: "all" }>, filters: Filters): Promise<WallData> {
    const states = view.state ? [view.state] : (["suggested", "kept"] as const);
    let items: ShelfItem[];
    let total: number;
    const passages = new Map<string, string>();
    let meaningUnavailable = false;
    if (view.q) {
      const r = await this.shelf.search({ actor: this.actor, q: view.q, mode: "hybrid", limit: PAGE, ...filters, state: states });
      for (const h of r.hits) if (h.evidence && h.snippet) passages.set(h.item.id, h.snippet);
      items = r.hits.map((h) => h.item);
      total = r.total;
      meaningUnavailable = !!r.meaningUnavailable;
    } else {
      const r = this.shelf.recent({ actor: this.actor, limit: PAGE, ...filters, state: states });
      items = r.items;
      total = r.total;
    }
    const lives = itemLives(this.shelf.db, items.map((i) => i.id));
    const counts: Record<Show, number> = { all: items.length, new: 0, again: 0, unused: 0, done: 0 };
    for (const i of items) counts[lifeShow(i, lives.get(i.id))]++;
    let stateCounts: Record<AllState, number> = { "": NaN, suggested: NaN, kept: NaN, tossed: NaN };
    if (!view.q) {
      try {
        const sc = this.shelf.stateCounts({ actor: this.actor, ...filters });
        stateCounts = { "": sc.suggested + sc.kept, suggested: sc.suggested, kept: sc.kept, tossed: sc.tossed };
      } catch (err) {
        if (!(err instanceof ShelfError) || err.code === "forbidden") throw err;
      }
    }
    const subjects = view.q && !view.state && !view.topic && !view.saver && !view.type && !view.source
      ? new Wiki(this.shelf).entries(this.actor, view.q) : [];
    return { items, total, lives, dims: this.dimsFor(items), counts, topics: topTopics(items), projects: [], meaningUnavailable, stateCounts, passages, subjects };
  }

  project(key: string, boards: BoardSummary[]): ProjectData {
    const rows = listUses(this.shelf, this.actor, { project: key });
    if (rows.length) this.getMany(rows.map((u) => u.itemId));
    const usedHere = new Map<string, number>();
    const works = new Map<string, ProjectData["works"][number]>();
    for (const u of rows) {
      usedHere.set(u.itemId, (usedHere.get(u.itemId) ?? 0) + 1);
      const item = this.get(u.itemId);
      const w = works.get(u.ticket!) ?? { label: u.ticket!, ticket: u.ticket, url: u.url, items: [], by: u.by, at: u.at };
      if (item && !w.items.some((i) => i.id === item.id)) w.items.push(item);
      works.set(u.ticket!, w);
    }
    const items = [...usedHere.keys()].map((id) => this.get(id)).filter((i): i is ShelfItem => !!i)
      .sort((a, b) => usedHere.get(b.id)! - usedHere.get(a.id)! || b.createdAt.localeCompare(a.createdAt));
    const lives = itemLives(this.shelf.db, items.map((i) => i.id));
    const boardIds = new Set(items.flatMap((i) => (i.boards ?? []).map((b) => b.id)));
    const state = (i: ShelfItem) => lives.get(i.id)?.state;
    return {
      key, usedHere, lives, dims: this.dimsFor(items),
      again: items.filter((i) => state(i) === "resource"),
      done: items.filter((i) => state(i) === "one-off"),
      other: items.filter((i) => state(i) !== "resource" && state(i) !== "one-off"),
      works: [...works.values()],
      boards: boards.filter((b) => boardIds.has(b.board.id)),
    };
  }

  detail(id: string): ItemDetail | null {
    const item = this.get(id);
    if (!item) return null;
    const u = itemUses(this.shelf, this.actor, id);
    if (u.notFound || !u.life) return null;
    return { item, life: u.life, dims: this.dimsFor([item]), uses: u.uses ?? [], usesTotal: u.total ?? 0 };
  }

  /** The trail: save runs, uses grouped by work and agent, and the janitor's board sets, newest first. */
  trail(days: number, now: number, only: TrailOnly = "", limit = Infinity): TrailEvent[] {
    const since = new Date(now - days * 86_400_000).toISOString();
    const members = new Map<TrailEvent, Set<string>>();
    const events: TrailEvent[] = [];
    if (only === "" || only === "save") {
      const runs = (saved: ShelfItem[]) => {
        const out: TrailEvent[] = [];
        let run: TrailEvent | undefined;
        for (const item of saved) {
          const { by, at } = item.reference ?? item.savers[0]!;
          const last = run?.items.at(-1);
          if (run && last && run.by === by && Date.parse(last.reference?.at ?? last.savers[0]!.at) - Date.parse(at) <= RUN_MS) {
            run.items.push(item);
          } else {
            run = { kind: "save", at, by, items: [item], forHandles: [] };
            out.push(run);
          }
          for (const h of item.savers[0]!.for) if (!run.forHandles!.includes(h)) run.forHandles!.push(h);
        }
        return out;
      };
      // One read of the window's newest saves, up to a wall's worth. A preview needs only its first `limit` runs: a
      // page of them is enough once a run after them has begun (they are whole, and later runs rank below them).
      const read = (n: number) => this.shelf.newest({ actor: this.actor, since, limit: n });
      let saved = read(limit < Infinity ? PAGE : WALL_MAX);
      let saves = runs(saved);
      if (saved.length === PAGE && limit < Infinity && saves.length <= limit) saves = runs(saved = read(WALL_MAX));
      const usedIds = new Set(this.uses().map((u) => u.itemId));
      for (const e of saves) e.usedSince = e.items.filter((i) => usedIds.has(i.id)).length;
      events.push(...saves);
    }
    if (only === "" || only === "use") {
      const recentUses = this.uses().filter((u) => u.at >= since);
      const groups = new Map<string, TrailEvent>();
      for (const u of recentUses) {
        const key = `${u.ticket ?? ""}|${u.url ?? ""}|${u.by}`;
        let group = groups.get(key);
        if (!group) {
          group = { kind: "use", at: u.at, by: u.by, work: { ticket: u.ticket, url: u.url }, items: [] };
          groups.set(key, group);
          members.set(group, new Set());
        }
        members.get(group)!.add(u.itemId);
      }
      events.push(...groups.values());
    }
    if (only === "" || only === "janitor") {
      for (const p of this.shelf.listProposals({ actor: this.actor, limit: 20 })) {
        if (p.createdAt >= since) events.push({ kind: "janitor", at: p.createdAt, by: p.createdBy, items: [], janitor: { op: "proposed", version: p.version, boards: p.boards.length } });
        if (p.decided && p.decided.at >= since && (p.state === "approved" || p.state === "rejected")) {
          events.push({ kind: "janitor", at: p.decided.at, by: p.decided.by, items: [], janitor: { op: p.state, version: p.version, boards: p.boards.length } });
        }
      }
    }
    // Rank whole events before fetching their items. Keep every member of a visible
    // group, including citations older than the other events in the preview.
    const visible = events.sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit);
    const selected = visible.filter(e => members.has(e));
    const records = this.getMany(selected.flatMap(e => [...members.get(e)!]));
    for (const e of selected) {
      for (const id of members.get(e)!) {
        const item = records.get(id);
        if (item) e.items.push(item);
      }
    }
    return visible;
  }

  janitor(archived: boolean, proposal: ShelfBoardProposal | undefined, boards: BoardSummary[]): JanitorData {
    return {
      proposal,
      examples: proposal ? this.shelf.proposalExamples({ actor: this.actor, id: proposal.id }) : [],
      archived: archived ? this.shelf.listBoards({ actor: this.actor, includeArchived: true }).filter((b) => b.archivedAt) : [],
      changes: this.changes(proposal, boards),
    };
  }

  /** The pending set against the current boards: each current board's items through the store's read, up to a wall's
   *  worth. Null when there's no set, or when a board holds more than that and the comparison would guess. */
  changes(proposal: ShelfBoardProposal | undefined, boards: BoardSummary[]): SetChange[] | null {
    if (!proposal) return null;
    if (boards.some((b) => b.board.itemCount > WALL_MAX)) return null;
    const byBoard = this.shelf.boardItemIds({
      actor: this.actor,
      boardIds: boards.map((b) => b.board.id),
      state: ["suggested", "kept", "tossed"],
      limitPerBoard: WALL_MAX,
    });
    const current = boards.map((b) => ({ name: b.board.name, ids: byBoard.get(b.board.id) ?? new Set<string>() }));
    return setChanges(current, proposal.boards.map((p) => ({ name: p.name, ids: new Set(p.itemIds) })));
  }
}
