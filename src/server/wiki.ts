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

  #resolve(actor: Actor, target: Target) {
    const id = target.source;
    const item = this.#shelf.get({ actor, id });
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

  // Owner-only view for /wiki: includes valid pending drafts (suggested topics) and pending links alongside approved ones.
  // Never called by MCP shelf_wiki, search entries, Home highlights, or non-owners.
  ownerView(
    actor: Actor,
    includeArchives = false,
    filter: { subject?: string; source?: string; kind?: string; show?: WikiShow } = {},
  ) {
    this.#owner(actor);
    const show: WikiShow = filter.show ?? "all";
    const resolve = (target: Target) => this.#resolve(actor, target);
    const checked = new Map<string, ReturnType<typeof resolve>>();
    const resolveTarget = (targetKey: string, target: Target) => {
      if (!checked.has(targetKey)) checked.set(targetKey, resolve(target));
      return checked.get(targetKey);
    };
    const targetOf = (link: Target) => link.source + (link.anchor ? "-" + link.anchor : "");
    const eligible = (subject: Subject) => this.#visible(actor, subject) && (includeArchives || !this.#archived.has(subject.id));

    const validDrafts = [...this.#drafts.values()].filter(d =>
      !this.#subjects.has(d.subject.id) &&
      !this.#matches(d.subject.name).length &&
      d.links.every(link => Boolean(resolveTarget(targetOf(link), link))),
    );
    const validPending = [...this.#pending.entries()].flatMap(([id, link]) => {
      if (this.#links.has(id)) return [];
      const subject = this.#subjects.get(link.subject);
      if (!subject || !eligible(subject)) return [];
      const matches = this.#matches(link.label);
      if (matches.length !== 1 || matches[0]!.id !== link.subject) return [];
      if (!resolveTarget(targetOf(link), link)) return [];
      return [{ id, link, subject }];
    });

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

    const sources = new Map<string, NonNullable<ReturnType<typeof resolve>> & { backlinks: string[] }>();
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
      if (!selected.has(target)) continue;
      const visible = resolveTarget(target, c.link);
      if (!visible) continue;
      if (!sources.has(target)) sources.set(target, { ...visible, backlinks: [] });
      const backlinks = sources.get(target)!.backlinks;
      if (!backlinks.includes(c.subject.id)) backlinks.push(c.subject.id);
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
    return {
      pages,
      sources,
      suggestedTopicsCount: validDrafts.length,
      suggestedLinksCount: validPending.length,
    };
  }
}

export type WikiShow = "all" | "approved" | "suggested";

import type { ShelfWikiInput, ShelfWikiManageInput, ShelfWikiSuggestInput } from "../generated/types.ts";
import { ShelfError } from "../store/index.ts";
import { thirdParty } from "../tools/third-party.ts";

function paginateWiki<P extends { links: { target: string }[] }, S extends Record<string, unknown>>(
  pages: Map<string, P>,
  sources: Map<string, S>,
  offset = 0,
) {
  const slice = [...sources].slice(offset, offset + 20);
  const keys = new Set(slice.map(([target]) => target));
  return {
    pages: [...pages.values()].flatMap(page => {
      const links = page.links.filter(l => keys.has(l.target));
      return links.length ? [{ ...page, links }] : [];
    }),
    sources: slice.map(([target, source]) => ({ target, ...source })),
    ...(offset + slice.length < sources.size ? { next: offset + slice.length } : {}),
    thirdParty: thirdParty(["pages", "sources"]),
  };
}

export function readWiki(shelf: Shelf, actor: Actor, input: ShelfWikiInput) {
  const { pages, sources } = new Wiki(shelf).view(actor, input.includeArchives, input);
  return paginateWiki(pages, sources, input.offset ?? 0);
}

export function readOwnerWiki(shelf: Shelf, actor: Actor, input: ShelfWikiInput & { show?: WikiShow } = {}) {
  const { pages, sources, suggestedTopicsCount, suggestedLinksCount } = new Wiki(shelf).ownerView(
    actor,
    input.includeArchives,
    input,
  );
  return {
    ...paginateWiki(pages, sources, input.offset ?? 0),
    suggestedTopicsCount,
    suggestedLinksCount,
  };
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
