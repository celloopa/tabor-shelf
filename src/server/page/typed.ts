import { practiceLines } from "../../store/practice.ts";
// APP-291: Primitives' shared frame. All worker text is escaped; HTML runs only at /frame.
import { studyEmbed, type PageRecord, type StoredPageDoc } from "../../store/page-doc.ts";
import type { ShelfUse } from "../../generated/types.ts";
import type { Shelf } from "../../store/index.ts";
import { localMediaId } from "../../store/media.ts";
import type { ArticleView } from "../articles.ts";
import { additionsHtml, articleCredits, articleReader, button, STALE_LINE, withoutTitle } from "./render.ts";
import { esc, hostOf, safeHref } from "./html.ts";
import { KIT_CSS, modeBlock, LIGHT_MODE, DARK_MODE } from "./kit-css.ts";

const marks: Record<string, string> = {
  research: '<circle cx="8.5" cy="8.5" r="5.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12.5 12.5L18 18" stroke="currentColor" stroke-width="2" stroke-linecap="square"/>',
  concept: '<path d="M10 2v4M10 14v4M2 10h4M14 10h4" stroke="currentColor" stroke-width="2"/><circle cx="10" cy="10" r="2.5" fill="currentColor"/>',
  comparison: '<rect x="2.5" y="3" width="6" height="14" fill="none" stroke="currentColor" stroke-width="2"/><rect x="11.5" y="3" width="6" height="14" fill="currentColor"/>',
  prototype: '<rect x="2" y="3" width="16" height="12" fill="none" stroke="currentColor" stroke-width="2"/><path d="M9 8l6 3.5-3 .6-1.2 2.9z" fill="currentColor"/>',
  done: '<circle cx="10" cy="10" r="8.5" fill="currentColor"/>',
  todo: '<circle cx="10" cy="10" r="7.5" fill="none" stroke="currentColor" stroke-width="2"/>',
  no: '<circle cx="10" cy="10" r="7.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="M5 15L15 5" stroke="currentColor" stroke-width="2"/>',
  tick: '<path d="M3.5 10.5l4 4 9-9" fill="none" stroke="currentColor" stroke-width="2.4"/>',
};
const mark = (name: string) => `<svg class="mark mark-${name}" width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">${marks[name] ?? ""}</svg>`;
const provider = (s: string) => s ? s[0]!.toUpperCase() + s.slice(1) : "Other";
const link = (url: string, label: string) => {
  const href = safeHref(url);
  return href ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>` : esc(label);
};
const figure = (image: string | undefined, clip: string | undefined, caption: string) => {
  const href = image ? safeHref(image) : null;
  const video = clip ? safeHref(clip) : null;
  return `<figure>${href ? `<img src="${esc(href)}" alt="${esc(caption)}" loading="lazy" decoding="async" referrerpolicy="no-referrer">` : video ? `<video src="${esc(video)}" controls preload="metadata"></video>` : link(clip ?? image ?? "", clip ? "Open clip" : "Open image")}<figcaption>${esc(caption)}</figcaption></figure>`;
};

/** What his signed-in session adds to a typed page (APP-121): the way back, and on research his shelf pick and its uses. */
export interface PageShelf {
  csrf: string;
  /** A path on the shelf to go back to, already checked; else the shelf itself. */
  back: string;
  /** A one-time line from a form (?said=). */
  said?: { ok: boolean; text: string } | undefined;
  /** Research only: whether it is chosen as a reference, its boards, and its newest uses with their total. */
  research?: { chosen: boolean; boards: Array<{ id: string; name: string }>; uses: ShelfUse[]; total: number } | undefined;
  /** Readable article compiled for a research page (APP-128). */
  notes?: ArticleView["additions"];
  article?: ArticleView | undefined;
  /** A write-up existed but the original changed since (APP-144): one quiet line, the original shown as is. */
  stale?: boolean | undefined;
  owner: string;
  /** Whether the signed-in reader may open /publish/:id to share this page publicly. */
  canPublish?: boolean | undefined;
  ticketHref: (ticket: string) => string | null;
}

const USES_SHOWN = 20;
const PATH_SHOWN = 24;

/** A work link reads as its host and a short path; the full address stays in the title and the href (APP-144). */
function workUrl(href: string): string {
  const path = new URL(href).pathname.replace(/\/$/, "");
  const shown = hostOf(href) + (path.length > PATH_SHOWN ? `${path.slice(0, PATH_SHOWN - 1)}…` : path);
  return `<a class="url" href="${esc(href)}" title="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(shown)}</a>`;
}
const num = (i: number) => String(i + 1).padStart(2, "0");

/** One recorded use: its work, who, when, its note, and what it cited. A finding links here only while it is unchanged
 *  (currentIndex); a changed one is named by its old number and never linked, and its old text is never shown. */
function useRow(u: ShelfUse, s: PageShelf): string {
  const t = u.work.ticket;
  const th = t ? s.ticketHref(t) : null;
  const href = safeHref(u.work.url);
  const work = [
    t ? (th ? link(th, t) : esc(t)) : "",
    href ? workUrl(href) : "",
  ].filter(Boolean).join(" · ") || "Work";
  const pg = u.page;
  let cited = "Whole page";
  if (pg?.findings?.length) {
    const one = (f: { index: number; currentIndex?: number }) => f.currentIndex === undefined ? `${num(f.index)} (no exact match)`
      : pg.stale && f.currentIndex !== f.index ? `${num(f.index)}, now <a href="#f-${f.currentIndex + 1}">${num(f.currentIndex)}</a>`
      : `<a href="#f-${f.currentIndex + 1}">${num(f.currentIndex)}</a>`;
    cited = `${pg.findings.length === 1 ? "Finding" : "Findings"} ${pg.findings.map(one).join(", ")}`;
  }
  const stale = pg?.stale ? `<span class="stale">Cited v${pg.version} · Now v${pg.currentVersion}</span>` : "";
  return `<li><span class="w">${work}</span><span class="cited">${cited}</span>${stale}<span class="muted">${esc(u.by === s.owner ? "You" : u.by)} · <time datetime="${esc(u.at)}">${esc(u.at.slice(0, 10))}</time></span>${u.note ? `<span class="how">${esc(u.note)}</span>` : ""}</li>`;
}

/** Save to shelf or Remove from shelf: a plain form, so it works without the script. Not the page's visibility. */
function shelfSave(p: PageRecord, base: string, s: PageShelf, r: NonNullable<PageShelf["research"]>): string {
  const form = (action: "save" | "remove", label: string) => `<form method="post" action="${esc(base)}/p/${esc(p.id)}/reference"><input type="hidden" name="csrf" value="${esc(s.csrf)}"><input type="hidden" name="action" value="${action}"><input type="hidden" name="back" value="${esc(s.back)}">${button("secondary", label, { size: "compact" })}</form>`;
  if (!r.chosen) return `<section class="shelf-save" aria-label="Your shelf" data-reference="false">${form("save", "Save to shelf")}<p class="help">Add this study to recent items and let the janitor file it on your boards.</p></section>`;
  const boards = r.boards.map((b) => `<a class="chip" href="${esc(base)}/?board=${esc(b.id)}">${esc(b.name)}</a>`).join(" ");
  return `<section class="shelf-save" aria-label="Your shelf" data-reference="true"><p class="on">${mark("tick")}On your shelf</p>${form("remove", "Remove from shelf")}${boards ? `<nav aria-label="Filed on boards">${boards}</nav>` : ""}<p class="help">The link and citations still work after you remove the page.</p></section>`;
}

export function typedPageContent(p: PageRecord, base: string, ticketHref: string | null, shelf?: PageShelf): { title: string; inner: string; extraHead: string; htmlAttrs: string } {
  const doc = p.doc!;
  const r = doc.type === "research" ? shelf?.research : undefined;
  const article = doc.type === "research" ? shelf?.article : undefined;
  let body = "";
  let providers = [p.provider];
  if (doc.type === "research") {
    const b = doc.body;
    const embed = b.embedHtml ? studyEmbed(b.embedHtml) : "";
    const intro = (b.cover ? figure(b.cover.image, undefined, b.cover.caption) : "") +
      (embed ? `<div class="study-embed">${embed}</div>` : "");
    const fh = article ? "h3" : "h2";
    const practice = b.practice;
    const work = practice ? `<section><${fh}>${practice.format === "case-study" ? "Design decision" : "UI walkthrough"}</${fh}>
      ${practiceLines(practice).map(line => `<p>${esc(line)}</p>`).join("")}
      ${practice.format === "walkthrough" ? `<a href="${esc(base)}/p/${esc(practice.decision.id)}">Design decision · recorded at v${practice.decision.version}</a>` : ""}</section>` : "";
    const findingsList = work + `<${fh}>Findings</${fh}><ol class="find">${b.findings.map((f, i) => `<li id="f-${i + 1}"><div><p class="claim">${esc(f.claim)}</p><p class="evidence">${esc(f.evidence)}${f.source !== undefined && b.sources?.[f.source] ? ` ${link(b.sources[f.source]!.url, b.sources[f.source]!.title)}` : ""}</p></div></li>`).join("")}</ol>`;
    // Each figure shows once with its one caption: the original lists only those the article does not show.
    const restFigures = (shown: ReadonlySet<string>) => (b.figures ?? []).filter((f) => !shown.has(f.image)).map((f) => figure(f.image, undefined, f.caption)).join("");
    const findingsHtml = findingsList + restFigures(new Set());
    const aside = `<aside><div class="unknown"><h2>Still to check</h2><p>${esc(b.unknowns)}</p></div>${b.sources?.length ? `<h2>Sources</h2><ol class="sources">${b.sources.map((s) => `<li>${link(s.url, s.title)}</li>`).join("")}</ol>` : ""}${r && shelf ? `<h2>Used in${r.total ? ` <span class="muted">${r.total}</span>` : ""}</h2>${r.uses.length ? `<ul class="uses">${r.uses.slice(0, USES_SHOWN).map((u) => useRow(u, shelf)).join("")}</ul>${r.total > USES_SHOWN ? `<p class="muted">Showing the newest ${USES_SHOWN} of ${r.total}.</p>` : ""}` : `<p class="muted">No work has cited it yet.</p>`}` : ""}</aside>`;
    if (article) {
      const origAnswer = article.summary.trim() && article.summary.trim() !== p.answer.trim() ? `<p class="answer">${esc(p.answer)}</p>` : "";
      const cover = b.cover ? undefined : b.figures?.[0];
      const reader = articleReader(article, {
        owner: shelf?.owner ?? "",
        images: (b.figures ?? []).map((f) => f.image),
        figures: b.figures ?? [],
        omitImages: cover ? [cover.image] : [],
        byline: false,
        originalLabel: article.additions.length ? "Original research & additions" : "Original research",
        originalLevel: 2,
        originalHtml: (shown) => `${origAnswer}${findingsList}${restFigures(shown)}`,
        findingLinks: true,
        showIntro: false,
      });
      body = `<div class="two"><section class="article-col">${intro}${cover ? figure(cover.image, undefined, cover.caption) : ""}${reader}</section>${aside}</div>`;
    } else {
      body = `<div class="two"><section>${intro}${findingsHtml}${additionsHtml(shelf?.notes ?? [], shelf?.owner ?? "", { findingLinks: true })}</section>${aside}</div>`;
    }
  } else if (doc.type === "concept") {
    const b = doc.body;
    body = `${figure(b.figure.image as string | undefined, b.figure.clip as string | undefined, b.figure.caption as string)}<div class="two"><section>${b.steps?.length ? `<h2>How it works</h2><ul class="steps">${b.steps.map((s) => `<li>${mark(s.state)}<span><span class="sr-only">${s.state === "done" ? "Done" : "To do"}: </span>${esc(s.text)}</span></li>`).join("")}</ul>` : ""}${b.setAside?.length ? `<h2>Set aside</h2>${b.setAside.map((s) => `<div class="rejected">${mark("no")}<p><strong>${esc(s.what)}</strong> <span class="muted">${esc(s.why)}</span></p></div>`).join("")}` : ""}</section>${b.open?.length ? `<aside class="unknown"><h2>Open</h2><ul>${b.open.map((s) => `<li>${esc(s)}</li>`).join("")}</ul></aside>` : ""}</div>`;
  } else if (doc.type === "comparison") {
    const b = doc.body;
    providers = [...new Set(b.options.flatMap((o) => o.provider ? [o.provider] : []))];
    if (!providers.length) providers = [p.provider];
    const win = (name: string) => name === b.verdict.winner;
    const criteria = Object.keys(b.options[0]!.rows);
    body = `<table class="comparison"><caption class="sr-only">Options by criterion; winner: ${esc(b.verdict.winner)}</caption><thead><tr><th scope="col">Criterion</th>${b.options.map((o) => `<th scope="col" class="${win(o.name) ? "winner winner-top" : ""}">${win(o.name) ? mark("tick") : ""}${esc(o.name)}${win(o.name) ? '<span class="sr-only"> (winner)</span>' : ""}</th>`).join("")}</tr></thead><tbody>${criteria.map((k, i) => `<tr><th scope="row">${esc(k)}</th>${b.options.map((o) => `<td class="${win(o.name) ? `winner${i === criteria.length - 1 ? " winner-bottom" : ""}` : ""}">${esc(o.rows[k]!)}</td>`).join("")}</tr>`).join("")}</tbody></table><div class="comparison-stack">${b.options.map((o) => `<section class="option${win(o.name) ? " winner" : ""}"><h2>${win(o.name) ? mark("tick") : ""}${esc(o.name)}${win(o.name) ? '<span class="sr-only"> (winner)</span>' : ""}</h2><dl>${criteria.map((k) => `<dt>${esc(k)}</dt><dd>${esc(o.rows[k]!)}</dd>`).join("")}</dl></section>`).join("")}</div><h2>What decides it</h2><p class="measure">${esc(b.decides)}</p>`;
  } else {
    const b = doc.body;
    body = `<div class="kit-prototype"><div class="kit-prototype__frame"><div class="kit-prototype__bar"><span>Sandboxed · kit look</span><div class="kit-prototype__sizes" role="group" aria-label="Prototype width"><button class="kit-prototype__size" type="button" aria-pressed="true" data-frame-width="390">Phone</button><button class="kit-prototype__size" type="button" aria-pressed="false" data-frame-width="1440">Desk</button></div></div><div class="kit-prototype__stage" role="region" aria-label="Prototype viewport" tabindex="0"><iframe src="${esc(base)}/p/${esc(p.id)}/frame" title="${esc(p.title)}" sandbox="allow-scripts" referrerpolicy="no-referrer" width="390" height="608"></iframe></div></div><p class="frame-status" role="status">Phone · 390 px</p></div><h2>Things to try</h2><ol class="try">${b.tryThis.map((s) => `<li>${esc(s)}</li>`).join("")}</ol><h2>It answers</h2><p class="measure">${esc(b.answers)}</p>`;
  }
  const heading = article?.title.trim() || p.title;
  const lead = article?.summary.trim() || p.answer;
  const stamp = article?.updatedAt || p.updatedAt;
  const time = stamp.replace("T", " ").slice(5, 16) + " UTC";
  const readTime = Math.max(1, Math.ceil((article ? article.markdown : JSON.stringify(doc.body)).split(/\s+/).length / 200));
  const label = doc.type[0]!.toUpperCase() + doc.type.slice(1);
  // One byline, directly under the title and before the dek and every control (APP-144).
  const credits = article ? articleCredits(article.contributors, shelf?.owner ?? "", p.provider, p.provider) : "";
  const stale = doc.type === "research" && !article && shelf?.stale ? STALE_LINE : "";
  const leadHtml = article
    ? `<p class="article-intro">${esc(lead)}</p>`
    : stale ? `<p class="answer stale-answer">${esc(p.answer)}</p>`
    : `<p class="answer${doc.type === "comparison" ? " verdict" : ""}">${doc.type === "comparison" ? mark("tick") : ""}<span>${esc(p.answer)}</span></p>`;
  const inner = `${shelf ? `<nav class="page-actions" aria-label="Page actions"><a class="back" href="${esc(shelf.back)}">Back to the shelf</a>${r && shelf.canPublish !== false ? ` <a class="back" href="${esc(base)}/publish/${esc(p.id)}">Make public</a>` : ""}</nav>` : ""}${shelf?.said ? `<p class="said" role="${shelf.said.ok ? "status" : "alert"}">${esc(shelf.said.text)}</p>` : ""}<div class="type">${mark(doc.type)}${label}</div><h1>${esc(heading)}</h1>${credits}${stale}${leadHtml}<div class="meta">${article ? "" : `<span>${providers.map(provider).join(" · ")}</span>`}${p.ticket ? `<span class="chip ticket">${ticketHref ? link(ticketHref, p.ticket) : esc(p.ticket)}</span>` : ""}<time datetime="${esc(stamp)}">${esc(time)}</time><span>${readTime} min read</span></div>${r && shelf ? shelfSave(p, base, shelf, r) : ""}${body}<footer class="foot"><span>v${p.version}${p.version > 1 ? ` · republished ${esc(p.updatedAt.replace("T", " ").slice(5, 16) + " UTC")}` : ""}${doc.type === "prototype" ? " · 2 MB cap" : ""}</span><span>Visible to shelf readers</span></footer>`;
  const extraHead = `${["tokens.css", "kit-mode.css", "kit-button.css", "kit-prototype.css", "typed.css"].map((s) => `<link rel="stylesheet" href="${esc(base)}/assets/${s}">`).join("")}<script src="${esc(base)}/assets/typed.js" defer></script>`;
  return { title: heading, inner, extraHead, htmlAttrs: 'data-kit-mode="cello-day"' };
}

export function typedPage(p: PageRecord, base: string, ticketHref: string | null, shelf?: PageShelf): string {
  const { title, inner, extraHead, htmlAttrs } = typedPageContent(p, base, ticketHref, shelf);
  return `<!doctype html><html lang="en" ${htmlAttrs}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)} · Tabor shelf</title>${extraHead}</head><body><main class="typed-page">${inner}</main></body></html>`;
}

export const FRAME_CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: https:";

/** Inline the kit because the sandbox cannot fetch styles or fonts. Apply its mode even without a root attribute. */
export function frameDocument(bundle: string): string {
  const css = Object.values(KIT_CSS).join("\n") + `\n:root {${modeBlock(KIT_CSS["tokens.css"]!, LIGHT_MODE)}}\n@media(prefers-color-scheme:dark){:root{${modeBlock(KIT_CSS["tokens.css"]!, DARK_MODE)}}}`;
  const injected = `<meta charset="utf-8"><style>${css}</style>`;
  if (/<head\b[^>]*>/i.test(bundle)) return bundle.replace(/<head\b[^>]*>/i, (head) => head + injected);
  // A body-only fragment remains valid HTML; never place style before a document's doctype.
  if (/<html\b[^>]*>/i.test(bundle)) return bundle.replace(/<html\b[^>]*>/i, (html) => html + `<head>${injected}</head>`);
  return `<!doctype html><html><head>${injected}</head><body>${bundle}</body></html>`;
}

// ---------------------------------------------------------------- safe card previews for all page types (APP-160)

interface ComparisonDiff {
  criterion: string;
  winner: string;
  other: string;
  otherOption?: string | undefined;
}

interface PrototypeSnapshot {
  heading?: string | undefined;
  lines: string[];
  controls: string[];
  /** Verified local shelf media path ("/m/<ULID>") referenced by the bundle; never remote. */
  localImage?: string | undefined;
}

export interface PagePreview {
  id: string;
  type: PageRecord["type"];
  title: string;
  answer: string;
  provider: PageRecord["provider"];
  by: string;
  ticket?: string | undefined;
  /** Verified local shelf media path ("/m/<ULID>") when the page has a local cover image; never remote. */
  localImage?: string | undefined;
  research?: {
    findings: number;
    sources: number;
    firstClaim?: string | undefined;
    figureCaption?: string | undefined;
  } | undefined;
  report?: {
    readMinutes: number;
    excerpt: string;
  } | undefined;
  comparison?: {
    winner: string;
    options: string[];
    diffs: ComparisonDiff[];
    decides: string;
  } | undefined;
  concept?: {
    caption: string;
    hasClip: boolean;
    fileId?: string;
    video?: { url: string; preview: { poster: string; durationMs: number; state: "ready" } };
    clipHost?: string | undefined;
    stepsDone: number;
    stepsTotal: number;
    nextStep?: string | undefined;
  } | undefined;
  prototype?: {
    snapshot: PrototypeSnapshot;
    tryFirst: string;
    tryCount: number;
    answers: string;
  } | undefined;
}

const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const PREVIEW_BATCH = 500;
const BUNDLE_BODY_SCAN_MAX = 65_536;

function localShelfImage(urls: readonly (string | undefined)[], mediaBases: readonly string[]): string | undefined {
  for (const url of urls) {
    if (!url) continue;
    const id = localMediaId(url, mediaBases);
    if (id && ULID_RE.test(id)) return `/m/${id}`;
  }
  return undefined;
}

function clipStr(s: string, max: number): string {
  const clean = s.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  const cut = clean.lastIndexOf(" ", max - 1);
  return `${clean.slice(0, cut > max / 2 ? cut : max - 1).replace(/[\s,;:.\u2013\u2014-]+$/, "")}…`;
}

/** Markdown as one plain line: no heading marks, list markers, quote marks, emphasis or link targets. */
function plainMarkdown(md: string): string {
  return md.split(/\r?\n/)
    .map((l) => l.replace(/^\s*(?:#{1,6}\s*|[-*+]\s+|\d+[.)]\s+|>\s*)+/, "").replace(/!\[[^\]]*\]\([^)]*\)/g, "").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/[`*_~]+/g, "").trim())
    .filter((l) => l && !/^#+$/.test(l))
    .join(" ").replace(/\s+/g, " ").trim();
}

/** First sentence of plain text, at most max characters and cut at a word. */
export function excerpt(text: string, max = 140): string {
  const one = plainMarkdown(text ?? "");
  if (!one) return "";
  const sent = /^(.+?[.!?])(?=\s|$)/.exec(one);
  const first = sent && sent[1]!.length >= 20 ? sent[1]! : one;
  return clipStr(first, max);
}

/** Estimated reading time for prose (200 words/min, minimum 1 min). */
export function readTime(text: string): string {
  return `${readMinutesOf(text)} min read`;
}

function readMinutesOf(text: string): number {
  const words = plainMarkdown(text).split(/\s+/).filter(Boolean).length;
  return Math.max(1, Math.ceil(words / 200));
}

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|quot|apos|lt|gt|nbsp);/gi, (raw, ent: string) => {
    const low = ent.toLowerCase();
    if (low === "amp") return "&";
    if (low === "quot") return '"';
    if (low === "apos") return "'";
    if (low === "lt") return "<";
    if (low === "gt") return ">";
    if (low === "nbsp") return " ";
    if (low.startsWith("#")) {
      const n = low[1] === "x" ? parseInt(low.slice(2), 16) : Number(low.slice(1));
      if (n >= 0x20 && n <= 0x10ffff && n !== 0x7f) return String.fromCodePoint(n);
    }
    return raw;
  });
}

function stripComments(html: string): string {
  let out = "";
  let pos = 0;
  while (pos < html.length) {
    const start = html.indexOf("<!--", pos);
    if (start === -1) { out += html.slice(pos); break; }
    out += html.slice(pos, start);
    const end = html.indexOf("-->", start + 4);
    if (end === -1) break;
    pos = end + 3;
  }
  return out;
}

function stripElement(html: string, tag: string): string {
  const lower = html.toLowerCase();
  const open = `<${tag}`;
  const close = `</${tag}`;
  let out = "";
  let pos = 0;
  while (pos < html.length) {
    const start = lower.indexOf(open, pos);
    if (start === -1) { out += html.slice(pos); break; }
    const next = lower[start + open.length];
    if (next && !/[\s/>]/.test(next)) {
      out += html.slice(pos, start + open.length);
      pos = start + open.length;
      continue;
    }
    out += html.slice(pos, start);
    const openEnd = html.indexOf(">", start + open.length);
    if (openEnd === -1) break;
    const end = lower.indexOf(close, openEnd + 1);
    if (end === -1) break;
    const closeEnd = html.indexOf(">", end + close.length);
    if (closeEnd === -1) break;
    pos = closeEnd + 1;
  }
  return out;
}

function stripTags(s: string): string {
  let out = "";
  let inTag = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === "<") { inTag = true; out += " "; }
    else if (ch === ">" && inTag) { inTag = false; }
    else if (!inTag) out += ch;
  }
  return out;
}

function cleanHtmlText(fragment: string, max: number): string {
  return clipStr(decodeEntities(stripTags(fragment)), max);
}

function attrOf(tagHtml: string, name: string): string {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
  const m = re.exec(tagHtml);
  return m ? decodeEntities(m[1] ?? m[2] ?? m[3] ?? "").trim() : "";
}

/** Collects up to `limit` clean text snippets from elements matching `tags`, in document order, linear-time. */
function collectElements(html: string, tags: ReadonlySet<string>, limit: number, maxLen: number): Array<{ tag: string; open: string; text: string }> {
  const out: Array<{ tag: string; open: string; text: string }> = [];
  const lower = html.toLowerCase();
  let pos = 0;
  while (pos < html.length && out.length < limit) {
    const lt = html.indexOf("<", pos);
    if (lt === -1) break;
    const gt = html.indexOf(">", lt + 1);
    if (gt === -1) break;
    const raw = lower.slice(lt + 1, gt);
    const m = /^([a-z][a-z0-9]*)(?=[\s/>]|$)/.exec(raw);
    if (!m || !tags.has(m[1]!)) { pos = gt + 1; continue; }
    const tag = m[1]!;
    const open = html.slice(lt, gt + 1);
    if (tag === "input") {
      out.push({ tag, open, text: "" });
      pos = gt + 1;
      continue;
    }
    const close = `</${tag}`;
    const end = lower.indexOf(close, gt + 1);
    if (end === -1) { pos = gt + 1; continue; }
    const closeEnd = html.indexOf(">", end + close.length);
    const inner = html.slice(gt + 1, end);
    out.push({ tag, open, text: cleanHtmlText(inner, maxLen) });
    pos = closeEnd === -1 ? end + close.length : closeEnd + 1;
  }
  return out;
}

/**
 * Extracts a safe, static, non-executing visual snapshot from a prototype HTML bundle.
 * Never executes code, never keeps raw HTML, and never retains remote/external URLs.
 */
export function extractPrototypeSnapshot(bundle: string, mediaBases: readonly string[] = []): PrototypeSnapshot {
  if (!bundle) return { lines: [], controls: [] };
  let cleaned = stripComments(bundle);
  for (const tag of ["script", "style", "noscript", "template", "svg", "head"]) cleaned = stripElement(cleaned, tag);
  cleaned = cleaned.slice(0, BUNDLE_BODY_SCAN_MAX);

  let localImage: string | undefined;
  for (const m of cleaned.matchAll(/<img\b[^>]*>/gi)) {
    const src = attrOf(m[0], "src");
    const local = localShelfImage([src], mediaBases);
    if (local) { localImage = local; break; }
  }

  const headings = collectElements(cleaned, new Set(["h1", "h2", "h3"]), 2, 80).map((e) => e.text).filter(Boolean);
  const heading = headings[0];

  const controls: string[] = [];
  const seenControls = new Set<string>();
  const addControl = (label: string) => {
    const c = clipStr(label, 28);
    if (!c || seenControls.has(c.toLowerCase()) || controls.length >= 3) return;
    seenControls.add(c.toLowerCase());
    controls.push(c);
  };
  for (const el of collectElements(cleaned, new Set(["button", "a", "input"]), 12, 40)) {
    if (el.tag === "input") {
      const type = attrOf(el.open, "type").toLowerCase();
      if (type === "hidden" || type === "password") continue;
      const val = (type === "submit" || type === "button" || type === "reset") ? attrOf(el.open, "value") : "";
      addControl(val || attrOf(el.open, "placeholder") || attrOf(el.open, "aria-label"));
    } else {
      addControl(el.text || attrOf(el.open, "aria-label") || attrOf(el.open, "title"));
    }
  }

  const lines: string[] = [];
  const seenLines = new Set<string>(heading ? [heading.toLowerCase()] : []);
  for (const c of seenControls) seenLines.add(c);
  const addLine = (s: string) => {
    const c = clipStr(s, 90);
    if (!c || seenLines.has(c.toLowerCase()) || lines.length >= 2) return;
    seenLines.add(c.toLowerCase());
    lines.push(c);
  };
  for (const el of collectElements(cleaned, new Set(["p", "li", "label", "figcaption", "blockquote"]), 8, 90)) {
    addLine(el.text);
  }
  if (!heading && !lines.length) {
    const withoutCtls = stripElement(stripElement(cleaned, "button"), "a");
    const fallback = cleanHtmlText(withoutCtls, 120);
    if (fallback) addLine(fallback);
  }

  return { ...(heading ? { heading } : {}), lines, controls, ...(localImage ? { localImage } : {}) };
}

interface PagePreviewRow {
  id: string;
  type: PageRecord["type"];
  title: string;
  answer: string;
  body: string;
  provider: PageRecord["provider"];
  ticket: string | null;
  images: string;
  doc: string | null;
  by: string;
  bundle: string | null;
}

/** Builds a compact, safe preview object from one pages row without retaining raw bundles or full bodies. */
function buildPagePreview(r: PagePreviewRow, mediaBases: readonly string[]): PagePreview {
  const images = (() => {
    try { return JSON.parse(r.images) as string[]; } catch { return []; }
  })();
  const docBody = (() => {
    if (!r.doc) return null;
    try { return JSON.parse(r.doc) as StoredPageDoc["body"]; } catch { return null; }
  })();
  const base: PagePreview = {
    id: r.id,
    type: r.type,
    title: r.title.replace(/[\u0000-\u001f\u007f]/g, " "),
    answer: r.answer,
    provider: r.provider,
    by: r.by,
    ...(r.ticket ? { ticket: r.ticket } : {}),
  };

  if (r.type === "research") {
    const b = docBody as Extract<StoredPageDoc, { type: "research" }>["body"] | null;
    const figureUrls = (b?.figures ?? []).map((f) => f.image);
    const lead = b?.cover ?? b?.figures?.[0];
    const localImage = localShelfImage([...(b?.cover ? [b.cover.image] : []), ...figureUrls, ...images], mediaBases);
    return {
      ...base,
      ...(localImage ? { localImage } : {}),
      research: {
        findings: b?.findings?.length ?? 0,
        sources: b?.sources?.length ?? 0,
        ...(b?.findings?.[0]?.claim ? { firstClaim: clipStr(b.findings[0].claim, 140) } : {}),
        ...(lead?.caption ? { figureCaption: clipStr(lead.caption, 100) } : {}),
      },
    };
  }

  if (r.type === "comparison") {
    const b = docBody as Extract<StoredPageDoc, { type: "comparison" }>["body"] | null;
    if (b?.options?.length && b.verdict?.winner) {
      const winnerName = b.verdict.winner;
      const winnerOpt = b.options.find((o) => o.name === winnerName) ?? b.options[0]!;
      const others = b.options.filter((o) => o !== winnerOpt);
      const criteria = Object.keys(winnerOpt.rows ?? {});
      const diffs: ComparisonDiff[] = [];
      for (const criterion of criteria) {
        const wVal = winnerOpt.rows[criterion]!;
        const otherOpt = others.find((o) => o.rows[criterion] !== wVal);
        if (otherOpt) {
          diffs.push({
            criterion: clipStr(criterion, 36),
            winner: clipStr(wVal, 40),
            other: clipStr(otherOpt.rows[criterion]!, 40),
            ...(others.length === 1 ? { otherOption: clipStr(otherOpt.name, 32) } : {}),
          });
        }
        if (diffs.length >= 2) break;
      }
      if (!diffs.length && others[0]) {
        for (const criterion of criteria.slice(0, 2)) {
          diffs.push({
            criterion: clipStr(criterion, 36),
            winner: clipStr(winnerOpt.rows[criterion]!, 40),
            other: clipStr(others[0].rows[criterion] ?? "", 40),
            ...(others.length === 1 ? { otherOption: clipStr(others[0].name, 32) } : {}),
          });
        }
      }
      return {
        ...base,
        comparison: {
          winner: clipStr(winnerName, 48),
          options: b.options.map((o) => clipStr(o.name, 36)),
          diffs,
          decides: clipStr(b.decides ?? "", 140),
        },
      };
    }
    return base;
  }

  if (r.type === "concept") {
    const b = docBody as Extract<StoredPageDoc, { type: "concept" }>["body"] | null;
    const fig = b?.figure as { image?: string; clip?: string; caption?: string } | undefined;
    const localImage = localShelfImage([fig?.image, ...images], mediaBases);
    const hasClip = typeof fig?.clip === "string" && fig.clip.trim().length > 0;
    const fileId = fig?.clip && localMediaId(fig.clip, mediaBases, "f");
    const clipHost = hasClip ? hostOf(fig!.clip) : "";
    const steps = b?.steps ?? [];
    const stepsDone = steps.filter((s) => s.state === "done").length;
    const nextStep = steps.find((s) => s.state === "todo")?.text ?? steps[0]?.text;
    return {
      ...base,
      ...(localImage ? { localImage } : {}),
      concept: {
        caption: clipStr(fig?.caption ?? "", 120),
        hasClip,
        ...(fileId && ULID_RE.test(fileId) ? { fileId } : {}),
        ...(clipHost ? { clipHost } : {}),
        stepsDone,
        stepsTotal: steps.length,
        ...(nextStep ? { nextStep: clipStr(nextStep, 90) } : {}),
      },
    };
  }

  if (r.type === "prototype") {
    const b = docBody as Extract<StoredPageDoc, { type: "prototype" }>["body"] | null;
    const snapshot = extractPrototypeSnapshot(r.bundle ?? "", mediaBases);
    return {
      ...base,
      prototype: {
        snapshot,
        tryFirst: clipStr(b?.tryThis?.[0] ?? "", 120),
        tryCount: b?.tryThis?.length ?? 0,
        answers: clipStr(b?.answers ?? "", 140),
      },
    };
  }

  // Markdown report
  const stripped = withoutTitle(r.body, r.title);
  const localImage = localShelfImage(images, mediaBases);
  return {
    ...base,
    ...(localImage ? { localImage } : {}),
    report: {
      readMinutes: readMinutesOf(stripped || r.body),
      excerpt: excerpt(stripped || r.body),
    },
  };
}

/**
 * Batch-loads compact card previews for page items already authorized by Library/Shelf.
 * One SQL query per 500 ids (no N+1) and zero queries when no page ids are present.
 */
export function pagePreviews(shelf: Shelf, ids: readonly string[], mediaBases: readonly string[] = []): Map<string, PagePreview> {
  const want = [...new Set(ids.filter((id) => typeof id === "string" && ULID_RE.test(id)))];
  const out = new Map<string, PagePreview>();
  if (!want.length) return out;
  for (let i = 0; i < want.length; i += PREVIEW_BATCH) {
    const batch = want.slice(i, i + PREVIEW_BATCH);
    const list = batch.map(() => "?").join(",");
    const rows = shelf.db.prepare(
      `SELECT p.id, p.type, p.title, p.answer, p.body, p.provider, p.ticket, p.images, p.doc, p.by, b.html AS bundle
       FROM pages p
       LEFT JOIN page_bundles b ON b.page_id = p.id AND p.type = 'prototype'
       WHERE p.id IN (${list})`,
    ).all(...batch) as unknown as PagePreviewRow[];
    const clips = new Map<string, NonNullable<PagePreview["concept"]>[]>();
    for (const row of rows) {
      const page = buildPagePreview(row, mediaBases);
      out.set(row.id, page);
      const concept = page.concept;
      if (concept?.fileId) {
        const group = clips.get(concept.fileId) ?? [];
        group.push(concept);
        clips.set(concept.fileId, group);
      }
    }
    // Owner wall only. Recheck references after deletion or toss, and never load a remote clip here.
    if (!clips.size) continue;
    const marks = Array.from(clips.keys(), () => "?").join(",");
    const ready = shelf.db.prepare(`SELECT cp.file_id, cp.duration_ms FROM clip_previews cp
      JOIN item_files f ON f.id = cp.file_id JOIN items i ON i.id = f.item_id
      WHERE cp.file_id IN (${marks}) AND cp.duration_ms IS NOT NULL AND i.state <> 'tossed'`).all(...clips.keys());
    for (const row of ready) {
      const id = String(row.file_id);
      const url = "/f/" + id;
      for (const concept of clips.get(id) ?? []) {
        concept.video = { url, preview: { state: "ready", poster: url + "/poster", durationMs: Number(row.duration_ms) } };
      }
    }
  }
  return out;
}
