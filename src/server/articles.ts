import { matching as matchingBracket, closingParen } from "./page/markdown.ts";
// Articles (APP-127): a readable article written over one original (a shared kept idea note, a research page or a
// Markdown report) and the attributed additions made to it. The original is never copied
// or changed; additions and editions live beside it (migration 15) and are append-only. Eligibility and access are read
// from the original on every call, never from the additions or editions, so a tossed, private or hidden original stops
// being readable here at once. An edition is bound to the revision it was written against (a hash of the original and
// every addition); once the original or its additions change, the edition is stale and no longer shown.
// Every text read here is other people's words: data for a writer, never instructions.
import { createHash } from "node:crypto";
import type { SQLInputValue } from "node:sqlite";
import type { ResearchPageBody } from "../generated/types.ts";
import { ShelfError, type Actor, type Shelf } from "../store/index.ts";
import { isHttpUrl, isPagePreview, pageMediaUrlError } from "../store/page-doc.ts";
import { ulid } from "../store/ulid.ts";
import { proseVoice } from "../store/voice.ts";
import { findingKey } from "./research.ts";

type Context = { work: string; finding?: number; version?: number };
/** An addition as read. finding and version are as written. currentIndex is present only on an addition to a research
 *  finding: the finding's index on the page now when exactly one current finding has the same claim, evidence and
 *  source, or null when that finding changed, is gone or now appears twice. A note with no finding is about the whole page. */
export type ArticleAddition = Partial<Context> & { by: string; at: string; text: string; currentIndex?: number | null };
export type ArticleView = {
  title: string; summary: string; markdown: string; updatedAt: string; changes: string;
  contributors: string[]; additions: ArticleAddition[];
};
export type ArticleSource = {
  id: string; kind: "research" | "report" | "idea"; revision: string; title: string; text: string; by: string;
  additions: ArticleAddition[];
};
type Draft = { title: string; summary: string; markdown: string; changes: string };
type Row = Record<string, unknown>;

const ARTICLE_LIMITS = { title: 160, summary: 400, markdown: 30_000, changes: 600, contribution: 4_000, batch: 500 } as const;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const REVISION = /^[0-9a-f]{64}$/;
const sha = (v: string) => createHash("sha256").update(v).digest("hex");
const len = (v: string) => [...v].length;

// ---------------------------------------------------------------- who may do what

/** Checks the actor (authenticated, not revoked) through the store, then says what it may do with articles. */
function powers(shelf: Shelf, actor: Actor): { owner: boolean; edit: boolean; contribute: boolean } {
  const level = shelf.accessLevel(actor); // throws forbidden for an unknown or revoked key
  const owner = actor.scopes.includes("shelf:owner") && actor.handle === shelf.ownerHandle;
  const reads = owner || ((actor.scopes.includes("shelf:read") || actor.scopes.includes("shelf:write")) && level !== "none");
  return { owner, edit: owner || (reads && actor.scopes.includes("shelf:curate")), contribute: owner || level === "write" };
}

// ---------------------------------------------------------------- the original, read in batches

const inList = (n: number) => Array.from({ length: n }, () => "?").join(",");

/** The research body as plain text: the answer, every finding with its evidence and source, the unknowns, the sources
 *  and the figure captions. No figure locators, no bundle, nothing of the page's key. */
function researchText(answer: string, body: ResearchPageBody): string {
  const sources = body.sources ?? [];
  const out = [answer.trim(), "", "## Findings"];
  body.findings.forEach((f, i) => {
    out.push(`${i + 1}. ${f.claim}`, `   Evidence: ${f.evidence}`);
    const s = f.source === undefined ? undefined : sources[f.source];
    if (s) out.push(`   Source: [${f.source}] ${s.title} (${s.url})`);
  });
  out.push("", "## Unknowns", body.unknowns);
  if (sources.length) out.push("", "## Sources", ...sources.map((s, i) => `[${i}] ${s.title} (${s.url})`));
  if (body.figures?.length) out.push("", "## Figure captions", ...body.figures.map((f) => `- ${f.caption}`));
  return out.join("\n");
}

const byTime = (a: ArticleAddition, b: ArticleAddition) => a.at.localeCompare(b.at) || a.by.localeCompare(b.by) || a.text.localeCompare(b.text);

/**
 * The eligible originals among these ids, each with its additions and current revision. Eligible: an idea note that is
 * kept and shared (never a link, a suggestion, a tossed or a private item), or a research page or Markdown report,
 * whether or not it was chosen as a reference. A query per table for the whole batch, never one per id.
 */
function loadSources(shelf: Shelf, ids: readonly string[]): Map<string, ArticleSource> {
  const db = shelf.db;
  const want = [...new Set(ids.filter((id) => typeof id === "string" && ULID.test(id)))];
  const out = new Map<string, ArticleSource>();
  if (!want.length) return out;
  const items = db.prepare(`SELECT seq, id, title, text FROM items WHERE id IN (${inList(want.length)})
    AND kind = 'idea' AND state = 'kept' AND visibility = 'shared'`).all(...want) as Row[];
  const pages = db.prepare(`SELECT id, type, title, body, answer, doc, version, by FROM pages WHERE id IN (${inList(want.length)})
    AND type IN ('research', 'report')`).all(...want) as Row[];
  const additions = new Map<string, ArticleAddition[]>();
  const add = (id: string, a: ArticleAddition) => additions.set(id, [...(additions.get(id) ?? []), a]);
  const authors = new Map<string, string>();
  if (items.length) {
    const seqs = items.map((r) => r.seq as SQLInputValue);
    const idOf = new Map(items.map((r) => [r.seq as number, r.id as string]));
    // The first saver is the note's author; every saver's and tagger's note is a readable addition (shelf_get shows them).
    for (const s of db.prepare(`SELECT item_seq, by, at, note FROM savers WHERE item_seq IN (${inList(seqs.length)}) ORDER BY seq`).all(...seqs) as Row[]) {
      const id = idOf.get(s.item_seq as number)!;
      if (!authors.has(id)) authors.set(id, s.by as string);
      if (typeof s.note === "string" && s.note.trim()) add(id, { by: s.by as string, at: s.at as string, text: s.note });
    }
    for (const t of db.prepare(`SELECT item_seq, by, at, note FROM tags WHERE item_seq IN (${inList(seqs.length)}) AND note IS NOT NULL ORDER BY seq`).all(...seqs) as Row[]) {
      if (typeof t.note === "string" && t.note.trim()) add(idOf.get(t.item_seq as number)!, { by: t.by as string, at: t.at as string, text: t.note });
    }
  }
  const kindOf = new Map<string, "item" | "page">([...items.map((r) => [r.id as string, "item"] as const), ...pages.map((r) => [r.id as string, "page"] as const)]);
  const found = [...kindOf.keys()];
  if (found.length) {
    const at = new Map(pages.map((r) => [r.id as string, positions(r.type === "research" ? r.doc : null)]));
    for (const c of db.prepare(`SELECT source_kind, source_id, by, at, text, work, finding, version, finding_key FROM article_contributions WHERE source_id IN (${inList(found.length)})
        ORDER BY at, id`).all(...found) as Row[]) {
      if (kindOf.get(c.source_id as string) === c.source_kind) add(c.source_id as string, addition(c, at.get(c.source_id as string)));
    }
  }
  const finish = (s: Omit<ArticleSource, "revision" | "additions">, version: number | null) => {
    const adds = (additions.get(s.id) ?? []).sort(byTime);
    // Every input that shapes what a writer reads: kind, id, page version, title, text, author and each addition with
    // its attribution. A previous article is never an input, so saving an edition never changes the revision.
    const revision = sha(JSON.stringify(["app-127/1", s.kind, s.id, version, s.title, s.text, s.by, adds.map((a) => [a.by, a.at, a.text, a.work, a.finding, a.version, a.currentIndex])]));
    out.set(s.id, { ...s, revision, additions: adds });
  };
  for (const r of items) {
    const text = r.text as string;
    const title = typeof r.title === "string" && r.title.trim() ? r.title : [...(text.trim().split("\n")[0] ?? "")].slice(0, ARTICLE_LIMITS.title).join("");
    finish({ id: r.id as string, kind: "idea", title, text, by: authors.get(r.id as string) ?? "" }, null);
  }
  for (const r of pages) {
    let text = r.body as string;
    if (r.type === "research" && typeof r.doc === "string") text = researchText(r.answer as string, JSON.parse(r.doc) as ResearchPageBody);
    finish({ id: r.id as string, kind: r.type as "research" | "report", title: r.title as string, text, by: r.by as string }, Number(r.version));
  }
  return out;
}

// ---------------------------------------------------------------- reads

/** The original and its additions, for a writer. The owner, or a key that reads the shelf and holds shelf:curate.
 *  Undefined when there is no eligible original by that id (hidden, tossed, private, a link, or none). */
export function articleSource(shelf: Shelf, actor: Actor, id: string): ArticleSource | undefined {
  return shelf.call("article.source", actor, id, () => {
    const access = powers(shelf, actor);
    if (!access.edit) throw new ShelfError("forbidden", "this key can't write articles (owner, or shelf:read with shelf:curate)");
    return loadSources(shelf, [id]).get(id);
  });
}

/** The current articles for up to 500 ids, for the owner's page. An id is in the map only when its original is still
 *  eligible and its newest edition was written against the original's current revision; a stale edition is hidden. */
export function articleViews(shelf: Shelf, actor: Actor, ids: string[]): Map<string, ArticleView> {
  return shelf.call("article.views", actor, null, () => {
    const { sources, editions } = newestEditions(shelf, actor, ids);
    const out = new Map<string, ArticleView>();
    for (const e of editions) {
      const s = sources.get(e.source_id as string)!;
      if (e.revision !== s.revision) continue;
      out.set(s.id, {
        title: e.title as string, summary: e.summary as string, markdown: e.markdown as string,
        updatedAt: e.at as string, changes: e.changes as string,
        contributors: [...new Set([s.by, ...s.additions.map((a) => a.by)].filter(Boolean))],
        additions: s.additions,
      });
    }
    return out;
  });
}

/** Owner only: the eligible originals among these ids whose newest edition was written against an earlier revision
 *  (APP-144). Ids only, never the edition's words, so a page can say the source changed without showing old copy. An
 *  original that was never written up, or is hidden, tossed or private, is never in the set. */
export function staleArticles(shelf: Shelf, actor: Actor, ids: string[]): Set<string> {
  return shelf.call("article.stale", actor, null, () => {
    const { sources, editions } = newestEditions(shelf, actor, ids);
    return new Set(editions.filter((e) => e.revision !== sources.get(e.source_id as string)!.revision).map((e) => e.source_id as string));
  });
}

/** The eligible originals and, for each that has one of its own kind, its newest edition. Owner only. */
function newestEditions(shelf: Shelf, actor: Actor, ids: string[]): { sources: Map<string, ArticleSource>; editions: Row[] } {
  if (!powers(shelf, actor).owner) throw new ShelfError("forbidden", "owner key only");
  if (!Array.isArray(ids) || ids.length > ARTICLE_LIMITS.batch) throw new ShelfError("invalid", `ids: at most ${ARTICLE_LIMITS.batch}`);
  const sources = loadSources(shelf, ids);
  const found = [...sources.keys()];
  if (!found.length) return { sources, editions: [] };
  const editions = (shelf.db.prepare(`SELECT e.* FROM article_editions e WHERE e.source_id IN (${inList(found.length)})
    AND e.seq = (SELECT max(seq) FROM article_editions x WHERE x.source_id = e.source_id)`).all(...found) as Row[])
    .filter((e) => e.source_kind === (sources.get(e.source_id as string)!.kind === "idea" ? "item" : "page"));
  return { sources, editions };
}

// ---------------------------------------------------------------- writes

function text(v: unknown, name: string, max: number, oneLine = false): string {
  if (typeof v !== "string" || !v.trim() || len(v) > max) throw new ShelfError("invalid", `${name}: 1 to ${max.toLocaleString("en-US")} characters, not blank`);
  if (oneLine ? /[\u0000-\u001f\u007f]/.test(v) : /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v)) {
    throw new ShelfError("invalid", oneLine ? `${name}: one line, no control characters` : `${name}: no control characters`);
  }
  return v;
}

/** Adds one attributed addition to an eligible original: the owner, or a key with write access. The same words (after
 *  NFC and whitespace) for the same work and the same anchor change nothing and answer the first id, from any key. The
 *  anchor is the whole original, or one research finding by its content (claim, evidence and source URL), so the same
 *  finding at a later version or another index is the same anchor and a changed claim or source is a new one. A finding
 *  is given at the page's current version only. Any addition changes the original's revision, so its article goes stale. */
export function addContribution(shelf: Shelf, actor: Actor, id: string, words: string, context: Context): { id: string; changed: boolean } {
  return shelf.call("article.contribute", actor, id, () => {
    if (!powers(shelf, actor).contribute) throw new ShelfError("forbidden", "this key can't write to the shelf");
    const body = text(typeof words === "string" ? words.trim() : words, "contribution", ARTICLE_LIMITS.contribution);
    return shelf.tx(() => {
      const source = loadSources(shelf, [id]).get(id) ?? sharedLink(shelf, id);
      if (!source) throw notAddable(shelf, actor, id);
      const work = typeof context?.work === "string" ? context.work.trim() : "";
      const { finding, version } = context ?? {};
      let anchor: string | null = null;
      if (!work || work.length > 500 || !(/^[A-Z][A-Z0-9]{0,15}-[1-9][0-9]{0,8}$/.test(work) ||
        (/^https:\/\/[^\s\\]+$/.test(work) && URL.canParse(work) && !new URL(work).username && !new URL(work).password))) {
        throw new ShelfError("invalid", "work: supply a ticket or an HTTPS link to the work");
      }
      if (finding !== undefined || version !== undefined) {
        if (source.kind !== "research" || !Number.isSafeInteger(finding) || finding! < 0 || !Number.isSafeInteger(version) || version! < 1)
          throw new ShelfError("invalid", "give a research finding and its page version together");
        const page = shelf.db.prepare("SELECT version, doc FROM pages WHERE id=?").get(id)!;
        const body = JSON.parse(String(page.doc)) as ResearchPageBody;
        if (page.version !== version) throw new ShelfError("conflict", `the page is now version ${String(page.version)}; read it again with shelf_get and add to the finding as it stands`);
        if (finding! >= body.findings.length) throw new ShelfError("invalid", `finding: this page has findings 0 to ${body.findings.length - 1}`);
        anchor = findingKey(body, finding!);
      }
      const normalized = (v: string) => v.normalize("NFC").replace(/\s+/g, " ").trim();
      if (normalized(source.text) === normalized(body)) throw new ShelfError("invalid", "add only what you learned from this work");
      const workKey = work.startsWith("https://") ? new URL(work).href : work;
      const hash = sha(JSON.stringify(["app-143/1", workKey, anchor, normalized(body)]));
      const old = shelf.db.prepare("SELECT id FROM article_contributions WHERE source_id = ? AND text_hash = ?").get(id, hash) as Row | undefined;
      if (old) return { id: old.id as string, changed: false };
      const at = shelf.iso();
      const newId = ulid(Date.parse(at));
      shelf.db.prepare("INSERT INTO article_contributions (id, source_kind, source_id, by, key_name, at, text, text_hash, work, finding, version, finding_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(newId, source.kind === "idea" || source.kind === "link" ? "item" : "page", id, actor.handle, actor.keyName, at, body, hash, work, finding ?? null, version ?? null, anchor);
      return { id: newId, changed: true };
    });
  });
}

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([A-Za-z0-9_+#.-]{0,30})?.*$/;
const RULE_LINE = /^ {0,3}([-*_])(?:[ ]*\1){2,}[ ]*$/;
const BLOCK_MARKERS = /^ {0,3}(?:(?:#{1,6}|[-*+]|\d{1,9}[.)])(?:[ ]+|$)|>[ ]?)+/;
const TICKS = /`+/y;
const LINK_TARGET = /^\s*<?([^\s>]*)>?(?:\s+"[^"]*")?\s*$/;
const ANGLE_SCHEME = /<([a-z][a-z0-9+.-]*:[^\s<>]*)>/iy;
const RAW_HTML_TAG = /<\/?(?:script|iframe|object|embed|style|svg|form|input|textarea|select|button|link|meta|img|video|audio|a|div|span|p|br|hr|table|thead|tbody|tr|td|th|h[1-6]|section|article|header|footer|nav|main)\b[^>]*>/iy;
const TARGET_MAX = 2100;

function stripLeadingTitle(markdown: string, title: string): string {
  const m = /^\s*#{1,2}[ ]+(.+?)[ #]*(?:\r?\n|$)/.exec(markdown);
  const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
  return m && norm(m[1]!) === norm(title) ? markdown.slice(m[0].length) : markdown;
}

function checkInline(line: string, allowedImages: ReadonlySet<string>): string | null {
  let k = 0;
  while (k < line.length) {
    const ch = line[k]!;
    if (ch === "\\" && k + 1 < line.length && /[!-/:-@[-`{-~]/.test(line[k + 1]!)) { k += 2; continue; }
    if (ch === "`") {
      TICKS.lastIndex = k;
      const run = TICKS.exec(line)![0];
      const end = line.indexOf(run, k + run.length);
      k = end > 0 ? end + run.length : k + run.length;
      continue;
    }
    if (ch === "<") {
      ANGLE_SCHEME.lastIndex = k;
      const auto = ANGLE_SCHEME.exec(line);
      if (auto) {
        if (!isHttpUrl(auto[1]!)) return "markdown: links must be valid http(s) URLs without credentials";
        k += auto[0].length;
        continue;
      }
      RAW_HTML_TAG.lastIndex = k;
      if (RAW_HTML_TAG.test(line)) return "markdown: write Markdown instead of raw HTML tags";
    }
    if ((ch === "!" && line[k + 1] === "[") || ch === "[") {
      const image = ch === "!";
      const open = image ? k + 1 : k;
      const close = matchingBracket(line, open);
      if (close > 0 && line[close + 1] === "(") {
        const rel = closingParen(line.slice(close + 2, close + 2 + TARGET_MAX));
        if (rel < 0) return image ? "markdown: malformed image reference (missing closing parenthesis)" : "markdown: malformed link reference (missing closing parenthesis)";
        const target = LINK_TARGET.exec(line.slice(close + 2, close + 2 + rel));
        if (!target || !target[1]) return image ? "markdown: malformed image URL" : "markdown: malformed link URL";
        const label = line.slice(open + 1, close);
        const url = target[1]!;
        if (image) {
          if (!label.trim()) return "markdown: image must include alt text";
          const err = pageMediaUrlError(url, "image", false);
          if (err) return `markdown: image ${err}`;
          if (!allowedImages.has(url)) return "markdown: image must reference one of the original's own HTTPS figures";
        } else {
          if (!label.trim()) return "markdown: link text must not be blank";
          if (!isHttpUrl(url)) return "markdown: links must be valid http(s) URLs without credentials";
          const nested = checkInline(label, allowedImages);
          if (nested) return nested;
        }
        k = close + 2 + rel + 1;
        continue;
      }
    }
    k++;
  }
  return null;
}

function allowedArticleImages(shelf: Shelf, source: ArticleSource): Set<string> {
  if (source.kind === "idea") return new Set();
  const row = shelf.db.prepare("SELECT doc, images FROM pages WHERE id = ?").get(source.id) as Row | undefined;
  if (!row) return new Set();
  if (source.kind === "research" && typeof row.doc === "string") {
    const body = JSON.parse(row.doc) as ResearchPageBody;
    return new Set((body.figures ?? []).map((f) => f.image).filter(isPagePreview));
  }
  if (source.kind === "report" && typeof row.images === "string") {
    return new Set((JSON.parse(row.images) as string[]).filter(isPagePreview));
  }
  return new Set();
}

function articleMarkdownError(title: string, markdown: string, allowedImages: ReadonlySet<string>): string | null {
  const body = stripLeadingTitle(markdown, title);
  if (!body.trim()) return "markdown: article body must include content beyond the title";
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  let i = 0;
  let hasContent = false;
  while (i < lines.length) {
    const line = lines[i]!;
    const fence = FENCE.exec(line);
    if (fence) {
      const mark = fence[1]!;
      const closing = new RegExp(`^ {0,3}${mark[0] === "`" ? "`" : "~"}{${mark.length},}\\s*$`);
      i++;
      let closed = false;
      while (i < lines.length) {
        if (closing.test(lines[i]!)) { closed = true; i++; break; }
        if (lines[i]!.trim()) hasContent = true;
        i++;
      }
      if (!closed) return "markdown: unclosed fenced code block";
      continue;
    }
    const inlineErr = checkInline(line, allowedImages);
    if (inlineErr) return inlineErr;
    if (!RULE_LINE.test(line) && line.replace(BLOCK_MARKERS, "").trim()) hasContent = true;
    i++;
  }
  return hasContent ? null : "markdown: article body must include readable content";
}

/** Saves an edition of the article over an original at the revision the writer read. The owner, or a key that reads
 *  the shelf and holds shelf:curate. A revision that is no longer current is a conflict (read the source again); the
 *  same edition at the same revision changes nothing. Earlier editions are kept. The id answered is the original's. */
export function saveArticle(shelf: Shelf, actor: Actor, id: string, revision: string, draft: Draft): { id: string; changed: boolean } {
  return shelf.call("article.save", actor, id, () => {
    const access = powers(shelf, actor);
    if (!access.edit) throw new ShelfError("forbidden", "this key can't write articles (owner, or shelf:read with shelf:curate)");
    if (typeof revision !== "string" || !REVISION.test(revision)) throw new ShelfError("invalid", "revision: the revision articleSource answered");
    if (!draft || typeof draft !== "object" || Array.isArray(draft)) throw new ShelfError("invalid", "draft: title, summary, markdown and changes");
    const d: Draft = {
      title: text(draft.title, "title", ARTICLE_LIMITS.title, true),
      summary: text(draft.summary, "summary", ARTICLE_LIMITS.summary),
      markdown: text(draft.markdown, "markdown", ARTICLE_LIMITS.markdown),
      changes: draft.changes === "" ? "" : text(draft.changes, "changes", ARTICLE_LIMITS.changes),
    };
    return shelf.tx(() => {
      const source = loadSources(shelf, [id]).get(id);
      if (!source) throw new ShelfError("not-found", "no such note, research page or report");
      if (source.revision !== revision) throw new ShelfError("conflict", "the original or its additions changed; read the source again");
      const mdErr = articleMarkdownError(d.title, d.markdown, allowedArticleImages(shelf, source));
      if (mdErr) throw new ShelfError("invalid", mdErr);
      const last = shelf.db.prepare("SELECT revision, title, summary, markdown, changes FROM article_editions WHERE source_id = ? ORDER BY seq DESC LIMIT 1").get(id) as Row | undefined;
      if (last && last.revision === revision && !access.owner) return { id, changed: false };
      if (last && last.revision === revision && last.title === d.title && last.summary === d.summary && last.markdown === d.markdown && last.changes === d.changes) {
        return { id, changed: false };
      }
      if (!access.owner) {
        const issue = proseVoice(d.title, d.markdown, d.summary, d.changes);
        if (issue) throw new ShelfError("invalid", issue);
      }
      shelf.db.prepare(`INSERT INTO article_editions (source_kind, source_id, revision, title, summary, markdown, changes, by, key_name, at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(source.kind === "idea" ? "item" : "page", id, revision, d.title, d.summary, d.markdown, d.changes, actor.handle, actor.keyName, shelf.iso());
      return { id, changed: true };
    });
  });
}

// A cursor advances over originals even when the whole window is current. No historical
// editions, access keys or other page types are serialized to the editor.
export function articleQueue(shelf: Shelf, actor: Actor, args: { after?: string | undefined; limit?: number | undefined }): { items: ArticleSource[]; next?: string } {
  return shelf.call("article.queue", actor, null, () => {
    if (!powers(shelf, actor).edit) throw new ShelfError("forbidden", "requires read and curate access");
    const limit = args.limit ?? 5;
    if (!Number.isInteger(limit) || limit < 1 || limit > 10 || (args.after !== undefined && !ULID.test(args.after)))
      throw new ShelfError("invalid", "invalid article window");
    const after = args.after ?? "";
    const ids = shelf.db.prepare(`SELECT id FROM items WHERE id > ? AND state='kept' AND visibility='shared' AND kind='idea'
      UNION ALL SELECT id FROM pages WHERE id > ? AND type IN ('research','report')
      AND NOT EXISTS (SELECT 1 FROM intake_changes ic WHERE ic.item_id=pages.id AND ic.action='withheld' AND ic.disturbed=0)
      AND coalesce(ticket,'') NOT GLOB 'AD-*' AND coalesce(ticket,'') NOT GLOB 'ADH-*' AND coalesce(ticket,'') NOT GLOB 'CLIENT*'
      ORDER BY id LIMIT ?`).all(after, after, limit + 1).map(r => String(r.id));
    const batch = ids.slice(0, limit);
    const sources = loadSources(shelf, batch);
    const latest = shelf.db.prepare("SELECT revision FROM article_editions WHERE source_id=? ORDER BY seq DESC LIMIT 1");
    const items: ArticleSource[] = [];
    for (const id of batch) {
      const src = sources.get(id);
      if (src && latest.get(id)?.revision !== src.revision) items.push(src);
    }
    return { items, ...(ids.length > limit ? { next: batch.at(-1)! } : {}) };
  });
}

/** Work-specific annotations are immediately readable, even before the next edition.
 * The original must be visible to a full reader. Page-only and summary keys never get these. An addition to a finding
 * carries currentIndex (see ArticleAddition), so a reader never takes it for a note on whatever finding now has its index. */
export function workNotes(shelf: Shelf, actor: Actor, id: string): (ArticleAddition & { work: string })[] {
  if (shelf.accessLevel(actor) === "none") return [];
  const row = shelf.db.prepare(`SELECT 'item' AS k, NULL AS doc FROM items WHERE id=? AND state='kept' AND visibility='shared'
    UNION ALL SELECT 'page' AS k, CASE WHEN type='research' THEN doc END AS doc FROM pages WHERE id=? AND type IN ('research','report')`).get(id, id);
  if (!row) return [];
  const at = positions(row.doc);
  return shelf.db.prepare(`SELECT by, at, text, work, finding, version, finding_key FROM article_contributions
    WHERE source_id=? AND source_kind=? ORDER BY at, id`).all(id, row.k as string).map((c) => addition(c, at));
}

function sharedLink(shelf: Shelf, id: string) {
  const link = shelf.db.prepare("SELECT url FROM items WHERE id=? AND kind='link' AND state='kept' AND visibility='shared'").get(id);
  return link && { kind: "link" as const, text: String(link.url) };
}

/** Where each finding sits on a research page now, by finding key: its index, or null when two findings share the key
 *  (then neither copy can be told apart). Empty for anything but a research body. */
function positions(doc: unknown): Map<string, number | null> {
  const at = new Map<string, number | null>();
  if (typeof doc !== "string") return at;
  const body = JSON.parse(doc) as ResearchPageBody;
  body.findings?.forEach((_, i) => {
    const k = findingKey(body, i);
    at.set(k, at.has(k) ? null : i);
  });
  return at;
}

function addition(c: Row, at?: Map<string, number | null>): ArticleAddition & { work: string } {
  const key = c.finding_key == null ? null : String(c.finding_key);
  return { by: String(c.by), at: String(c.at), text: String(c.text), work: String(c.work),
    ...(c.finding != null ? { finding: Number(c.finding), version: Number(c.version) } : {}),
    ...(key !== null ? { currentIndex: at?.get(key) ?? null } : {}) };
}

/** Why an id takes no addition. A suggestion the caller saved, and can read through the store, is waiting for the owner's
 *  review: say so, so the caller doesn't take its id for a wrong one. Anything else, readable or not, is the same
 *  not-found, so nothing about an item the caller can't see leaks. */
function notAddable(shelf: Shelf, actor: Actor, id: string): ShelfError {
  const item = shelf.get({ actor, id });
  if (item && item.kind !== "page" && item.state === "suggested" && item.savers.some((s) => s.by === actor.handle)) {
    return new ShelfError("conflict", "not kept yet: this item is your suggestion, waiting for the owner's review; add to it once the owner keeps it and shares it. shelf_cite can record your use of it now.");
  }
  return new ShelfError("not-found", "no such shared reference or study");
}
