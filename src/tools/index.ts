import { studyError } from "../store/study-check.ts";
import type { WorkerPage } from "../store/page-doc.ts";
import { verifyHandoff } from "../server/handoff.ts";
import { Wiki, manageWiki, readWiki, suggestWiki } from "../server/wiki.ts";
import { bytes } from "../store/workers.ts";
import type { ItemFiles } from "../store/files.ts";
// The shelf's MCP tools: thin adapters over the store (src/store). Every rule (who may write, review or see what;
// dedupe; states; imports) is the store's, and every read goes through its one read filter. A tool here only shapes
// arguments in (a Pacific day for a bare date, a short link expanded) and results out (thirdParty, mentions, the echo).
import { tagIdemKey, type Mentions } from "../mentions/index.ts";
import { tools as contractTools, vocabulary, type ShelfTool, type ShelfToolName } from "../generated/contract.ts";
import type { SaveEcho, ShelfItem } from "../generated/types.ts";
import { normalizeUrl, ShelfError, type Actor, type SaveInput, type SaveResult, type Shelf } from "../store/index.ts";
import { evidenceNote, needsVisual } from "../store/evidence.ts";
import { importScope } from "../store/keys.ts";
import { addContribution, articleQueue, saveArticle, workNotes } from "../server/articles.ts";
import { itemUses, recordCitations, setItemLife } from "../server/citations.ts";
import { pacificFilters } from "../server/dates.ts";
import { OAuthStore } from "../server/oauth/store.ts";
import type { ShelfResolver } from "../server/resolve.ts";
import { readResearch } from "../server/research.ts";
import { ARTICLE_FIELDS, DESCRIPTION_NOTE, PAGE_FIELDS, RESEARCH_FIELDS, thirdParty } from "./third-party.ts";

export interface MentionQueue {
  /** queueMentions over the shelf's db, with the configured known handles. notBefore holds the send until then (a
   *  handoff from the owner's page waits out its undo window). */
  queue(input: { itemId: string; itemTitle?: string | undefined; handles: readonly string[]; taggedBy: string; note?: string | undefined; idemKey: string; notBefore?: number | undefined }): Mentions;
  /** Starts a drain now (the worker's kick). */
  kick(): void;
  /** Drops the rows still queued under an idempotency key's prefix (a handoff taken back before it was sent). */
  cancel?(idemPrefix: string): number;
  /** After a cancel: whether a row under that prefix is left (sent, tried or already due), so the handle was told. */
  told?(idemPrefix: string): boolean;
}

export interface ToolContext {
  files?: ItemFiles | undefined;
  fileBase?: string | undefined;
  shelf: Shelf;
  actor: Actor;
  mentions: MentionQueue;
  resolver?: ShelfResolver | undefined;
  /** Called after a save created or changed an item (the in-process enrichment worker's nudge). */
  onSaved?: (() => void) | undefined;
  /** A page's link from its id: <the shelf's public address>/p/<id> (APP-72). */
  pageUrl?: ((id: string) => string) | undefined;
  mediaBases?: readonly string[] | undefined;
}

type Args = Record<string, any>;
type Run = (ctx: ToolContext, args: Args) => unknown | Promise<unknown>;

/** Tools whose result carries saved third-party text; their descriptions say so. */
const CARRIES_THIRD_PARTY: ReadonlySet<ShelfToolName> = new Set([
  "shelf_save", "shelf_save_many", "shelf_search", "shelf_get", "shelf_get_many", "shelf_recent", "shelf_tag", "shelf_set_visibility", "shelf_context",
  "shelf_wiki", "shelf_wiki_manage", "shelf_board_items", "shelf_uses", "shelf_keys", "shelf_article_queue",
]);

const isOwner = (shelf: Shelf, actor: Actor) => actor.scopes.includes("shelf:owner") && actor.handle === shelf.ownerHandle;

/** Whether a key reaches a tool: the store's own access level for read and write, the owner rule for owner tools, for
 * the janitor's curate tools the owner or a key holding shelf:curate that may read the shelf, and for shelf_page_save
 * any key the store lets save pages. A shelf:page key can search and get only its own pages. */
export function reaches(shelf: Shelf, actor: Actor, tool: Pick<ShelfTool, "scope" | "name">): boolean {
  if (!shelf.workers.allows(actor.keyName, tool.name)) return false;
  if (tool.scope === "shelf:owner") return isOwner(shelf, actor);
  if (tool.scope === "shelf:curate") return isOwner(shelf, actor) || (actor.scopes.includes("shelf:curate") && shelf.accessLevel(actor) !== "none");
  if (tool.scope === "shelf:page") return shelf.savesPages(actor);
  if ((tool.name === "shelf_get" || tool.name === "shelf_search") && shelf.pageRead(actor) !== "none") return true;
  const level = shelf.accessLevel(actor);
  return tool.scope === "shelf:write" ? level === "write" : level !== "none";
}

export function describeTool(tool: ShelfTool): string {
  return CARRIES_THIRD_PARTY.has(tool.name) ? `${tool.description} ${DESCRIPTION_NOTE}` : tool.description;
}

// ---------------------------------------------------------------- saving

const pick = (a: Args, keys: readonly string[]) => Object.fromEntries(keys.filter((k) => a[k] !== undefined).map((k) => [k, a[k]]));
const ENTRY_KEYS = ["url", "text", "note", "for", "tags"] as const;

/** A short link on the resolver's hosts, expanded; anything else as given (the store refuses other short links). */
async function expand(ctx: ToolContext, url: unknown): Promise<unknown> {
  if (typeof url !== "string" || !ctx.resolver?.handles(url)) return url;
  try {
    return await ctx.resolver.resolve(url);
  } catch {
    throw new ShelfError("needs-resolve", "couldn't expand the short link; send the full link");
  }
}

/** Your own save, echoed: only what you sent, never anything about the item already on the shelf (decision a). */
function echoOf(input: SaveInput): SaveEcho {
  let url: string | undefined;
  try {
    url = typeof input.url === "string" ? normalizeUrl(input.url).url : undefined;
  } catch {
    url = undefined;
  }
  return {
    kind: "link",
    ...(url ? { url } : {}),
    ...(input.note ? { note: input.note } : {}),
    for: [...(input.for ?? [])],
    tags: [...(input.tags ?? [])],
    state: "suggested",
  };
}

/** Mentions for a save's for list and its newly added tags (decision c). */
function saveMentions(ctx: ToolContext, input: SaveInput, r: SaveResult): Mentions | undefined {
  if (!input.for?.length && !input.tags?.length) return undefined;
  const item = r.item;
  if (!item || r.outcome === "already-saved") return { queued: [], unknown: [] };
  // The saver entry this call wrote, and the tags written with it (same saver, same instant).
  const by = input.onBehalfOf ?? ctx.actor.handle;
  const saver = item.savers.find((s) => s.by === by);
  const newTags = saver ? item.tags.filter((t) => t.by === by && t.at === saver.at && input.tags?.includes(t.handle)).map((t) => t.handle) : [];
  const handles = [...new Set([...(input.for ?? []), ...newTags])];
  if (!handles.length) return { queued: [], unknown: [] };
  const m = ctx.mentions.queue({
    itemId: item.id, itemTitle: item.title, handles, taggedBy: ctx.actor.handle, note: input.note,
    idemKey: tagIdemKey({ itemId: item.id, taggedBy: ctx.actor.handle, handles, note: input.note }),
  });
  if (m.queued.length) ctx.mentions.kick();
  return m;
}

function shapeSave(ctx: ToolContext, input: SaveInput, r: SaveResult) {
  if (r.hidden || !r.item) return { outcome: "created" as const, echo: echoOf(input) };
  const mentions = saveMentions(ctx, input, r);
  return { outcome: r.outcome, item: r.item, ...(mentions ? { mentions } : {}) };
}

/** onBehalfOf without importRun: start a run for this call, when the key may import from that source at all. */
function importRunFor(ctx: ToolContext, a: Args): string | undefined {
  if (a.importRun !== undefined) return a.importRun;
  if (a.onBehalfOf === undefined || typeof a.source !== "string" || !ctx.actor.scopes.includes(importScope(a.source))) return undefined;
  return ctx.shelf.startImport({ actor: ctx.actor, source: a.source });
}

export async function saveOne(ctx: ToolContext, a: Args) {
  const importRun = importRunFor(ctx, a);
  const input: SaveInput = { ...pick(a, [...ENTRY_KEYS, "source", "onBehalfOf"]), ...(importRun ? { importRun } : {}) } as SaveInput;
  if (input.url !== undefined) input.url = (await expand(ctx, input.url)) as string;
  const r = ctx.shelf.save({ actor: ctx.actor, ...input });
  if (r.outcome !== "already-saved") ctx.onSaved?.();
  return { ...shapeSave(ctx, { ...input, url: a.url }, r), ...(importRun && a.onBehalfOf ? { importRun } : {}) };
}

async function saveMany(ctx: ToolContext, a: Args) {
  const importRun = importRunFor(ctx, a);
  const shared = { ...pick(a, ["source", "onBehalfOf"]), ...(importRun ? { importRun } : {}) };
  const entries: SaveInput[] = [];
  const expandErrors = new Map<number, ShelfError>();
  for (const [i, e] of (a.items as Args[]).entries()) {
    const entry = { ...pick(e, ENTRY_KEYS), ...shared } as SaveInput;
    try {
      if (entry.url !== undefined) entry.url = (await expand(ctx, entry.url)) as string;
    } catch (err) {
      if (err instanceof ShelfError) expandErrors.set(i, err);
      else throw err;
    }
    entries.push(entry);
  }
  const results = ctx.shelf.saveMany({ actor: ctx.actor, items: entries });
  let changed = false;
  const out = results.map((r, index) => {
    const failed = expandErrors.get(index);
    if (failed) return { index, ok: false, error: { code: failed.code, message: failed.message } };
    if (!r.ok) return { index, ok: false, error: r.error };
    if (r.outcome !== "already-saved") changed = true;
    const original = { ...entries[index]!, url: (a.items as Args[])[index]!.url };
    return { index, ok: true, ...shapeSave(ctx, original, r) };
  });
  if (changed) ctx.onSaved?.();
  return { results: out, ...(importRun && a.onBehalfOf ? { importRun } : {}), thirdParty: thirdParty() };
}

// ---------------------------------------------------------------- the context pack

interface ContextItem {
  id: string; kind: ShelfItem["kind"]; title?: string; url?: string; text?: string; description?: string; type?: string; why?: string;
  digest?: ShelfItem["digest"];
  answer?: string;
  topics: string[]; savedBy: string[]; celloNotes: string[];
}

function compact(shelf: Shelf, item: ShelfItem, includeDigest = false): ContextItem {
  const owner = shelf.ownerHandle;
  const notes = [...item.savers.filter((s) => s.by === owner).map((s) => s.note), ...item.tags.filter((t) => t.by === owner).map((t) => t.note)];
  return {
    id: item.id,
    kind: item.kind,
    ...(item.title ? { title: item.title } : {}),
    ...(item.url ? { url: item.url } : {}),
    ...(item.text ? { text: item.text } : {}),
    ...(item.description ? { description: item.description } : {}),
    ...(item.classifiers ? { type: item.classifiers.type, why: item.classifiers.why } : {}),
    ...(includeDigest && item.digest ? { digest: item.digest } : {}),
    // A chosen research reference (APP-119): its short answer (an agent's words), never its document.
    ...(item.kind === "page" && item.body ? { answer: item.body.slice(0, 400) } : {}),
    topics: item.classifiers ? [...item.classifiers.topics] : [],
    savedBy: [...new Set(item.savers.map((s) => s.by))],
    celloNotes: notes.filter((n): n is string => !!n).slice(0, 40),
  };
}

function subjectFilter(ctx: ToolContext, a: Args) {
  if (!a.subject && !a.subjectKind) return {};
  if (ctx.shelf.accessLevel(ctx.actor) === "none") return { linkedIds: [] };
  const wiki = new Wiki(ctx.shelf);
  const view = wiki.view(ctx.actor, false, { subject: a.subject, kind: a.subjectKind });
  return { linkedIds: [...new Set([...view.sources.values()].map(source => source.id))] };
}

async function context(ctx: ToolContext, a: Args) {
  const policy = ctx.shelf.workers.policy;
  const focused = a.profile === policy.profile || ctx.shelf.workers.bound(ctx.actor.keyName);
  const limit: number = focused ? Math.min(a.limit ?? policy.start, policy.expandTo) : a.limit ?? 20;
  const base = { ...subjectFilter(ctx, a), state: ["kept"] as const, ...(a.topic ? { topic: a.topic } : {}) };
  // Only the query embedding is shared across the three independently filtered
  // searches. Never retain queries, hits or access checks across tool calls.
  const queryVectors = new Map<string, Float32Array>();
  const passages = new Map<string, string>();
  const fetch = async (extra: Args): Promise<ShelfItem[]> => a.q
    ? (await ctx.shelf.search({ actor: ctx.actor, q: a.q, ...base, ...extra, limit }, "context", queryVectors)).hits.map((h) => {
        if (h.evidence && h.snippet) passages.set(h.item.id, h.snippet);
        return h.item;
      })
    : ctx.shelf.recent({ actor: ctx.actor, ...base, ...extra, limit }).items;
  const lists = a.for ? [await fetch({ for: a.for }), await fetch({ taggedTo: a.for }), await fetch({})] : [await fetch({})];
  const seen = new Set<string>();
  const items: ContextItem[] = [];
  let limited = false;
  for (const it of lists.flat()) {
    if (items.length >= limit || seen.has(it.id) || it.state !== "kept") continue;
    seen.add(it.id);
    const passage = passages.get(it.id);
    const record = { ...compact(ctx.shelf, it, a.includeDigest === true), ...(passage ? { passage } : {}) };
    if (focused && bytes([...items, record]) > policy.maxEvidenceBytes) { limited = true; break; }
    items.push(record);
  }
  const pageFields = items.some((i) => i.kind === "page") ? ["answer"] : [];
  return { items, ...(focused ? { calibration: { policyVersion: policy.policyVersion, bytes: bytes(items),
    expanded: items.length > policy.start, limited } } : {}), thirdParty: thirdParty([...pageFields, ...(passages.size ? ["passage"] : []), "title", "description", "why", "digest.data.hook", "digest.data.beats", "digest.data.transcript", "digest.data.onScreenText", "digest.data.format", "digest.data.whyItWorks"]) };
}

// ---------------------------------------------------------------- pages (APP-72)

/** The thirdParty block for a result: a page's title and body are an agent's words, named too when a page is in it. */
const partyFor = (items: readonly ShelfItem[], extra: readonly string[] = []) =>
  thirdParty([...thirdParty().fields, ...extra, ...(items.some((i) => i.kind === "page") ? PAGE_FIELDS : [])]);

const MARKDOWN_PAGE_KEYS = new Set(["title", "body", "ticket", "images"]);

/** A Markdown page's cross-field rule, which the flat input schema can't hold: none of the research fields, and a text
 *  body. Also run by the legacy REST routes, so a page without type is never broadened or silently trimmed. */
export function markdownPageError(a: Args): string | null {
  const extra = Object.keys(a).find((k) => !MARKDOWN_PAGE_KEYS.has(k));
  if (extra !== undefined) return `${extra.slice(0, 40)}: only with type research`;
  if (typeof a.body !== "string") return "body: Markdown text, or send type research";
  return null;
}

function checkStudy(ctx: ToolContext, page: unknown) {
  const error = studyError(page);
  if (error) throw new ShelfError("invalid", error);
  ctx.shelf.checkStudyImages(ctx.actor, page as Extract<WorkerPage, { type: "research" }>, ctx.mediaBases ?? []);
}

/** Saves a page and answers its id and link (the shelf's public address, then /p/<id>). A typed research page goes
 *  through the store's saveTypedPage, which checks the whole WorkerPage contract, its media and the saving key; the MCP
 *  server already caps this tool's arguments at 512 KiB. */
export function savePage(ctx: ToolContext, a: Args): { id: string; url: string; ticket?: string; version?: number } {
  if (a.type !== undefined) {
    if (a.type !== "research") throw new ShelfError("invalid", "type: research, or leave it out for Markdown");
    const { id, expectedVersion, ...page } = a;
    if ((id === undefined) !== (expectedVersion === undefined)) throw new ShelfError("invalid", "Provide id and expectedVersion together.");
    if (id !== undefined) checkStudy(ctx, page);
    const p = ctx.shelf.saveTypedPage({ actor: ctx.actor, page, id, expectedVersion, ...(ctx.mediaBases ? { mediaBases: ctx.mediaBases } : {}) });
    return { id: p.id, version: p.version, url: ctx.pageUrl ? ctx.pageUrl(p.id) : `/p/${p.id}`, ...(p.ticket ? { ticket: p.ticket } : {}) };
  }
  const shape = markdownPageError(a);
  if (shape) throw new ShelfError("invalid", shape);
  const item = ctx.shelf.savePage({ actor: ctx.actor, title: a.title, body: a.body, ...(ctx.mediaBases ? { mediaBases: ctx.mediaBases } : {}), ...(a.ticket !== undefined ? { ticket: a.ticket } : {}), ...(a.images !== undefined ? { images: a.images } : {}) });
  const url = ctx.pageUrl ? ctx.pageUrl(item.id) : `/p/${item.id}`;
  return { id: item.id, url, ...(item.ticket ? { ticket: item.ticket } : {}) };
}

// ---------------------------------------------------------------- the table

const READ_FILTER_KEYS = ["kind", "type", "topic", "source", "savedBy", "notSavedBy", "for", "taggedTo", "board", "state", "since", "until", "limit"] as const;

const requireFiles = (ctx: ToolContext) => {
  if (!ctx.files) throw new ShelfError("files-off", "files are off");
  return ctx.files;
};
function getOne(ctx: ToolContext, a: Args) {
  const item = ctx.shelf.get({ actor: ctx.actor, id: a.id });
  if (!item) return { id: a.id, notFound: true, thirdParty: thirdParty() };
  if (a.handoff && (a.finding !== undefined || item.kind !== "page")) throw new ShelfError("invalid", "Use a whole walkthrough for a handoff.");
  if (a.edit && (a.finding !== undefined || a.handoff || !ctx.shelf.workers.allows(ctx.actor.keyName, "shelf_page_save")))
    throw new ShelfError("invalid", "Request a whole study with the original editing key.");
  const edit = a.edit ? ctx.shelf.studyDraft(ctx.actor, a.id) : undefined;
  const handoff = a.handoff ? { handoff: verifyHandoff(ctx.shelf, ctx.actor, a.id, a.handoff) } : {};
  let additions = workNotes(ctx.shelf, ctx.actor, item.id);
  if (item.kind === "page") {
    const research = readResearch(ctx.shelf, ctx.actor, item.id, a.finding);
    // One finding: only the notes on the whole page and those whose finding is that finding now, exactly.
    if (research && a.finding !== undefined) additions = additions.filter((n) => n.finding === undefined || n.currentIndex === a.finding);
    const fields = additions.length ? ["additions.text", "additions.work"] : [];
    if (edit && edit.version !== research?.version) throw new ShelfError("conflict", "Study changed. Read it again before editing.");
    if (research) return { item, research, ...(edit ? { draft: edit.draft } : {}), ...handoff, ...(additions.length ? { additions } : {}), thirdParty: partyFor([item], [...RESEARCH_FIELDS, ...(a.edit ? ["draft"] : []), ...(research.practice ? ["research.practice"] : []), ...fields]) };
  }
  const notes = additions.length ? { additions } : {};
  const fields = additions.length ? ["additions.text", "additions.work"] : [];
  if (a.finding !== undefined) throw new ShelfError("invalid", "finding: only on a research page");
  // Opening an item handed to this key's handle picks it up (spec part 17); an item handed to no one records nothing.
  // The note is a side effect: if it fails, the read still answers, and the log names the item by id only.
  if (item.kind !== "page" && !ctx.shelf.workers.bound(ctx.actor.keyName)) {
    try {
      ctx.shelf.pickUp({ actor: ctx.actor, id: item.id, via: "get" });
    } catch (err) {
      console.error(JSON.stringify({ kind: "shelf_pickup_error", tool: "shelf_get", id: item.id, error: err instanceof Error ? err.name : "unknown" }));
    }
  }
  return { item, ...notes, thirdParty: partyFor([item], fields) };
}

const RUN: Record<ShelfToolName, Run> = {
  shelf_attach: (ctx, a) => requireFiles(ctx).fromUrl(ctx.actor, a.id, a.url),
  shelf_upload_link: (ctx, a) => {
    const link = requireFiles(ctx).uploadLink(ctx.actor, a.id, ctx.fileBase ?? "http://localhost");
    return { ...link, curl: `curl --fail --request PUT --data-binary @file '${link.uploadUrl}'` };
  },
  shelf_save: async (ctx, a) => ({ ...(await saveOne(ctx, a)), thirdParty: thirdParty() }),
  shelf_save_many: saveMany,
  shelf_search: async (ctx, a) => {
    const r = await ctx.shelf.search({ actor: ctx.actor, q: a.q, ...subjectFilter(ctx, a), ...(a.mode ? { mode: a.mode } : {}), ...pacificFilters(pick(a, READ_FILTER_KEYS)) });
    const subjects = Object.keys(a).every(k => ["q", "limit", "mode"].includes(k)) && a.mode !== "meaning"
      ? new Wiki(ctx.shelf).entries(ctx.actor, a.q) : [];
    return {
      ...(subjects.length ? { subjects } : {}),
      mode: r.mode,
      hits: r.hits.map(({ item, score, snippet, note }) => ({
        ...(note ? { note } : {}),
        // A single report can be 100k characters. Keep room for other results in the agent's context.
        item: !a.kind && item.kind === "page" && item.body && item.body.length > 800
          ? { ...item, body: item.body.slice(0, 800).replace(/[\uD800-\uDBFF]$/, "") + "…" } : item,
        score: Math.max(0, score),
        ...(snippet ? { snippet: snippet.slice(0, 1000) } : {}),
      })),
      total: r.total,
      ...(r.meaningUnavailable ? { meaningUnavailable: true } : {}),
      thirdParty: partyFor(r.hits.map((h) => h.item), subjects.length ? ["snippet", "subjects.name"] : ["snippet"]),
    };
  },
  shelf_get: getOne,
  shelf_get_many: (ctx, a) => {
    const results = (a.ids as string[]).map((id) => getOne(ctx, { id }));
    const fields = new Set(results.flatMap((result) => result.thirdParty.fields));
    return { results, thirdParty: thirdParty([...fields]) };
  },
  shelf_pick_up: (ctx, a) => {
    const r = ctx.shelf.pickUp({ actor: ctx.actor, id: a.id, via: "mark" });
    return r ? { id: r.id, pickedUp: r.pickedUp, ...(r.at ? { at: r.at } : {}) } : { id: a.id, notFound: true };
  },
  shelf_recent: (ctx, a) => {
    const r = ctx.shelf.recent({ actor: ctx.actor, ...pacificFilters(pick(a, READ_FILTER_KEYS)) });
    return { items: r.items, total: r.total, thirdParty: partyFor(r.items) };
  },
  shelf_tag: (ctx, a) => {
    const r = ctx.shelf.tag({ actor: ctx.actor, id: a.id, handles: a.handles, ...(a.note !== undefined ? { note: a.note } : {}) });
    let mentions: Mentions = { queued: [], unknown: [] };
    if (r.added.length) {
      mentions = ctx.mentions.queue({
        itemId: r.item.id, itemTitle: r.item.title, handles: r.added, taggedBy: ctx.actor.handle, note: a.note,
        idemKey: tagIdemKey({ itemId: r.item.id, taggedBy: ctx.actor.handle, handles: r.added, note: a.note }),
      });
      if (mentions.queued.length) ctx.mentions.kick();
    }
    return { item: r.item, added: r.added, mentions, thirdParty: thirdParty() };
  },
  shelf_study_check: (ctx, a) => {
    checkStudy(ctx, a.page);
    return { valid: true };
  },
  shelf_media_upload: async (ctx, a) => {
    const base = ctx.mediaBases?.[0];
    if (!base || !base.startsWith("https://")) throw new ShelfError("invalid", "Configure the HTTPS Shelf address before uploading figures.");
    const bytes = Buffer.from(a.base64, "base64");
    if (!bytes.length || bytes.toString("base64") !== a.base64) throw new ShelfError("invalid", "Send standard padded base64.");
    const { id } = await ctx.shelf.uploadMedia({ actor: ctx.actor, bytes });
    return { id, url: base + "/m/" + id };
  },
  // The evidence check (APP-141) runs after the save and only adds a note; it never blocks or changes the page.
  shelf_page_save: (ctx, a) => {
    const r = savePage(ctx, a);
    return needsVisual(a) ? { ...r, evidence: evidenceNote(r.id, r.url) } : r;
  },
  shelf_page_reference: (ctx, a) => ctx.shelf.setPageReference({ actor: ctx.actor, id: a.id, enabled: a.enabled }),
  shelf_vocabulary: () => ({ types: vocabulary.types, topics: vocabulary.topics }),
  shelf_review: (ctx, a) => ctx.shelf.review({ actor: ctx.actor, ids: a.ids, action: a.action }),
  shelf_set_visibility: (ctx, a) => {
    const r = ctx.shelf.setVisibility({ actor: ctx.actor, id: a.id, visibility: a.visibility });
    return { item: r.item, changed: r.changed, thirdParty: thirdParty() };
  },
  shelf_context: context,
  shelf_wiki: (ctx, a) => readWiki(ctx.shelf, ctx.actor, a),
  shelf_wiki_manage: (ctx, a) => manageWiki(ctx.shelf, ctx.actor, a as Parameters<typeof manageWiki>[2]),
  shelf_wiki_suggest: (ctx, a) => suggestWiki(ctx.shelf, ctx.actor, a as Parameters<typeof suggestWiki>[2]),
  shelf_keys: (ctx) => {
    // A connected app's key (part 16) carries its app; the app's name is its own words.
    const apps = new OAuthStore(ctx.shelf, Date.now).apps();
    const keys = ctx.shelf.keyUsage(ctx.actor).map((k) => {
      const a = apps.get(k.name);
      return a ? { ...k, app: { name: a.name, client: a.clientId, via: a.via, redirectHosts: [...new Set(a.redirectUris.map((u) => new URL(u).host))] } } : k;
    });
    return keys.some((k) => "app" in k) ? { keys, thirdParty: thirdParty(["keys.app.name"]) } : { keys };
  },
  shelf_app_revoke: (ctx, a) => {
    if (!new OAuthStore(ctx.shelf, Date.now).apps().has(a.name)) throw new ShelfError("not-found", "no connected app has that key name");
    return { name: a.name, revoked: ctx.shelf.revokeKeyAs(ctx.actor, a.name) };
  },
  shelf_cite: (ctx, a) => recordCitations(ctx.shelf, ctx.actor, { work: a.work, itemIds: a.itemIds, ...(a.note !== undefined ? { note: a.note } : {}), ...(a.again === true ? { again: true } : {}), ...(a.pages !== undefined ? { pages: a.pages } : {}) }),
  shelf_uses: (ctx, a) => itemUses(ctx.shelf, ctx.actor, a.id),
  shelf_set_life: (ctx, a) => setItemLife(ctx.shelf, ctx.actor, a.id, a.life),
  // Boards and the janitor (spec part 10): every rule is the store's.
  shelf_boards: (ctx, a) => ({ boards: ctx.shelf.listBoards({ actor: ctx.actor, includeArchived: a.includeArchived === true }) }),
  shelf_board_items: (ctx, a) => {
    const r = ctx.shelf.boardItems({ actor: ctx.actor, board: a.board, ...(a.state ? { state: a.state } : {}), ...(a.limit !== undefined ? { limit: a.limit } : {}) });
    return { board: r.board, items: r.items, total: r.total, thirdParty: partyFor(r.items) };
  },
  shelf_board_propose: (ctx, a) => ctx.shelf.proposeBoardSet({ actor: ctx.actor, boards: a.boards, ...(a.note !== undefined ? { note: a.note } : {}) }),
  shelf_board_file: (ctx, a) => ctx.shelf.fileItems({ actor: ctx.actor, board: a.board, itemIds: a.itemIds }),
  shelf_board_unfile: (ctx, a) => ctx.shelf.unfileItems({ actor: ctx.actor, board: a.board, itemIds: a.itemIds }),
  shelf_board_access: (ctx, a) => ctx.shelf.setBoardAccess({ actor: ctx.actor, board: a.board, mode: a.mode, ...(a.handles ? { handles: a.handles } : {}) }),
  shelf_proposals: (ctx, a) => ({ proposals: ctx.shelf.listProposals({ actor: ctx.actor, ...(a.state ? { state: a.state } : {}), ...(a.limit !== undefined ? { limit: a.limit } : {}) }) }),
  // Articles (APP-130): thin adapters over src/server/articles.ts, which holds every rule.
  shelf_contribute: (ctx, a) => addContribution(ctx.shelf, ctx.actor, a.id, a.text, {
    work: a.work, ...(a.finding !== undefined ? { finding: a.finding, version: a.version } : {}),
  }),
  shelf_article_queue: (ctx, a) => {
    const r = articleQueue(ctx.shelf, ctx.actor, pick(a, ["after", "limit"]));
    return { items: r.items, ...(r.next ? { next: r.next } : {}), thirdParty: thirdParty(ARTICLE_FIELDS) };
  },
  shelf_article_save: (ctx, a) => saveArticle(ctx.shelf, ctx.actor, a.id, a.revision, { title: a.title, summary: a.summary, markdown: a.markdown, changes: a.changes }),
  shelf_proposal_decide: (ctx, a) => a.decision === "approve"
    ? ctx.shelf.approveProposal({ actor: ctx.actor, id: a.id })
    : ctx.shelf.rejectProposal({ actor: ctx.actor, id: a.id }),
};

export interface ToolDef extends ShelfTool {
  run: Run;
}

/** Every tool, in the contract's order, with its runner. */
export const TOOLS: readonly ToolDef[] = contractTools.map((t) => ({ ...t, run: RUN[t.name] }));
