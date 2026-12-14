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
type Link = Target & { subject: string; reason: string; by: string; pinned: boolean };
const normalize = (s: string) => s.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
const key = (l: Target & { subject: string }) => createHash("sha256").update(JSON.stringify([l.subject, l.source, l.anchor])).digest("hex");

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

  #owner(actor: Actor) {
    if (this.#shelf.accessLevel(actor) !== "write" || actor.handle !== this.#shelf.ownerHandle ||
        !actor.scopes.includes("shelf:owner")) throw Error("Owner required");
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

  #target(actor: Actor, source: string, index?: number) {
    if (this.#shelf.accessLevel(actor) === "none") return null;
    const item = this.#shelf.get({ actor, id: source });
    if (!item || item.state !== "kept") return null;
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
    inputs: { source: string; index?: number; reason: string }[]) {
    if (this.#shelf.accessLevel(actor) === "none" || !(actor.scopes.includes("shelf:curate") || actor.scopes.includes("shelf:owner"))) throw Error("Curator required");
    if (!normalize(label) || this.#matches(label).length || inputs.length > 40) return undefined;
    const id = kind + "-" + createHash("sha256").update(normalize(label)).digest("hex").slice(0, 20);
    const links = new Map<string, Link>();
    for (const input of inputs) {
      const target = this.#target(actor, input.source, input.index);
      if (target && input.reason.trim()) links.set(input.source,
        { ...target, by: actor.handle, subject: id, reason: input.reason, pinned: false });
    }
    if (links.size < 2) return undefined;
    if (!this.#drafts.has(id)) this.#drafts.set(id, {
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
  suggest(actor: Actor, label: string, source: string, reason: string, index?: number) {
    if (this.#shelf.accessLevel(actor) === "none" || !(actor.scopes.includes("shelf:curate") || actor.scopes.includes("shelf:owner"))) throw Error("Curator required");
    const matches = this.#matches(label);
    const target = this.#target(actor, source, index);
    if (!target || matches.length !== 1 || !this.#visible(actor, matches[0]!) || !reason.trim()) return undefined;
    const link = { ...target, subject: matches[0]!.id, reason, by: actor.handle, pinned: false };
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

  pin(actor: Actor, subject: string, source: string, reason: string, index?: number) {
    this.#owner(actor);
    const target = this.#target(actor, source, index);
    if (!target || !this.#subjects.has(subject) || !reason.trim()) throw Error("Unavailable source or subject");
    const link = { ...target, subject, reason, by: actor.handle, pinned: true };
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

  view(actor: Actor, includeArchives = false, filter: { subject?: string; source?: string; kind?: string } = {}) {
    if (this.#shelf.accessLevel(actor) === "none") throw Error("Reader required");
    const resolve = (target: Target) => this.#resolve(actor, target);
    const sources = new Map<string, NonNullable<ReturnType<typeof resolve>> & { backlinks: string[] }>();
    const pages = new Map<string, Subject & { archived: boolean; links: { id: string; target: string; by: string; reason: string; pinned: boolean }[] }>();
    const checked = new Map<string, ReturnType<typeof resolve>>();
    const selected = new Set<string>();
    const eligible = (subject: Subject) => this.#visible(actor, subject) && (includeArchives || !this.#archived.has(subject.id));
    for (const link of this.#links.values()) {
      const s = this.#subjects.get(link.subject)!;
      if (!eligible(s) || (filter.source && filter.source !== link.source) || (filter.kind && filter.kind !== s.kind)) continue;
      if (filter.subject && filter.subject !== s.id && ![s.name, ...s.aliases].some(n => normalize(n) === normalize(filter.subject!))) continue;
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
      pages.get(subject.id)!.links.push({ id: key(link), target, by: link.by, reason: link.reason, pinned: link.pinned });
    }
    for (const p of pages.values()) p.links.sort((a, b) => Number(b.pinned) - Number(a.pinned));
    return { pages, sources };
  }
}

import type { ShelfWikiInput, ShelfWikiManageInput, ShelfWikiSuggestInput } from "../generated/types.ts";
import { ShelfError } from "../store/index.ts";
import { thirdParty } from "../tools/third-party.ts";

export function readWiki(shelf: Shelf, actor: Actor, input: ShelfWikiInput) {
  const { pages, sources } = new Wiki(shelf).view(actor, input.includeArchives, input);
  const start = input.offset ?? 0;
  const slice = [...sources].slice(start, start + 20);
  const keys = new Set(slice.map(([target]) => target));
  return {
    pages: [...pages.values()].flatMap(page => {
      const links = page.links.filter(l => keys.has(l.target));
      return links.length ? [{ ...page, links }] : [];
    }),
    sources: slice.map(([target, source]) => ({ target, ...source })),
    ...(start + slice.length < sources.size ? { next: start + slice.length } : {}),
    thirdParty: thirdParty(["pages", "sources"]),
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
      if (wiki.suggest(actor, a.label, link.source, link.reason, link.index)) submitted = true;
    }
    return { submitted: submitted || !!wiki.discover(actor, a.kind, a.label, a.links) };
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
        return { ...result, id: wiki.pin(actor, id, a.source!, a.reason!, a.index) };
      case "review": return { ...result, pending: wiki.pending(actor), drafts: wiki.review(actor) };
      case "approve": wiki.approve(actor, id); break;
      case "accept": wiki.acceptIndex(actor, id); break;
      case "archive": case "restore": wiki.archive(actor, id, a.action === "archive"); break;
      case "remove": wiki.remove(actor, id); break;
    }
    return result;
  });
}
