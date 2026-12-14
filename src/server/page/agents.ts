// What the Agents view shows (spec part 17, APP-106): the team, each agent's own page, and the handoffs between them.
// A handoff is a tag to a handle or a save for a handle (the store's handoffs); it is picked up when the handle opened
// it through its tools or marked it (the store's pickups), and used when that handle cited the item afterwards
// (citations.ts). Every item is read through the store with the owner's actor, and an agent's own view (its card and
// its page) keeps only the items that agent could read (the store's readableBy), so private stays private.
import type { ItemLife, ShelfItem } from "../../generated/types.ts";
import type { Actor, Shelf, StoreHandoff } from "../../store/index.ts";
import { itemLives, listUses, type UseRow } from "../citations.ts";
import { pacificWeekStart } from "../dates.ts";

const DAY = 86_400_000;
/** The Handoffs board and an agent's lists look back this far; a handoff still waiting shows whatever its age. */
const LOOKBACK_DAYS = 30;
const FOUND_MAX = 50;

export type Stage = "passed" | "picked" | "used";

export interface Handoff extends StoreHandoff {
  item: ShelfItem;
  stage: Stage;
  /** When the handle picked it up; a use with no pickup before it counts as picked up when used. */
  pickedAt?: string | undefined;
  usedAt?: string | undefined;
  /** The work it was used in: a ticket, else the work's URL. */
  usedIn?: string | undefined;
  /** Whether the handed-to handle can read the item now (readableBy). One it can't read never counts as waiting. */
  readable: boolean;
  /** False for a pass made before pickups were recorded (migration 13) that nothing has come of since: it isn't
   *  waiting, and the page says "before pickups were tracked" instead of a pickup step. */
  tracked: boolean;
}

export interface AgentWeek {
  handle: string;
  janitor: boolean;
  found: ShelfItem[];
  foundTotal: number;
  handedTo: number;
  used: { items: number; works: number };
  /** The handles it passed something to this week, and how many handoffs. */
  passedTo: string[];
  passed: number;
  /** Handoffs to it still waiting to be picked up (it can read them, and they were made since pickups are tracked). */
  waiting: number;
  lastAt?: string | undefined;
  /** The janitor's newest set. */
  lastSet?: { version: number; at: string; state: string; boards: number } | undefined;
}

interface Work {
  label: string;
  ticket?: string | undefined;
  url?: string | undefined;
  project?: string | undefined;
  at: string;
  items: ShelfItem[];
}

export interface AgentPage {
  week: AgentWeek;
  handedTo: Handoff[];
  found: ShelfItem[];
  lives: Map<string, ItemLife>;
  works: Work[];
  knows: Array<{ item: ShelfItem; cited: number }>;
  passedOn: Handoff[];
}

/** Waiting: passed, not yet picked up, made since pickups are tracked, and readable by the handle it was passed to. */
export const isWaiting = (h: Handoff) => h.stage === "passed" && h.tracked && h.readable;

export class AgentsReader {
  private readonly shelf: Shelf;
  private readonly owner: Actor;
  private readonly now: number;
  /** The page's own reads, shared with the rest of the page: an item through the store, and the citations. */
  private readonly lib: { get(id: string): ShelfItem | null; getMany?(ids: readonly string[]): Map<string, ShelfItem | null>; uses(): UseRow[] };
  private handoffCache: Handoff[] | undefined;
  private rawHandoffsCache: StoreHandoff[] | undefined;
  private handlesCache: { handle: string; janitor: boolean }[] | undefined;
  private usesByItemCache: Map<string, UseRow[]> | undefined;
  private trackedSinceCache: string | undefined;

  constructor(shelf: Shelf, owner: Actor, now: number, lib: { get(id: string): ShelfItem | null; getMany?(ids: readonly string[]): Map<string, ShelfItem | null>; uses(): UseRow[] }) {
    this.shelf = shelf;
    this.owner = owner;
    this.now = now;
    this.lib = lib;
  }

  /** The panel never computes team totals. Keep only citations needed for its item and targets. */
  static forPanel(shelf: Shelf, owner: Actor, now: number, lib: { get(id: string): ShelfItem | null }, id: string) {
    const known = shelf.handlesSeen(owner);
    const uses = listUses(shelf, owner, { panel: { id, known } });
    const reader = new AgentsReader(shelf, owner, now, { get: key => lib.get(key), uses: () => uses });
    reader.teamHandles(known);
    reader.rawHandoffsCache = shelf.handoffs({ actor: owner, itemId: id, withinRecent: true });
    return reader;
  }

  private get(id: string): ShelfItem | null {
    return this.lib.get(id);
  }

  private preload(ids: readonly string[]): void {
    if (!ids.length) return;
    if (this.lib.getMany) this.lib.getMany(ids);
    else for (const id of new Set(ids)) this.lib.get(id);
  }

  get weekStart(): string {
    return new Date(pacificWeekStart(this.now)).toISOString();
  }

  private uses(): UseRow[] {
    return this.lib.uses();
  }

  private usesByItem(): Map<string, UseRow[]> {
    if (this.usesByItemCache) return this.usesByItemCache;
    const map = new Map<string, UseRow[]>();
    for (const u of this.uses()) {
      const k = `${u.itemId}|${u.by}`;
      let list = map.get(k);
      if (!list) { list = []; map.set(k, list); }
      list.push(u);
    }
    this.usesByItemCache = map;
    return map;
  }

  private rawHandoffs(): StoreHandoff[] {
    this.rawHandoffsCache ??= this.shelf.handoffs({ actor: this.owner });
    return this.rawHandoffsCache;
  }

  private trackedSince(): string {
    this.trackedSinceCache ??= this.shelf.pickupsTrackedSince();
    return this.trackedSinceCache;
  }

  /** Every handoff the owner can see, with its stage: the newest 2,000, items read through the store. */
  handoffs(): Handoff[] {
    if (this.handoffCache) return this.handoffCache;
    const usesByItem = this.usesByItem();
    // A handoff goes to an agent (or to him): a tag to a topic word that no agent holds isn't one.
    const team = new Set([...this.handles().map((h) => h.handle), this.shelf.ownerHandle]);
    const all = this.rawHandoffs().filter((h) => team.has(h.to));
    const byHandle = new Map<string, string[]>();
    for (const h of all) {
      let list = byHandle.get(h.to);
      if (!list) { list = []; byHandle.set(h.to, list); }
      list.push(h.itemId);
    }
    const reads = this.shelf.readableByMany(this.owner, byHandle);
    const trackedSince = this.trackedSince();
    this.preload(all.map((h) => h.itemId));
    const out: Handoff[] = [];
    for (const h of all) {
      const item = this.get(h.itemId);
      if (!item) continue;
      // listUses is newest first: the earliest use at or after the pass is the last match.
      const use = (usesByItem.get(`${h.itemId}|${h.to}`) ?? []).filter((u) => u.at >= h.at).at(-1);
      const pickedAt = h.pickedUpAt ?? use?.at;
      out.push({
        ...h, item, pickedAt, usedAt: use?.at, usedIn: use ? use.ticket ?? use.url : undefined, stage: use ? "used" : pickedAt ? "picked" : "passed",
        readable: reads.get(h.to)?.has(h.itemId) ?? false, tracked: h.at >= trackedSince || !!pickedAt,
      });
    }
    this.handoffCache = out;
    return out;
  }

  /** Handoffs for one item, without hydrating every other handoff on the shelf. */
  handoffsForItem(itemId: string): Handoff[] {
    if (this.handoffCache) return this.handoffCache.filter((h) => h.itemId === itemId);
    const team = new Set([...this.handles().map((h) => h.handle), this.shelf.ownerHandle]);
    const raw = this.rawHandoffsCache
      ? this.rawHandoffsCache.filter((h) => h.itemId === itemId)
      : this.shelf.handoffs({ actor: this.owner, itemId });
    const all = raw.filter((h) => team.has(h.to));
    if (!all.length) return [];
    const item = this.get(itemId);
    if (!item) return [];
    const byHandle = new Map<string, string[]>();
    for (const h of all) byHandle.set(h.to, [itemId]);
    const reads = this.shelf.readableByMany(this.owner, byHandle);
    const trackedSince = this.trackedSince();
    const usesByItem = this.usesByItem();
    return all.map((h) => {
      const use = (usesByItem.get(`${h.itemId}|${h.to}`) ?? []).filter((u) => u.at >= h.at).at(-1);
      const pickedAt = h.pickedUpAt ?? use?.at;
      return {
        ...h, item, pickedAt, usedAt: use?.at, usedIn: use ? use.ticket ?? use.url : undefined, stage: use ? "used" : pickedAt ? "picked" : "passed",
        readable: reads.get(h.to)?.has(h.itemId) ?? false, tracked: h.at >= trackedSince || !!pickedAt,
      };
    });
  }

  /** The handoffs worth showing: the last 30 days, and anything older still on its way (picked up but not used, or
   *  waiting for a handle that can read it). */
  recentHandoffs(): Handoff[] {
    const since = new Date(this.now - LOOKBACK_DAYS * DAY).toISOString();
    return this.handoffs().filter((h) => h.at >= since || (h.stage !== "used" && h.tracked && h.readable));
  }

  /** Every handle at work (savers, taggers, the tagged, saves' for lists, citers, the janitor), without the owner. */
  handles(): { handle: string; janitor: boolean }[] {
    if (this.handlesCache) return this.handlesCache;
    return this.teamHandles(this.shelf.handlesSeen(this.owner));
  }

  private teamHandles(known: string[]) {
    const janitors = new Set(this.shelf.listKeys().filter((k) => !k.revokedAt && k.scopes.includes("shelf:curate")).map((k) => k.handle));
    for (const creator of this.shelf.proposalCreators(this.owner, 50)) janitors.add(creator);
    const all = new Set([...known, ...this.uses().map((u) => u.by)]);
    all.delete(this.shelf.ownerHandle);
    this.handlesCache = [...all].sort((a, b) => Number(janitors.has(a)) - Number(janitors.has(b)) || a.localeCompare(b)).map((handle) => ({ handle, janitor: janitors.has(handle) }));
    return this.handlesCache;
  }

  /** One handle's week: what it found, what was handed to it, what it used and what it passed on. */
  week(handle: string, janitor: boolean): AgentWeek {
    const since = this.weekStart;
    const saved = this.shelf.recent({ actor: this.owner, savedBy: handle, since, limit: FOUND_MAX });
    const readable = this.shelf.readableBy(this.owner, handle, saved.items.map((i) => i.id));
    const found = saved.items.filter((i) => readable.has(i.id));
    const all = this.handoffs();
    // Only what it can read now counts toward it: a handoff made private or tossed since never shows as waiting.
    const to = all.filter((h) => h.to === handle && h.readable);
    const fromAll = all.filter((h) => h.from === handle && h.at >= since);
    // What it passed on counts only items it can still read, as its list does.
    const fromReadable = this.shelf.readableBy(this.owner, handle, [...new Set(fromAll.map((h) => h.itemId))]);
    const from = fromAll.filter((h) => fromReadable.has(h.itemId));
    const used = this.uses().filter((u) => u.by === handle && u.at >= since);
    const usedReadable = this.shelf.readableBy(this.owner, handle, [...new Set(used.map((u) => u.itemId))]);
    const mine = used.filter((u) => usedReadable.has(u.itemId));
    const last = [found[0]?.savers.find((s) => s.by === handle)?.at, from[0]?.at, this.uses().find((u) => u.by === handle)?.at]
      .filter((x): x is string => !!x).sort().at(-1);
    let lastSet: AgentWeek["lastSet"];
    if (janitor) {
      const p = this.shelf.listProposals({ actor: this.owner, limit: 20 }).find((x) => x.createdBy === handle);
      if (p) lastSet = { version: p.version, at: p.createdAt, state: p.state, boards: p.boards.length };
    }
    return {
      handle, janitor, found, foundTotal: this.shelf.countReadableBy(this.owner, handle, { savedBy: handle, since }),
      handedTo: to.filter((h) => h.at >= since).length,
      used: { items: new Set(mine.map((u) => u.itemId)).size, works: new Set(mine.map((u) => u.ticket ?? u.url)).size },
      passedTo: [...new Set(from.map((h) => h.to))], passed: from.length,
      waiting: to.filter(isWaiting).length,
      lastAt: [last, lastSet?.at].filter((x): x is string => !!x).sort().at(-1),
      lastSet,
    };
  }

  team(): AgentWeek[] {
    return this.handles().map((h) => this.week(h.handle, h.janitor));
  }

  /** Handles with something waiting for them, for the rail, without hydrating full items. */
  waiting(): Map<string, number> {
    const out = new Map<string, number>();
    if (this.handoffCache) {
      for (const h of this.handoffCache) if (isWaiting(h)) out.set(h.to, (out.get(h.to) ?? 0) + 1);
      return out;
    }
    const team = new Set([...this.handles().map((h) => h.handle), this.shelf.ownerHandle]);
    const trackedSince = this.trackedSince();
    const usesByItem = this.usesByItem();
    const candidates = this.rawHandoffs().filter((h) => {
      if (!team.has(h.to) || h.pickedUpAt || h.at < trackedSince) return false;
      const uses = usesByItem.get(`${h.itemId}|${h.to}`);
      return !uses || !uses.some((u) => u.at >= h.at);
    });
    if (!candidates.length) return out;
    const ownerVisible = this.shelf.visibleIdsFor({ actor: this.owner, ids: [...new Set(candidates.map((h) => h.itemId))] });
    const byHandle = new Map<string, string[]>();
    for (const h of candidates) {
      if (!ownerVisible.has(h.itemId)) continue;
      let list = byHandle.get(h.to);
      if (!list) { list = []; byHandle.set(h.to, list); }
      list.push(h.itemId);
    }
    if (!byHandle.size) return out;
    const reads = this.shelf.readableByMany(this.owner, byHandle);
    for (const h of candidates) {
      if (ownerVisible.has(h.itemId) && reads.get(h.to)?.has(h.itemId)) out.set(h.to, (out.get(h.to) ?? 0) + 1);
    }
    return out;
  }

  /** One agent's own page, holding only what that agent could read. */
  agent(handle: string, janitor: boolean): AgentPage {
    const week = this.week(handle, janitor);
    const recent = this.recentHandoffs();
    const ids = [...new Set([...recent.filter((h) => h.to === handle || h.from === handle).map((h) => h.itemId), ...this.uses().filter((u) => u.by === handle).map((u) => u.itemId)])];
    const reads = this.shelf.readableBy(this.owner, handle, ids);
    const order: Record<Stage, number> = { passed: 0, picked: 1, used: 2 };
    const handedTo = recent.filter((h) => h.to === handle && reads.has(h.itemId)).sort((a, b) => order[a.stage] - order[b.stage] || b.at.localeCompare(a.at));
    const passedOn = recent.filter((h) => h.from === handle && reads.has(h.itemId));
    const since = this.weekStart;
    const myUses = this.uses().filter((u) => u.by === handle && reads.has(u.itemId));
    const works = new Map<string, Work>();
    const cited = new Map<string, number>();
    const needItems = new Set<string>();
    for (const u of myUses) {
      cited.set(u.itemId, (cited.get(u.itemId) ?? 0) + 1);
      if (u.at >= since) needItems.add(u.itemId);
    }
    const topCited = [...cited].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 6);
    for (const [id] of topCited) needItems.add(id);
    this.preload([...needItems]);
    for (const u of myUses) {
      if (u.at < since) continue;
      const key = u.ticket ?? u.url ?? "";
      const item = this.get(u.itemId);
      const w = works.get(key) ?? { label: key, ticket: u.ticket, url: u.url, project: u.project, at: u.at, items: [] };
      if (item && !w.items.some((i) => i.id === item.id)) w.items.push(item);
      works.set(key, w);
    }
    const knows = topCited
      .map(([id, n]) => ({ item: this.get(id), cited: n })).filter((k): k is { item: ShelfItem; cited: number } => !!k.item);
    return { week, handedTo, found: week.found, lives: itemLives(this.shelf.db, week.found.map((i) => i.id)), works: [...works.values()], knows, passedOn };
  }

  /** What the owner may hand on: his newest items an agent can read (shared, not tossed), each with the handles he has
   *  already handed it to (a hand to one of them adds nothing). */
  handable(limit = 12): Array<{ item: ShelfItem; handed: string[] }> {
    const items = this.shelf.recent({ actor: this.owner, limit: 50 }).items.filter((i) => i.visibility === "shared" && i.kind !== "page").slice(0, limit);
    const mine = this.handoffs().filter((h) => h.from === this.shelf.ownerHandle);
    return items.map((item) => ({ item, handed: [...new Set(mine.filter((h) => h.itemId === item.id).map((h) => h.to))].sort() }));
  }

  /** Whom the owner may hand to: the agents the shelf already knows, not the janitor (it curates boards, it doesn't read
   *  handoffs) and never a handle it hasn't seen. */
  handTargets(): string[] {
    return this.handles().filter((a) => !a.janitor).map((a) => a.handle);
  }
}
