// Only subject definitions and stable references live here.
// Rebuild the view under the caller's current access, without copying source prose into the index.
import { createHash } from "node:crypto";
import type { Actor, Shelf } from "../store/index.ts";
import { currentPage } from "./research.ts";
import { findingKey, positions } from "../store/findings.ts";
import { workNotes } from "./articles.ts";
import { itemUses } from "./citations.ts";

type Subject = {
  id: string;
  kind: "company" | "concept" | "project" | "area";
  name: string;
  aliases: string[];
  readers?: string[];
};
type Target = { source: string; anchor: string };
type InputLink = ShelfWikiSuggestInput["links"][number];
type Detail = Pick<InputLink, "heading" | "relation">;
type Link = Target & Detail & { subject: string; reason: string; by: string; pinned: boolean };
const normalize = (s: string) => s.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
const key = (l: Target & { subject: string }) => createHash("sha256").update(JSON.stringify([l.subject, l.source, l.anchor])).digest("hex");

export function matchesSubject(s: Pick<Subject, "id" | "name" | "aliases">, query: string) {
  return s.id === query || [s.name, ...s.aliases].some(n => normalize(n) === normalize(query));
}

function details(link: Detail): Detail {
  return { ...(link.heading ? { heading: link.heading.trim() } : {}), ...(link.relation ? { relation: link.relation } : {}) };
}

export class Wiki {
  readonly #shelf: Shelf;
  readonly #subjects = new Map<string, Subject>();
  readonly #links = new Map<string, Link>();
  readonly #pending = new Map<string, Link & { label: string }>();
  readonly #drafts = new Map<string, { subject: Subject; links: Link[] }>();
  readonly #archived = new Set<string>();

  constructor(shelf: Shelf) {
    this.#shelf = shelf;
    const row = shelf.db.prepare("SELECT doc FROM wiki_index WHERE id=1").get();
    if (row) {
      const data = JSON.parse(String(row.doc));
      this.#subjects = new Map(data.subjects);
      this.#links = new Map(data.links);
      this.#pending = new Map(data.pending);
      this.#drafts = new Map(data.drafts);
      this.#archived = new Set(data.archived);
    }
  }

  // Synchronous transaction. Always load after taking the write lock.
  static change<T>(shelf: Shelf, edit: (wiki: Wiki) => T): T {
    shelf.db.exec("BEGIN IMMEDIATE");
    try {
      const w = new Wiki(shelf);
      const result = edit(w);
      const doc = JSON.stringify({ subjects: [...w.#subjects], links: [...w.#links], pending: [...w.#pending],
        drafts: [...w.#drafts], archived: [...w.#archived] });
      if (Buffer.byteLength(doc) > 4_000_000 || w.#links.size > 4000 || w.#pending.size + w.#drafts.size > 500)
        throw Error("Index capacity reached");
      shelf.db.prepare("INSERT OR REPLACE INTO wiki_index VALUES (1,?)").run(doc);
      shelf.db.exec("COMMIT");
      return result;
    } catch (error) {
      shelf.db.exec("ROLLBACK");
      if (error instanceof ShelfError) throw error;
      throw new ShelfError("invalid", "Check the subject, reference and review state.");
    }
  }

  pending(actor: Actor) {
    this.#owner(actor);
    return [...this.#pending].filter(([,link]) => this.#resolve(actor, link)).map(([id, link]) => ({ id, ...link }));
  }

  #visible(actor: Actor, subject: Subject) {
    return !subject.readers || subject.readers.includes(actor.keyName) ||
      (actor.scopes.includes("shelf:owner") && actor.handle === this.#shelf.ownerHandle);
  }

  #isOwner(actor: Actor) {
    return this.#shelf.accessLevel(actor) === "write" &&
      actor.handle === this.#shelf.ownerHandle &&
      actor.scopes.includes("shelf:owner");
  }

  #owner(actor: Actor) {
    if (!this.#isOwner(actor)) throw Error("Owner required");
  }

  hasSuggestion(actor: Actor, action: "accept" | "approve" | "dismiss", id: string): boolean {
    this.#owner(actor);
    if (action === "accept") return this.review(actor).some(d => d.subject.id === id);
    if (action === "approve") {
      const link = this.#pending.get(id);
      if (!link || this.#links.has(id)) return false;
      const matches = this.#matches(link.label);
      return matches.length === 1 && matches[0]!.id === link.subject && Boolean(this.#resolve(actor, link));
    }
    return this.#drafts.has(id) || (this.#pending.has(id) && !this.#links.has(id));
  }

  dismissSuggestion(actor: Actor, id: string): boolean {
    this.#owner(actor);
    const hadDraft = this.#drafts.delete(id);
    const hadPending = !this.#links.has(id) && this.#pending.delete(id);
    return hadDraft || hadPending;
  }

  define(actor: Actor, subject: Subject) {
    this.#owner(actor);
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(subject.id) || !normalize(subject.name)) throw Error("Invalid subject");
    const old = this.#subjects.get(subject.id);
    if (old && (old.kind !== subject.kind || old.name !== subject.name)) throw Error("Identity already assigned");
    this.#subjects.set(subject.id, structuredClone(subject));
  }

  archive(actor: Actor, id: string, archived: boolean) {
    this.#owner(actor);
    if (this.#subjects.get(id)?.kind !== "project") throw Error("Expected a project");
    if (archived) this.#archived.add(id);
    else this.#archived.delete(id);
  }

  #target(actor: Actor, source: string, index?: number, note?: string) {
    if (this.#shelf.accessLevel(actor) === "none") return null;
    const item = this.#shelf.get({ actor, id: source });
    if (!item || item.state !== "kept") return null;
    if (note !== undefined) {
      if (index !== undefined || (item.kind === "page" ? !item.reference : item.visibility !== "shared")) return null;
      const match = workNotes(this.#shelf, actor, source).find(n => n.id === note);
      return match && match.currentIndex !== null ? { source, anchor: "note-" + note } : null;
    }
    if (item.kind !== "page") return item.visibility === "shared" && index === undefined ? { source, anchor: "" } : null;
    if (!item.reference || index === undefined) return null;
    const body = currentPage(this.#shelf, actor, source)?.body;
    if (!body?.findings[index]) return null;
    const anchor = findingKey(body, index);
    return positions(JSON.stringify(body)).get(anchor) === index ? { source, anchor } : null;
  }

  #matches(label: string) {
    return [...this.#subjects.values()].filter(s => [s.name, ...s.aliases].some(n => normalize(n) === normalize(label)));
  }

  // Labels come from an explicitly selected batch. Never infer identity from body mentions or typo suggestions.
  discover(actor: Actor, kind: "company" | "concept", label: string,
    inputs: InputLink[]) {
    if (this.#shelf.accessLevel(actor) === "none" || !(actor.scopes.includes("shelf:curate") || actor.scopes.includes("shelf:owner"))) throw Error("Curator required");
    if (!normalize(label) || this.#matches(label).length || inputs.length > 40) return undefined;
    const id = kind + "-" + createHash("sha256").update(normalize(label)).digest("hex").slice(0, 20);
    const links = new Map<string, Link>();
    for (const input of inputs) {
      const target = this.#target(actor, input.source, input.index, input.note);
      if (target && input.reason.trim()) links.set(key({ ...target, subject: id }),
        { ...target, ...details(input), by: actor.handle, subject: id, reason: input.reason, pinned: false });
    }
    if (new Set([...links.values()].map(l => l.source)).size < 2) return undefined;
    // Refresh a stale draft instead of permanently blocking the label after a source changes.
    const old = this.#drafts.get(id);
    if (!old || !old.links.every(link => this.#resolve(actor, link))) this.#drafts.set(id, {
      subject: { id, kind, name: label.trim(), aliases: [] }, links: [...links.values()],
    });
    return id;
  }

  review(actor: Actor) {
    this.#owner(actor);
    return structuredClone([...this.#drafts.values()].filter(d =>
      !this.#matches(d.subject.name).length && d.links.every(link => this.#resolve(actor, link))));
  }

  acceptIndex(actor: Actor, id: string) {
    const draft = this.review(actor).find(d => d.subject.id === id);
    if (!draft) throw Error("Unavailable proposal");
    this.define(actor, draft.subject);
    for (const link of draft.links) this.#links.set(key(link), link);
    this.#drafts.delete(id);
  }

  // Only an exact, unambiguous label can enter review. An editor supplies the reason for a manual pin.
  suggest(actor: Actor, label: string, source: string, reason: string, index?: number, options: Detail & Pick<InputLink, "note"> = {}) {
    if (this.#shelf.accessLevel(actor) === "none" || !(actor.scopes.includes("shelf:curate") || actor.scopes.includes("shelf:owner"))) throw Error("Curator required");
    const matches = this.#matches(label);
    const target = this.#target(actor, source, index, options.note);
    if (!target || matches.length !== 1 || !this.#visible(actor, matches[0]!) || !reason.trim()) return undefined;
    const link = { ...target, ...details(options), subject: matches[0]!.id, reason, by: actor.handle, pinned: false };
    const id = key(link);
    if (this.#links.has(id)) return undefined;
    if (!this.#pending.has(id)) this.#pending.set(id, { ...link, label });
    return id;
  }

  approve(actor: Actor, id: string) {
    this.#owner(actor);
    const link = this.#pending.get(id);
    const matches = link ? this.#matches(link.label) : [];
    if (!link || matches.length !== 1 || matches[0]!.id !== link.subject || !this.#resolve(actor, link)) {
      throw Error("Unavailable proposal");
    }
    this.#links.set(id, link);
    this.#pending.delete(id);
  }

  pin(actor: Actor, subject: string, source: string, reason: string, index?: number, options: Detail & Pick<InputLink, "note"> = {}) {
    this.#owner(actor);
    const target = this.#target(actor, source, index, options.note);
    if (!target || !this.#subjects.has(subject) || !reason.trim()) throw Error("Unavailable source or subject");
    const link = { ...target, ...details(options), subject, reason, by: actor.handle, pinned: true };
    this.#pending.delete(key(link));
    this.#links.set(key(link), link);
    return key(link);
  }

  remove(actor: Actor, id: string) {
    this.#owner(actor);
    this.#pending.delete(id);
    this.#links.delete(id);
    this.#drafts.delete(id);
  }

  #resolve(actor: Actor, target: Target, prefetched?: ReadonlyMap<string, ShelfItem>) {
    const id = target.source;
    const item = prefetched ? (prefetched.get(id) ?? null) : this.#shelf.get({ actor, id });
    if (!item || item.state !== "kept") return null;
    const title = item.title || item.text || item.url || "";
    const author = item.savers[0]?.by;
    if (target.anchor.startsWith("note-")) {
      if (item.kind === "page" ? !item.reference : item.visibility !== "shared") return null;
      const note = workNotes(this.#shelf, actor, id).find(n => "note-" + n.id === target.anchor);
      if (!note || note.currentIndex === null) return null;
      // Notes are not uses. Only a separate citation can establish that relationship.
      return { id, title, author, finding: null, note: note.id, notes: [note], uses: [] };
    }
    if (item.kind !== "page") {
      if (target.anchor || item.visibility !== "shared") return null;
      return { id, title, author, finding: null, notes: workNotes(this.#shelf, actor, id),
        uses: itemUses(this.#shelf, actor, id).uses ?? [] };
    }
    if (!item.reference) return null;
    const page = currentPage(this.#shelf, actor, id);
    if (!page?.body) return null;
    const index = positions(JSON.stringify(page.body)).get(target.anchor);
    if (index == null) return null;
    return { id, title, author, finding: { index, version: page.version, ...page.body.findings[index]! },
      notes: workNotes(this.#shelf, actor, id).filter(n => n.finding === undefined || n.currentIndex === index),
      uses: (itemUses(this.#shelf, actor, id).uses ?? []).filter(u => u.page?.findings?.some(f => f.currentIndex === index)) };
  }

  /** Batch-load items for a list of source IDs in chunks of 2,000 through the store's read filter. */
  #loadItems(actor: Actor, ids: Iterable<string>): Map<string, ShelfItem> {
    const unique = [...new Set(ids)];
    const out = new Map<string, ShelfItem>();
    for (let i = 0; i < unique.length; i += 2000) {
      for (const [id, item] of this.#shelf.getMany({ actor, ids: unique.slice(i, i + 2000) })) out.set(id, item);
    }
    return out;
  }

  /** Batched lightweight eligibility checker matching #resolve without per-source workNotes() or currentPage() SQL. */
  #canResolveChecker(_actor: Actor, items: ReadonlyMap<string, ShelfItem>, targets: Iterable<Target>): (target: Target) => boolean {
    const noteSourceIds = new Set<string>();
    const pageSourceIds = new Set<string>();
    for (const target of targets) {
      const item = items.get(target.source);
      if (!item || item.state !== "kept") continue;
      if (target.anchor.startsWith("note-")) {
        if (item.kind === "page" ? Boolean(item.reference) : item.visibility === "shared") {
          noteSourceIds.add(target.source);
          if (item.kind === "page") pageSourceIds.add(target.source);
        }
      } else if (item.kind === "page" && item.reference) {
        pageSourceIds.add(target.source);
      }
    }
    const pagePosBySource = new Map<string, Map<string, number | null> | null>();
    const pageExists = new Set<string>();
    const queryChunks = <Row>(ids: Set<string>, sqlFor: (ph: string) => string): Row[] => {
      const out: Row[] = [];
      const list = [...ids];
      for (let i = 0; i < list.length; i += 500) {
        const chunk = list.slice(i, i + 500);
        const ph = chunk.map(() => "?").join(",");
        out.push(...(this.#shelf.db.prepare(sqlFor(ph)).all(...chunk) as Row[]));
      }
      return out;
    };
    if (pageSourceIds.size) {
      const rows = queryChunks<{ id: string; doc: unknown }>(
        pageSourceIds,
        (ph) => `SELECT id, CASE WHEN type='research' THEN doc END AS doc FROM pages WHERE id IN (${ph}) AND type IN ('research','report')`,
      );
      for (const r of rows) {
        pageExists.add(r.id);
        pagePosBySource.set(r.id, r.doc != null ? positions(r.doc) : null);
      }
    }
    const notesBySource = new Map<string, Map<string, string | null>>();
    if (noteSourceIds.size) {
      const rows = queryChunks<{ id: string; source_id: string; source_kind: string; finding_key: string | null }>(
        noteSourceIds,
        (ph) => `SELECT id, source_id, source_kind, finding_key FROM article_contributions WHERE source_id IN (${ph})`,
      );
      for (const r of rows) {
        const item = items.get(r.source_id);
        if (!item) continue;
        const expectedKind = item.kind === "page" ? "page" : "item";
        if (r.source_kind !== expectedKind) continue;
        if (expectedKind === "page" && !pageExists.has(r.source_id)) continue;
        let map = notesBySource.get(r.source_id);
        if (!map) { map = new Map(); notesBySource.set(r.source_id, map); }
        map.set(r.id, r.finding_key == null ? null : String(r.finding_key));
      }
    }
    const resolved = new Map<string, boolean>();
    return (target: Target): boolean => {
      const k = target.source + (target.anchor ? "-" + target.anchor : "");
      if (resolved.has(k)) return resolved.get(k)!;
      const item = items.get(target.source);
      let ok = false;
      if (item && item.state === "kept") {
        if (target.anchor.startsWith("note-")) {
          if (item.kind === "page" ? Boolean(item.reference) : item.visibility === "shared") {
            const noteId = target.anchor.slice(5);
            const notes = notesBySource.get(target.source);
            if (notes && notes.has(noteId)) {
              const findingKey = notes.get(noteId)!;
              if (findingKey === null) ok = true;
              else ok = pagePosBySource.get(target.source)?.get(findingKey) != null;
            }
          }
        } else if (item.kind !== "page") {
          ok = !target.anchor && item.visibility === "shared";
        } else if (item.reference) {
          const pos = pagePosBySource.get(target.source);
          ok = pos != null && pos.get(target.anchor) != null;
        }
      }
      resolved.set(k, ok);
      return ok;
    };
  }

  #eligiblePending(eligible: (subject: Subject) => boolean): Array<{ id: string; link: Link; subject: Subject }> {
    return [...this.#pending.entries()].flatMap(([id, link]) => {
      if (this.#links.has(id)) return [];
      const subject = this.#subjects.get(link.subject);
      if (!subject || !eligible(subject)) return [];
      const matches = this.#matches(link.label);
      if (matches.length !== 1 || matches[0]!.id !== link.subject) return [];
      return [{ id, link, subject }];
    });
  }

  /** Batched owner-only pending counts matching ownerView's exact eligibility rules without loading approved links. */
  ownerPendingSummary(actor: Actor, includeArchives = false): { suggestedTopicsCount: number; suggestedLinksCount: number; total: number } {
    this.#owner(actor);
    if (!this.#drafts.size && !this.#pending.size) {
      return { suggestedTopicsCount: 0, suggestedLinksCount: 0, total: 0 };
    }
    const eligible = (subject: Subject) => this.#visible(actor, subject) && (includeArchives || !this.#archived.has(subject.id));
    const draftCandidates = [...this.#drafts.values()].filter(d =>
      !this.#subjects.has(d.subject.id) && !this.#matches(d.subject.name).length,
    );
    const pendingCandidates = this.#eligiblePending(eligible);
    if (!draftCandidates.length && !pendingCandidates.length) {
      return { suggestedTopicsCount: 0, suggestedLinksCount: 0, total: 0 };
    }
    const sourceIds = new Set<string>();
    const targets: Target[] = [];
    for (const d of draftCandidates) for (const l of d.links) { sourceIds.add(l.source); targets.push(l); }
    for (const p of pendingCandidates) { sourceIds.add(p.link.source); targets.push(p.link); }
    const items = this.#loadItems(actor, sourceIds);
    const canResolve = this.#canResolveChecker(actor, items, targets);
    const suggestedTopicsCount = draftCandidates.filter(d => d.links.every(canResolve)).length;
    const suggestedLinksCount = pendingCandidates.filter(p => canResolve(p.link)).length;
    return { suggestedTopicsCount, suggestedLinksCount, total: suggestedTopicsCount + suggestedLinksCount };
  }

  // Bound source resolution on Home. Only consider accepted links, newest additions first.
  highlights(actor: Actor) {
    if (!actor.scopes.includes("shelf:owner")) return [];
    const candidates = [...this.#links.values()].reverse().filter(link => {
      const subject = this.#subjects.get(link.subject)!;
      return !this.#archived.has(subject.id) && this.#visible(actor, subject);
    }).slice(0, 24);
    const items = this.#shelf.getMany({ actor, ids: [...new Set(candidates.map(l => l.source))] });
    return candidates.flatMap(link => {
      const item = items.get(link.source);
      if (!item || item.state !== "kept" || (item.kind === "page" ? !item.reference : item.visibility !== "shared")) return [];
      const subject = this.#subjects.get(link.subject)!;
      const resolved = link.anchor ? this.#resolve(actor, link) : null;
      if (link.anchor && !resolved) return [];
      const fragment = resolved?.note ? "#note-" + resolved.note :
        resolved?.finding ? "#f-" + (resolved.finding.index + 1) : "";
      return [{ subject: subject.id, topic: subject.name, board: "", item, heading: link.heading || "",
        detail: resolved?.notes.find(n => n.id === resolved.note)?.text || resolved?.finding?.claim || link.reason, fragment }];
    });
  }

  // Exact, approved entry points only. A hidden, archived or empty subject must leave no trace.
  entries(actor: Actor, query: string) {
    if (this.#shelf.accessLevel(actor) === "none") return [];
    const matches = new Map<string, string>();
    for (const link of this.#links.values()) {
      const s = this.#subjects.get(link.subject)!;
      if (matches.has(s.id) || this.#archived.has(s.id) || !this.#visible(actor, s) || !matchesSubject(s, query)) continue;
      if (this.#resolve(actor, link)) matches.set(s.id, s.name);
      if (matches.size >= 10) break;
    }
    return [...matches].map(([id, name]) => ({ id, name }));
  }

  view(actor: Actor, includeArchives = false, filter: { subject?: string; source?: string; kind?: string } = {}) {
    if (this.#shelf.accessLevel(actor) === "none") throw Error("Reader required");
    const resolve = (target: Target) => this.#resolve(actor, target);
    const sources = new Map<string, NonNullable<ReturnType<typeof resolve>> & { backlinks: string[] }>();
    const pages = new Map<string, Subject & { archived: boolean; links: (Detail & { id: string; target: string; by: string; reason: string; pinned: boolean })[] }>();
    const checked = new Map<string, ReturnType<typeof resolve>>();
    const selected = new Set<string>();
    const eligible = (subject: Subject) => this.#visible(actor, subject) && (includeArchives || !this.#archived.has(subject.id));
    for (const link of this.#links.values()) {
      const s = this.#subjects.get(link.subject)!;
      if (!eligible(s) || (filter.source && filter.source !== link.source) || (filter.kind && filter.kind !== s.kind)) continue;
      if (filter.subject && !matchesSubject(s, filter.subject)) continue;
      selected.add(link.source + (link.anchor ? "-" + link.anchor : ""));
    }
    for (const link of this.#links.values()) {
      const subject = this.#subjects.get(link.subject)!;
      const archived = this.#archived.has(subject.id);
      if (!eligible(subject)) continue;
      const target = link.source + (link.anchor ? "-" + link.anchor : "");
      if (!selected.has(target)) continue;
      if (!checked.has(target)) checked.set(target, resolve(link));
      const visible = checked.get(target);
      if (!visible) continue;
      if (!sources.has(target)) sources.set(target, { ...visible, backlinks: [] });
      sources.get(target)!.backlinks.push(subject.id);
      if (!pages.has(subject.id)) {
        const { id, kind, name, aliases } = subject;
        pages.set(id, { id, kind, name, aliases: [...aliases], archived, links: [] });
      }
      pages.get(subject.id)!.links.push({ ...details(link), id: key(link), target, by: link.by, reason: link.reason, pinned: link.pinned });
    }
    for (const p of pages.values()) p.links.sort((a, b) => Number(b.pinned) - Number(a.pinned));
    return { pages, sources };
  }

  /** Batch-hydrate a window of targets (<= 20) in O(1) SQL queries without per-source currentPage/workNotes/audit writes. */
  #resolveWindow(
    actor: Actor,
    windowEntries: Array<[string, { link: Link; backlinks: string[] }]>,
    prefetched: ReadonlyMap<string, ShelfItem>,
    includeUses: boolean,
  ) {
    type ResolvedSource = (
      | { id: string; title: string; author: string; finding: null; note: string | undefined; notes: ReturnType<typeof workNotes>; uses: never[] }
      | { id: string; title: string; author: string; finding: null; note?: never; notes: ReturnType<typeof workNotes>; uses: NonNullable<ReturnType<typeof itemUses>["uses"]> }
      | { id: string; title: string; author: string; finding: ResearchPageBody["findings"][number] & { index: number; version: number }; note?: never; notes: ReturnType<typeof workNotes>; uses: NonNullable<ReturnType<typeof itemUses>["uses"]> }
    ) & { backlinks: string[] };
    const sources = new Map<string, ResolvedSource>();
    if (!windowEntries.length) return sources;

    const pageIds = new Set<string>();
    const allIds = new Set<string>();
    for (const [, meta] of windowEntries) {
      const item = prefetched.get(meta.link.source);
      if (!item || item.state !== "kept") continue;
      allIds.add(meta.link.source);
      if (item.kind === "page") pageIds.add(meta.link.source);
    }

    const pagesById = new Map<string, { version: number; body: ResearchPageBody | null; pos: Map<string, number | null> }>();
    if (pageIds.size) {
      const ids = [...pageIds];
      const ph = ids.map(() => "?").join(",");
      const rows = this.#shelf.db.prepare(
        `SELECT id, type, version, CASE WHEN type='research' THEN doc END AS doc FROM pages WHERE id IN (${ph}) AND type IN ('research','report')`,
      ).all(...ids) as Array<{ id: string; type: string; version: number; doc: unknown }>;
      for (const r of rows) {
        const body = r.type === "research" && typeof r.doc === "string" ? (JSON.parse(r.doc) as ResearchPageBody) : null;
        pagesById.set(r.id, { version: Number(r.version), body, pos: positions(r.doc) });
      }
    }

    const notesById = new Map<string, ReturnType<typeof workNotes>>();
    if (allIds.size) {
      const ids = [...allIds];
      const ph = ids.map(() => "?").join(",");
      const rows = this.#shelf.db.prepare(
        `SELECT id, source_id, source_kind, by, at, text, work, finding, version, finding_key FROM article_contributions WHERE source_id IN (${ph}) ORDER BY at, id`,
      ).all(...ids) as Array<{
        id: string; source_id: string; source_kind: string; by: string; at: string;
        text: string; work: string; finding: number | null; version: number | null; finding_key: string | null;
      }>;
      for (const r of rows) {
        const item = prefetched.get(r.source_id);
        if (!item) continue;
        const expectedKind = item.kind === "page" ? "page" : "item";
        if (r.source_kind !== expectedKind) continue;
        if (expectedKind === "page" && !pagesById.has(r.source_id)) continue;
        const at = expectedKind === "page" ? pagesById.get(r.source_id)?.pos : undefined;
        const fk = r.finding_key == null ? null : String(r.finding_key);
        const note = {
          id: String(r.id),
          by: String(r.by),
          at: String(r.at),
          text: String(r.text),
          work: String(r.work),
          ...(r.finding != null ? { finding: Number(r.finding), version: Number(r.version) } : {}),
          ...(fk !== null ? { currentIndex: at?.get(fk) ?? null } : {}),
        };
        const list = notesById.get(r.source_id);
        if (list) list.push(note);
        else notesById.set(r.source_id, [note]);
      }
    }

    const usesCache = new Map<string, ReturnType<typeof itemUses>["uses"]>();
    const usesOf = (id: string) => {
      if (!includeUses) return [];
      let u = usesCache.get(id);
      if (!u) { u = itemUses(this.#shelf, actor, id).uses ?? []; usesCache.set(id, u); }
      return u;
    };

    for (const [target, meta] of windowEntries) {
      const link = meta.link;
      const id = link.source;
      const item = prefetched.get(id);
      if (!item || item.state !== "kept") continue;
      const title = item.title || item.text || item.url || "";
      const author = item.savers[0]?.by;
      const itemNotes = notesById.get(id) ?? [];
      if (link.anchor.startsWith("note-")) {
        if (item.kind === "page" ? !item.reference : item.visibility !== "shared") continue;
        const note = itemNotes.find(n => "note-" + n.id === link.anchor);
        if (!note || note.currentIndex === null) continue;
        sources.set(target, { id, title, author, finding: null, note: note.id, notes: [note], uses: [], backlinks: meta.backlinks });
        continue;
      }
      if (item.kind !== "page") {
        if (link.anchor || item.visibility !== "shared") continue;
        sources.set(target, { id, title, author, finding: null, notes: itemNotes, uses: usesOf(id) ?? [], backlinks: meta.backlinks });
        continue;
      }
      if (!item.reference) continue;
      const page = pagesById.get(id);
      if (!page?.body) continue;
      const index = page.pos.get(link.anchor);
      if (index == null) continue;
      const finding = page.body.findings[index];
      if (!finding) continue;
      sources.set(target, {
        id,
        title,
        author,
        finding: { index, version: page.version, ...finding },
        notes: itemNotes.filter(n => n.finding === undefined || n.currentIndex === index),
        uses: includeUses ? (usesOf(id) ?? []).filter(u => u.page?.findings?.some(f => f.currentIndex === index)) : [],
        backlinks: meta.backlinks,
      });
    }
    return sources;
  }

  // Owner-only view for /wiki: includes valid pending drafts (suggested topics) and pending links alongside approved ones.
  // Never called by MCP shelf_wiki, search entries, Home highlights, or non-owners.
  ownerView(
    actor: Actor,
    includeArchives = false,
    filter: { subject?: string; source?: string; kind?: string; show?: WikiShow; offset?: number; limit?: number; includeUses?: boolean } = {},
  ) {
    this.#owner(actor);
    const show: WikiShow = filter.show ?? "all";
    const targetOf = (link: Target) => link.source + (link.anchor ? "-" + link.anchor : "");
    const eligible = (subject: Subject) => this.#visible(actor, subject) && (includeArchives || !this.#archived.has(subject.id));
    const prefetchIds = new Set<string>();
    const prefetchTargets: Target[] = [];
    for (const d of this.#drafts.values()) for (const l of d.links) { prefetchIds.add(l.source); prefetchTargets.push(l); }
    for (const l of this.#pending.values()) { prefetchIds.add(l.source); prefetchTargets.push(l); }
    if (show === "all" || show === "approved") {
      for (const l of this.#links.values()) {
        const subject = this.#subjects.get(l.subject);
        if (subject && eligible(subject)) { prefetchIds.add(l.source); prefetchTargets.push(l); }
      }
    }
    const prefetched = prefetchIds.size ? this.#loadItems(actor, prefetchIds) : new Map<string, ShelfItem>();
    const canResolve = this.#canResolveChecker(actor, prefetched, prefetchTargets);

    const validDrafts = [...this.#drafts.values()].filter(d =>
      !this.#subjects.has(d.subject.id) &&
      !this.#matches(d.subject.name).length &&
      d.links.every(canResolve),
    );
    const validPending = this.#eligiblePending(eligible).filter(({ link }) => canResolve(link));

    type Candidate = {
      subject: Subject;
      archived: boolean;
      pageSuggested: boolean;
      pageReviewKind?: "draft";
      pageReviewId?: string;
      link: Link;
      linkId: string;
      suggested: boolean;
      reviewKind?: "draft" | "link";
      reviewId?: string;
    };
    const candidates: Candidate[] = [];
    if (show === "all" || show === "suggested") {
      for (const draft of validDrafts) {
        for (const link of draft.links) {
          candidates.push({
            subject: draft.subject,
            archived: false,
            pageSuggested: true,
            pageReviewKind: "draft",
            pageReviewId: draft.subject.id,
            link,
            linkId: key(link),
            suggested: true,
            reviewKind: "draft",
            reviewId: draft.subject.id,
          });
        }
      }
      for (const { id, link, subject } of validPending) {
        candidates.push({
          subject,
          archived: this.#archived.has(subject.id),
          pageSuggested: false,
          link,
          linkId: id,
          suggested: true,
          reviewKind: "link",
          reviewId: id,
        });
      }
    }
    if (show === "all" || show === "approved") {
      for (const link of this.#links.values()) {
        const subject = this.#subjects.get(link.subject)!;
        if (!eligible(subject)) continue;
        candidates.push({
          subject,
          archived: this.#archived.has(subject.id),
          pageSuggested: false,
          link,
          linkId: key(link),
          suggested: false,
        });
      }
    }

    const selected = new Set<string>();
    for (const c of candidates) {
      if ((filter.source && filter.source !== c.link.source) || (filter.kind && filter.kind !== c.subject.kind)) continue;
      if (filter.subject && !matchesSubject(c.subject, filter.subject)) continue;
      selected.add(targetOf(c.link));
    }

    const targetMeta = new Map<string, { link: Link; backlinks: string[] }>();
    const pages = new Map<string, Omit<Subject, "readers"> & {
      archived: boolean;
      suggested: boolean;
      reviewKind?: "draft";
      reviewId?: string;
      links: (Detail & {
        id: string;
        target: string;
        by: string;
        reason: string;
        pinned: boolean;
        suggested: boolean;
        reviewKind?: "draft" | "link";
        reviewId?: string;
      })[];
    }>();

    for (const c of candidates) {
      const target = targetOf(c.link);
      if (!selected.has(target) || !canResolve(c.link)) continue;
      let meta = targetMeta.get(target);
      if (!meta) { meta = { link: c.link, backlinks: [] }; targetMeta.set(target, meta); }
      if (!meta.backlinks.includes(c.subject.id)) meta.backlinks.push(c.subject.id);
      if (!pages.has(c.subject.id)) {
        const { id, kind, name, aliases } = c.subject;
        pages.set(id, {
          id,
          kind,
          name,
          aliases: [...aliases],
          archived: c.archived,
          suggested: c.pageSuggested,
          ...(c.pageReviewKind ? { reviewKind: c.pageReviewKind } : {}),
          ...(c.pageReviewId ? { reviewId: c.pageReviewId } : {}),
          links: [],
        });
      }
      pages.get(c.subject.id)!.links.push({
        ...details(c.link),
        id: c.linkId,
        target,
        by: c.link.by,
        reason: c.link.reason,
        pinned: c.link.pinned,
        suggested: c.suggested,
        ...(c.reviewKind ? { reviewKind: c.reviewKind } : {}),
        ...(c.reviewId ? { reviewId: c.reviewId } : {}),
      });
    }
    for (const p of pages.values()) {
      p.links.sort((a, b) => Number(b.suggested) - Number(a.suggested) || Number(b.pinned) - Number(a.pinned));
    }

    // Hydrate notes/uses/findings in O(1) batched SQL only for the requested page window (APP-232 / APP-235).
    const allTargets = [...targetMeta.entries()];
    const offset = filter.offset ?? 0;
    const windowEntries = filter.limit !== undefined ? allTargets.slice(offset, offset + filter.limit) : allTargets;
    const totalSources = allTargets.length;
    const sources = this.#resolveWindow(actor, windowEntries, prefetched, filter.includeUses !== false);
    const itemsById = new Map<string, ShelfItem>();
    for (const s of sources.values()) {
      const it = prefetched.get(s.id);
      if (it) itemsById.set(s.id, it);
    }
    return {
      pages,
      sources,
      itemsById,
      totalSources,
      suggestedTopicsCount: validDrafts.length,
      suggestedLinksCount: validPending.length,
    };
  }
}

export type WikiShow = "all" | "approved" | "suggested";

import type { ResearchPageBody, ShelfItem, ShelfWikiInput, ShelfWikiManageInput, ShelfWikiSuggestInput } from "../generated/types.ts";
import { ShelfError } from "../store/index.ts";
import { thirdParty } from "../tools/third-party.ts";

function buildWikiPayload<P extends { links: { target: string }[] }, S extends Record<string, unknown>>(
  pages: Map<string, P>,
  entries: Array<[string, S]>,
  offset: number,
  total: number,
) {
  const keys = new Set(entries.map(([target]) => target));
  return {
    pages: [...pages.values()].flatMap(page => {
      const links = page.links.filter(l => keys.has(l.target));
      return links.length ? [{ ...page, links }] : [];
    }),
    sources: entries.map(([target, source]) => ({ target, ...source })),
    ...(offset + entries.length < total ? { next: offset + entries.length } : {}),
    thirdParty: thirdParty(["pages", "sources"]),
  };
}

export function readWiki(shelf: Shelf, actor: Actor, input: ShelfWikiInput) {
  const offset = input.offset ?? 0;
  const { pages, sources } = new Wiki(shelf).view(actor, input.includeArchives, input);
  return buildWikiPayload(pages, [...sources].slice(offset, offset + 20), offset, sources.size);
}

export function readOwnerWiki(shelf: Shelf, actor: Actor, input: ShelfWikiInput & { show?: WikiShow; includeUses?: boolean } = {}) {
  const offset = input.offset ?? 0;
  const { pages, sources, itemsById, totalSources, suggestedTopicsCount, suggestedLinksCount } = new Wiki(shelf).ownerView(
    actor,
    input.includeArchives,
    { ...input, offset, limit: 20 },
  );
  return {
    ...buildWikiPayload(pages, [...sources], offset, totalSources),
    itemsById,
    suggestedTopicsCount,
    suggestedLinksCount,
  };
}

export function readOwnerWikiSummary(shelf: Shelf, actor: Actor, includeArchives = false) {
  return new Wiki(shelf).ownerPendingSummary(actor, includeArchives);
}

function checkRevision(shelf: Shelf, actor: Actor, link: { source?: string; version?: number }) {
  if (link.version !== undefined && currentPage(shelf, actor, link.source!)?.version !== link.version)
    throw new ShelfError("conflict", "Read the current finding before linking it.");
}

export function suggestWiki(shelf: Shelf, actor: Actor, a: ShelfWikiSuggestInput) {
  return Wiki.change(shelf, wiki => {
    for (const link of a.links) checkRevision(shelf, actor, link);
    let submitted = false;
    for (const link of a.links) {
      if (wiki.suggest(actor, a.label, link.source, link.reason, link.index, link)) submitted = true;
    }
    return { submitted: submitted || !!wiki.discover(actor, a.kind, a.label, a.links) };
  });
}

export function reviewWikiSuggestion(shelf: Shelf, actor: Actor, action: "accept" | "approve" | "dismiss", id: string): boolean {
  return Wiki.change(shelf, wiki => {
    if (!wiki.hasSuggestion(actor, action, id)) return false;
    if (action === "dismiss") return wiki.dismissSuggestion(actor, id);
    if (action === "accept") wiki.acceptIndex(actor, id);
    else wiki.approve(actor, id);
    return true;
  });
}

export function manageWiki(shelf: Shelf, actor: Actor, a: ShelfWikiManageInput) {
  const result = { ok: true, thirdParty: thirdParty(["drafts", "pending"]) };
  return Wiki.change(shelf, wiki => {
    const id = a.id!;
    if ((a.action !== "review" && !id) || (a.action === "define" && (!a.kind || !a.name)) ||
        (a.action === "pin" && (!a.source || !a.reason))) throw new ShelfError("invalid", "Missing fields for this operation.");
    switch (a.action) {
      case "define":
        wiki.define(actor, { id, name: a.name!, aliases: a.aliases ?? [], kind: a.kind!, ...(a.readers ? { readers: a.readers } : {}) });
        break;
      case "pin":
        checkRevision(shelf, actor, a);
        return { ...result, id: wiki.pin(actor, id, a.source!, a.reason!, a.index, a) };
      case "review": return { ...result, pending: wiki.pending(actor), drafts: wiki.review(actor) };
      case "approve": wiki.approve(actor, id); break;
      case "accept": wiki.acceptIndex(actor, id); break;
      case "archive": case "restore": wiki.archive(actor, id, a.action === "archive"); break;
      case "remove": wiki.remove(actor, id); break;
    }
    return result;
  });
}
