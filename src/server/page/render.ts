// The shelf page's shared HTML (spec part 7): the document shell, sign-in and a page (an agent's report). The
// signed-in library's views are in views.ts. Server-rendered, no framework, one script and one stylesheet from
// /assets/. Every link, form action and asset URL starts with the base path (base, "" at the root); the script reads
// it from <meta name="base">. Every value passes through esc().
import type { ShelfItem } from "../../generated/types.ts";
import type { ArticleView } from "../articles.ts";
import { ago, esc, safeHref, hostOf } from "./html.ts";
import { renderMarkdown } from "./markdown.ts";

const ASSET_V = "23";

export type ButtonStyle = "primary" | "secondary" | "quiet";

/** The page's one button: the kit Button's markup (class kit-button, data-style, data-size), styled by shelf.css. Every
 *  action is touch size (44 px) on a touch screen. */
export function button(style: ButtonStyle, inner: string, opts: { type?: "submit" | "button"; size?: "compact" | "touch"; cls?: string; attrs?: string } = {}): string {
  return `<button type="${opts.type ?? "submit"}" class="kit-button${opts.cls ? ` ${esc(opts.cls)}` : ""}" data-style="${style}" data-size="${opts.size ?? "touch"}"${opts.attrs ?? ""}>${inner}</button>`;
}

export function layout(title: string, body: string, opts: { base: string; csrf?: string; bodyClass?: string; extraHead?: string; htmlAttrs?: string }): string {
  return `<!doctype html>
<html lang="en"${opts.htmlAttrs ? ` ${opts.htmlAttrs}` : ""}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<meta name="referrer" content="same-origin">
${opts.csrf ? `<meta name="csrf" content="${esc(opts.csrf)}">` : ""}
<meta name="base" content="${esc(opts.base)}">
<title>${esc(title)}</title>
${opts.extraHead ?? ""}<link rel="stylesheet" href="${esc(opts.base)}/assets/shelf.css?v=${ASSET_V}">
<script src="${esc(opts.base)}/assets/shelf.js?v=${ASSET_V}" defer></script>
</head>
<body class="${esc(opts.bodyClass ?? "")}">
${body}
</body>
</html>
`;
}

export function signinPage(opts: { pre: string; error?: string | undefined; base?: string | undefined; next?: string | undefined }): string {
  const base = opts.base ?? "";
  const next = opts.next && opts.next !== `${base}/` ? opts.next : "";
  return layout("Sign in · Tabor shelf", `<main class="signin">
  <h1>Tabor shelf</h1>
  <p class="muted">Sign in with your owner key. It stays on this device only as a session; the key itself is never kept.</p>
  ${opts.error ? `<p class="err" role="alert">${esc(opts.error)}</p>` : ""}
  <form method="post" action="${esc(base)}/signin">
    <input type="hidden" name="pre" value="${esc(opts.pre)}">
    ${next ? `<input type="hidden" name="next" value="${esc(next)}">` : ""}
    <div class="kit-field" data-kind="single">
      <label class="kit-field__label" for="key">Owner key</label>
      <input id="key" class="kit-field__input" name="key" type="password" autocomplete="current-password" required autofocus spellcheck="false" autocapitalize="off">
      <p class="kit-field__help" id="key-help"></p>
    </div>
    ${button("primary", "Sign in")}
  </form>
</main>`, { base, bodyClass: "page-signin" });
}

export const hidden = (name: string, value: string) => `<input type="hidden" name="${esc(name)}" value="${esc(value)}">`;

// ---------------------------------------------------------------- a page (APP-72)

export interface ReportView {
  notes?: ArticleView["additions"];
  owner?: string;
  article?: ArticleView | undefined;
  /** A write-up existed but the original changed since (APP-144). */
  stale?: boolean | undefined;
  base: string;
  now: number;
  /** The page; absent with missing: no page this session may see has that id. */
  item?: ShelfItem | undefined;
  missing?: boolean | undefined;
  /** The ticket's Hive link (TABOR_TICKET_URL), or null to show the ticket as text. */
  ticketHref?: string | null | undefined;
  /** Checked local return path for the shared workspace view. */
  back?: string | undefined;
  /** Whether to show owner-only actions such as Make public. */
  canPublish?: boolean | undefined;
}

/** Content and page actions for an agent's Markdown report, ready for either the shared workspace frame or standalone layout. */
export function reportContent(v: ReportView): { title: string; body: string } {
  const item = v.item;
  if (!item || v.missing) {
    return {
      title: "Not found",
      body: `<div class="report"><h1>No page here</h1><p class="muted">There's no page with that link on the shelf, or it isn't one you can open.</p></div>`,
    };
  }
  const by = item.savers[0]?.by ?? "";
  const ticket = item.ticket
    ? v.ticketHref ? `<a href="${esc(v.ticketHref)}" target="_blank" rel="noopener noreferrer">${esc(item.ticket)}</a>` : `<span class="ticket">${esc(item.ticket)}</span>`
    : "";
  const originalHtml = `<article class="md">${renderMarkdown(withoutTitle(item.body ?? "", item.title ?? ""), { images: item.images ?? [] })}</article>`;
  const title = v.article?.title ?? item.title ?? "Page";
  const content = v.article ? articleReader(v.article, { images: item.images ?? [], owner: v.owner ?? "", author: by, originalHtml: `<p class="original-title">${esc(item.title ?? "")}</p>${originalHtml}`,
    originalLabel: v.article.additions.length ? "Original report & additions" : "Original report", originalLevel: 2 }) : originalHtml + additionsHtml(v.notes ?? [], v.owner ?? "");
  const actions = [
    v.back ? `<a class="quiet-link" href="${esc(v.back)}">Back to the shelf</a>` : "",
    v.canPublish !== false ? `<a class="quiet-link" href="${esc(v.base)}/publish/${esc(item.id)}">Make public</a>` : "",
  ].filter(Boolean).join("");
  return {
    title,
    body: `<div class="report">
${actions ? `<nav class="page-actions" aria-label="Page actions">${actions}</nav>` : ""}
<p class="eyebrow">${ticket ? `${ticket} · ` : ""}${v.article ? "" : `page by <span class="who">${esc(by)}</span> · `}<time datetime="${esc(item.createdAt)}" title="${esc(item.createdAt)}">${esc(ago(item.createdAt, v.now))}</time></p>
<h1>${esc(title)}</h1>
${!v.article && v.stale ? STALE_LINE : ""}${v.article ? "" : `<p class="tp-line"><span class="tp" title="Written by an agent: its words, shown as text">agent's report</span> Shown as text: nothing in it runs, and its links open in a new tab.</p>`}
${content}
</div>`,
  };
}

/** A page: an agent's report, its Markdown rendered through markdown.ts' allow-list, under a line saying whose words they are. */
export function reportPage(v: ReportView): string {
  const head = `<header class="bar"><a class="brand" href="${esc(v.base)}/">Tabor shelf</a>${v.item && !v.missing ? `<a href="${esc(v.base)}/publish/${esc(v.item.id)}">Make public</a>` : ""}</header>`;
  const { title, body } = reportContent({ ...v, back: undefined, canPublish: false });
  return layout(`${title} · Tabor shelf`, `${head}\n<main>${body}</main>`, { base: v.base, bodyClass: "page-report" });
}

/** A report often opens with its own title as a heading; the page already shows it as the h1, so that line is left out. */
export function withoutTitle(body: string, title: string): string {
  const m = /^\s*#{1,2}[ ]+(.+?)[ #]*(?:\r?\n|$)/.exec(body);
  const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
  return m && norm(m[1]!) === norm(title) ? body.slice(m[0].length) : body;
}

// ---------------------------------------------------------------- readable articles (APP-128)

/** The one line a reader sees when an article's original changed after it was written (APP-144). It names no old
 *  title or words and promises no new write-up. */
export const STALE_LINE = `<p class="stale-note">The source changed. You\u2019re reading the latest original.</p>`;

const nameFor = (handle: string, owner: string) => handle === owner ? "you" : handle;

function creditNames(contributors: readonly string[], owner: string, fallback?: string): string[] {
  const handles = contributors.length ? contributors : fallback ? [fallback] : [];
  return [...new Set(handles.map((h) => h.trim()).filter(Boolean))].map((h) => nameFor(h, owner));
}

/** Attribution line from an article's contributors, preserving order and deduplicating. */
export function articleByline(contributors: readonly string[], owner: string, fallback?: string): string {
  const [first, ...rest] = creditNames(contributors, owner, fallback);
  if (!first) return "";
  if (!rest.length) return `Research by ${first}`;
  const others = rest.length === 1 ? rest[0]! : `${rest.slice(0, -1).join(", ")} and ${rest.at(-1)}`;
  return `Research by ${first} · Updated with notes from ${others}`;
}

const stripMd = (s: string) => s
  .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s+)+/, "")
  .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
  .replace(/[`*_~]+/g, "")
  .replace(/\s+/g, " ")
  .trim();

const clip = (s: string, max: number) => s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;

/** Extract a cleaned heading and dek for a long research note when no compiled article is available. */
export function noteParts(text: string): { title: string; dek: string; long: boolean } {
  const raw = (text ?? "").trim();
  const long = raw.length >= 140 || raw.includes("\n");
  if (!long) return { title: clip(raw.replace(/\s+/g, " "), 90), dek: "", long: false };
  const lines = raw.split(/\r?\n/).map(stripMd).filter(Boolean);
  if (lines.length >= 2) return { title: clip(lines[0]!, 90), dek: clip(lines.slice(1).join(" "), 180), long: true };
  const one = lines[0] ?? raw.replace(/\s+/g, " ");
  const sent = /^(.{24,90}?[.!?])(?:\s+|$)/.exec(one);
  if (sent) return { title: sent[1]!, dek: clip(one.slice(sent[0].length).trim(), 180), long: true };
  const cut = one.length > 90 ? one.lastIndexOf(" ", 89) : -1;
  const split = cut > 30 ? cut : 89;
  return { title: clip(one.slice(0, split), 90), dek: clip(one.slice(split).trim(), 180), long: true };
}

/** A page figure: the image and its one caption (APP-144). */
export interface ArticleFigure { image: string; caption: string }

type ArticleNote = ArticleView["additions"][number];

const titleCase = (s: string) => s ? s[0]!.toUpperCase() + s.slice(1) : "";

/** One labelled byline (APP-144): who wrote the research (a person or agent handle, "you" for the owner), the provider
 *  that produced it when known, and who added notes. Roles are named so the reader never has to guess. */
export function articleCredits(contributors: readonly string[], owner: string, fallback?: string, provider?: string): string {
  const [first, ...rest] = creditNames(contributors, owner, fallback);
  const parts: string[] = [];
  if (first) parts.push(`<span class="credit">Research by <strong>${esc(first)}</strong></span>`);
  if (provider?.trim() && provider.trim() !== "other") parts.push(`<span class="credit">Written with <strong>${esc(titleCase(provider.trim()))}</strong></span>`);
  if (rest.length) {
    const others = rest.length === 1 ? rest[0]! : `${rest.slice(0, -1).join(", ")} and ${rest.at(-1)}`;
    parts.push(`<span class="credit">Notes from <strong>${esc(others)}</strong></span>`);
  }
  return parts.length ? `<p class="article-byline">${parts.join('<span class="sep" aria-hidden="true"> · </span>')}</p>` : "";
}

const PROSE_IMAGE = /<p>((?:\s*<img [^>]*>)+)\s*<\/p>|<img src="([^"]*)"[^>]*>/g;
const IMG_TAG = /<img src="([^"]*)"[^>]*>/g;

/** Gives each page image in rendered prose its one caption, and shows each image once (APP-144): a repeat, or an image
 *  the page already shows (omit), is dropped. An image alone in its paragraph becomes a figure; one inside a sentence
 *  keeps its place with the caption after it. Returns the html and the images shown, unescaped. */
export function captionProse(html: string, figures: readonly ArticleFigure[], omit: readonly string[] = []): { html: string; shown: Set<string> } {
  const byEsc = new Map(figures.map((f) => [esc(f.image), f]));
  const done = new Set(omit.map(esc));
  const shown = new Set<string>();
  const cap = (src: string) => byEsc.get(src)?.caption.trim() ?? "";
  const first = (src: string) => {
    if (done.has(src)) return false;
    done.add(src);
    const f = byEsc.get(src);
    if (f) shown.add(f.image);
    return true;
  };
  const out = html.replace(PROSE_IMAGE, (whole, alone: string | undefined, src: string | undefined) => {
    if (alone !== undefined) {
      return alone.replace(IMG_TAG, (img, s: string) => first(s)
        ? `<figure class="article-figure">${img}${cap(s) ? `<figcaption>${esc(cap(s))}</figcaption>` : ""}</figure>` : "").trim()
        .replace(/>\s+</g, "><");
    }
    return first(src!) ? `${whole}${cap(src!) ? `<span class="article-caption">${esc(cap(src!))}</span>` : ""}` : "";
  });
  return { html: out, shown };
}

/** Shared readable-article block for /p/<id>, reports and shelf detail: byline, intro, safe Markdown, then two
 *  matching disclosures, the original (with its own heading) and, last and quiet, what changed. */
export function articleReader(article: ArticleView, opts: {
  owner: string;
  images?: readonly string[];
  /** Captions for page images; each shows once (APP-144). */
  figures?: readonly ArticleFigure[];
  /** Images the page already shows above the reader, such as the cover. */
  omitImages?: readonly string[];
  author?: string;
  provider?: string;
  /** False when the caller places the byline itself (above a cover). */
  byline?: boolean;
  originalLabel: string;
  originalHtml: string | ((shown: ReadonlySet<string>) => string);
  /** Heading level of the original's heading: 2 on a page, 3 inside the detail sheet. */
  originalLevel?: 2 | 3;
  /** Work notes link to #f-N anchors on this page. */
  findingLinks?: boolean;
  showIntro?: boolean;
}): string {
  const byline = opts.byline === false ? "" : articleCredits(article.contributors, opts.owner, opts.author, opts.provider);
  const intro = opts.showIntro !== false && article.summary.trim() ? `<p class="article-intro">${esc(article.summary.trim())}</p>` : "";
  const prose = captionProse(renderMarkdown(withoutTitle(article.markdown, article.title), { images: opts.images ?? [] }), opts.figures ?? [], opts.omitImages);
  const original = typeof opts.originalHtml === "function" ? opts.originalHtml(new Set([...prose.shown, ...(opts.omitImages ?? [])])) : opts.originalHtml;
  const h = `h${opts.originalLevel ?? 3}`;
  const label = esc(opts.originalLabel);
  const toggle = (show: string, hide: string) => `<summary class="kit-button article-toggle" data-style="secondary" data-size="compact"><span class="when-closed">${show}</span><span class="when-open">${hide}</span></summary>`;
  const changes = article.changes.trim()
    ? `<details class="article-changes">${toggle("What changed", "Hide what changed")}<p>${esc(article.changes.trim())}</p></details>`
    : "";
  const additions = additionsHtml(article.additions, opts.owner, { findingLinks: opts.findingLinks });
  return `<div class="article-reader">${byline}${intro}<div class="md article-prose">${prose.html}</div><details class="article-original">${toggle(`Show ${lower(label)}`, `Hide ${lower(label)}`)}<section class="article-original-body" aria-labelledby="article-original-title"><${h} class="article-original-title" id="article-original-title">${label}</${h}><p class="article-original-note">Source material for this edition.</p>${original}${additions}</section></details>${changes}</div>`;
}

const lower = (s: string) => s ? s[0]!.toLowerCase() + s.slice(1) : s;

function workLink(work: string): string {
  const url = safeHref(work);
  return url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(hostOf(url))}</a>` : esc(work);
}

/** Where a note's finding sits now (APP-144): the cited number and version, then, when the note says, whether it is in
 *  the same place, moved, or has no exact match. Linked only on a page that carries the #f-N anchors. */
function findingRef(a: ArticleNote, links: boolean): string {
  if (a.finding === undefined) return "";
  const at = (i: number) => links ? `<a href="#f-${i + 1}">${i + 1}</a>` : String(i + 1);
  const ci = a.currentIndex;
  if (ci === undefined) return ` · Finding ${a.finding + 1} (v${a.version})`;
  if (ci === null) return ` · Finding ${a.finding + 1} (v${a.version}), no exact match now`;
  if (ci === a.finding) return ` · Finding ${at(ci)} (v${a.version})`;
  return ` · Finding ${a.finding + 1} (v${a.version}), moved to ${at(ci)}`;
}

export function additionsHtml(notes: readonly ArticleNote[], owner: string, opts: { findingLinks?: boolean | undefined } = {}): string {
  return notes.length
    ? `<section class="article-additions" aria-label="Additions"><h3>Additions</h3><ol class="additions-list">${notes.map((a) => `<li${a.id ? ` id="note-${esc(a.id)}"` : ""}><p class="addition-meta"><strong>${esc(a.by === owner ? "You" : a.by)}</strong>${a.work ? ` · ${workLink(a.work)}` : ""}${findingRef(a, !!opts.findingLinks)}${a.at ? ` · <time datetime="${esc(a.at)}">${esc(a.at.slice(0, 10))}</time>` : ""}</p><p class="addition-text">${esc(a.text)}</p></li>`).join("")}</ol></section>`
    : "";
}
