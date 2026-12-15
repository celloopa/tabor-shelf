import type { IntakeChange } from "../../store/store.ts";
export type { IntakeChange };
import { localMediaId } from "../../store/media.ts";
// The signed-in shelf page, the library (spec part 7): server-rendered views over what library.ts read. Boards are home
// (stacks of pictures), a board opens into a wall of cards, an item opens beside the wall on a desktop and as a sheet on
// a phone, and Projects, Trail and the janitor's proposed set each have their own view. Every link and form works
// without the script; shelf.js makes the actions optimistic (keep, toss, life, add to a board) and adds drag, swipe and
// keys. Every value goes through esc(). A page's title and description are other people's words: the item view says so
// in one quiet line under the title, and the wall gives each title the same note in its title attribute. Times and days
// are the shelf's home zone (HOME_TZ, dates.ts), never UTC; the owner's own handle reads "You".
import type { ItemLife, ItemType, ShelfBoard, ShelfItem } from "../../generated/types.ts";
import type { ArticleView } from "../articles.ts";
import { excerpt, readTime, type PagePreview } from "./typed.ts";
export { excerpt, readTime };
import { HOME_TZ } from "../dates.ts";
import { esc, hostOf, safeHref } from "./html.ts";
import { renderMarkdown } from "./markdown.ts";
import { additionsHtml, articleByline, articleCredits, articleReader, STALE_LINE, button, hidden, layout, noteParts, withoutTitle, type ButtonStyle } from "./render.ts";
import { agentView, avatar, handoffsView, itemHanded, teamView, type AgentRow, type HandForm } from "./agents-views.ts";
import type { AgentPage, AgentWeek, Handoff } from "./agents.ts";
import { lifeShow, type AllState, type BoardSummary, type ImageDims, type ItemDetail, type JanitorData, type ProjectData, type ProjectSummary, type Rail, type SetChange, type Show, type TrailEvent, type TrailOnly, type View, type WallData } from "./library.ts";

export type Q = Record<string, string | undefined>;

type NavSection = "wiki" | "boards" | "projects" | "agents" | "trail" | "none";
type RailActive =
  | "suggested"
  | "kept"
  | "tossed"
  | "pages"
  | "pending"
  | "collect"
  | "apps"
  | "janitor"
  | "handoffs"
  | "none"
  | { board: string }
  | { agent: string }
  | { project: string };
type DockActive = "wiki" | "suggested" | "boards" | "review" | "none";

export interface Ctx {
  base: string;
  csrf: string;
  now: number;
  /** The owner's handle: it reads "You" on his page. */
  owner: string;
  /** Whether the active session belongs to the shelf owner (controls owner-only chrome links and counts). */
  isOwner?: boolean | undefined;
  /** Owner-only accurate pending Wiki review total (omitted for non-owners or when unavailable). */
  wikiPendingCount?: number | undefined;
  /** Current search query shown in the top bar. */
  searchQ?: string | undefined;
  /** The page's own path and query (base included), for the no-script forms to come back to. */
  back: string;
  /** The current view's query, without the open item. */
  q: Q;
  rail: Rail;
  /** A ticket's link from TABOR_TICKET_URL, or null. */
  ticketHref: (ticket: string) => string | null;
  notice?: string | undefined;
  /** A plain line on how a no-script form went (?said=, spec parts 7 and 17), shown as a status, not an error. */
  status?: string | undefined;
  /** Every agent at work, with how many handoffs wait for it (spec part 17): the rail, the hand form and the item. */
  agents: AgentRow[];
  /** Readable articles keyed by item/page id (APP-128). */
  mediaBases?: string[];
  notes?: ArticleView["additions"];
  articles?: ReadonlyMap<string, ArticleView> | undefined;
  /** Compact previews for page items (APP-160), batch-loaded without N+1. */
  pages?: ReadonlyMap<string, PagePreview> | undefined;
  /** Stored pixel dimensions keyed by local image URL (`/f/<id>`), for layout-stable cards (APP-113). */
  dims?: ReadonlyMap<string, ImageDims> | undefined;
  intakeItems?: ReadonlyMap<string, ShelfItem | null>;
  /** The open item had a write-up that no longer matches its original (APP-144); no article is shown. */
  staleArticle?: boolean | undefined;
}

/** A link on the page: the base, then the query's non-empty values in order. */
export function link(base: string, q: Q): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v) p.set(k, v);
  const s = p.toString();
  return `${base}/${s ? `?${s}` : ""}`;
}

export const itemHref = (c: Ctx, id: string) => link(c.base, { ...c.q, item: id });
const boardHref = (c: Ctx, id: string) => link(c.base, { board: id });
const projectHref = (c: Ctx, key: string) => link(c.base, { project: key });
export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const who = (c: Ctx, handle: string) => handle === c.owner ? "You" : handle;
/** The same inside a sentence: "saved by you". */
const whoIn = (c: Ctx, handle: string) => handle === c.owner ? "you" : handle;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

// ---------------------------------------------------------------- times, in the shelf's home zone

const ZONED = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat("en-US", { ...o, timeZone: HOME_TZ });
const DAY_HEAD = ZONED({ weekday: "long", month: "short", day: "numeric" });
const CLOCK = ZONED({ hour: "numeric", minute: "2-digit" });
const DATE = ZONED({ month: "short", day: "numeric" });
const DATE_YEAR = ZONED({ month: "short", day: "numeric", year: "numeric" });
const KEY = new Intl.DateTimeFormat("en-CA", { timeZone: HOME_TZ, year: "numeric", month: "2-digit", day: "2-digit" });
/** The home-zone day of an instant, as YYYY-MM-DD, for grouping. */
const dayOf = (t: string | number) => KEY.format(new Date(t));
/** "Nov 30", with the year when it isn't this year's. */
function dateOf(iso: string, now: number): string {
  const t = new Date(iso);
  return (dayOf(iso).slice(0, 4) === dayOf(now).slice(0, 4) ? DATE : DATE_YEAR).format(t);
}

/** "just now", "5 minutes ago", "3 hours ago", "8 days ago", or the date for anything older than a month. */
export function since(iso: string, now: number): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${plural(Math.floor(s / 60), "minute")} ago`;
  if (s < 86_400) return `${plural(Math.floor(s / 3600), "hour")} ago`;
  if (s < 30 * 86_400) return `${plural(Math.floor(s / 86_400), "day")} ago`;
  return `on ${dateOf(iso, now)}`;
}
const when = (iso: string, now: number) => `<time datetime="${esc(iso)}">${esc(since(iso, now))}</time>`;

// ---------------------------------------------------------------- marks (drawn for the shelf, not a stock set)

const MARK = `<svg class="mark" width="20" height="20" viewBox="0 0 20 20" aria-hidden="true"><rect x="2" y="3" width="7" height="9" rx="2" fill="currentColor"/><rect x="11" y="3" width="7" height="5" rx="2" fill="currentColor" opacity=".55"/><rect x="11" y="10" width="7" height="7" rx="2" fill="currentColor" opacity=".8"/><rect x="2" y="14" width="7" height="3" rx="1.5" fill="currentColor" opacity=".35"/></svg>`;
const SEARCH = `<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="5" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M11 11l3.5 3.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`;
const LOOP = `<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M2.5 6a3.5 3.5 0 1 0 1-2.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><path d="M2 1.5v2.5h2.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const DONE = `<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M2 6.5l2.5 2.5L10 3.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const OPEN = `<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="6" r="4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-dasharray="2 2"/></svg>`;
const PLAY = `<svg width="10" height="12" viewBox="0 0 10 12" aria-hidden="true"><path d="M1 1l8 5-8 5z" fill="currentColor"/></svg>`;
const CHEV = `<svg class="chev" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M4 2.5L7.5 6 4 9.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
// The rail's marks for rows with no picture of their own: new saves, kept, the janitor, a board or project with none.
const RAIL_MARKS = {
  inbox: `<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 9.5l1.6-5.2A1 1 0 0 1 4.6 3.5h6.8a1 1 0 0 1 1 .8L14 9.5V12a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 12z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M2 9.5h3.5l1 1.5h3l1-1.5H14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>`,
  kept: `<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.5h8a.5.5 0 0 1 .5.5v10.6l-4.5-2.8-4.5 2.8V3a.5.5 0 0 1 .5-.5z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>`,
  bin: `<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.6 8.5a1 1 0 0 0 1 .9h3.8a1 1 0 0 0 1-.9l.6-8.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  book: `<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 3.2A1.2 1.2 0 0 1 4.2 2H13v10.5H4.2A1.2 1.2 0 0 0 3 13.7z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M3 13.7V3.2M5.5 5.2h5M5.5 7.8h4" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`,
  check: `<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.8" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M5.4 8.2l1.8 1.8 3.6-3.8" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  paper: `<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.5h5.5L12.5 5.5V13a.8.8 0 0 1-.8.8H4.8A.8.8 0 0 1 4 13z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M9.5 2.5v3h3M6 8.2h4M6 10.7h3" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`,
  connector: `<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M6.2 9.8l3.6-3.6M4.8 8.4l-1.3 1.3a2.2 2.2 0 1 0 3.1 3.1l1.3-1.3M8.1 5.1l1.3-1.3a2.2 2.2 0 1 1 3.1 3.1l-1.3 1.3" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  transfer: `<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 5.5h9.5m0 0L10 3m2.5 2.5L10 8M13 10.5H3.5m0 0L6 8m-2.5 2.5L6 13" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
  sort: `<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="3" width="5" height="4" rx="1" fill="currentColor"/><rect x="9" y="3" width="5" height="4" rx="1" fill="currentColor" opacity=".45"/><rect x="2" y="9" width="5" height="4" rx="1" fill="currentColor" opacity=".45"/><rect x="9" y="9" width="5" height="4" rx="1" fill="currentColor"/></svg>`,
  board: `<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="4.5" width="11" height="9" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M4.5 2.5h7" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`,
  project: `<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 4.5a1 1 0 0 1 1-1h3l1.5 1.5h4.5a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>`,
  menu: `<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>`,
};

// ---------------------------------------------------------------- words about an item

/** A note's title and dek, cleaned: a line of bare heading marks ("#") is never its title. */
const noteText = (item: ShelfItem) => (item.text ?? "").replace(/^[ \t]*#+[ \t]*$/gm, "");
const noteOf = (item: ShelfItem) => noteParts(noteText(item));

/** What to call an item: its title (someone else's words), an idea's own words, or the link's host and path. */
export function titleOf(item: ShelfItem): { text: string; thirdParty: boolean } {
  if (item.kind === "idea") return { text: noteOf(item).title, thirdParty: false };
  if (item.title) return { text: item.title, thirdParty: true };
  let path = "";
  try { path = item.url ? new URL(item.url).pathname : ""; } catch { /* host only */ }
  return { text: `${hostOf(item.url)}${path === "/" ? "" : path}`, thirdParty: false };
}

export const FROM_PAGE_TITLE = "Title from the page: someone else's words";
/** The type's readable name, one and many: "Video", "Videos". */
export const TYPE_NAMES: Record<ItemType, [string, string]> = {
  post: ["Post", "Posts"], thread: ["Thread", "Threads"], article: ["Article", "Articles"], video: ["Video", "Videos"], repo: ["Repo", "Repos"],
  tool: ["Tool", "Tools"], paper: ["Paper", "Papers"], idea: ["Idea", "Ideas"], person: ["Person", "People"], product: ["Product", "Products"],
  image: ["Image", "Images"], audio: ["Audio", "Audio"], other: ["Other", "Other"],
};
const typeOf = (item: ShelfItem) => item.kind === "idea" ? "Note" : item.kind === "page" ? "Page" : item.classifiers?.type ? TYPE_NAMES[item.classifiers.type][0] : "Link";

function lifeLabel(life: ItemLife | undefined): string {
  const s = life?.state ?? "unused";
  if (s === "resource") return `<span class="life res">${LOOP}Come back to${life!.works ? ` · ${life!.works}×` : ""}</span>`;
  if (s === "one-off") return `<span class="life">${DONE}One-off, done</span>`;
  return `<span class="life">${OPEN}Unused</span>`;
}

// ---------------------------------------------------------------- pictures and media

const fileUrl = (c: Ctx, url: string) => `${c.base}${url}`;
const videoOf = (item: ShelfItem, c: Ctx) => (item.files ?? []).find((f) => f.mime.startsWith("video/")) ?? c.pages?.get(item.id)?.concept?.video;
function imageOf(item: ShelfItem, c: Ctx) {
  // Never contact a remote site just because someone browsed a board.
  if (item.kind === "page") {
    const local = c.pages?.get(item.id)?.localImage;
    if (local) return { url: local };
    for (const image of item.images ?? []) {
      const id = localMediaId(image, c.mediaBases ?? []);
      if (id && /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(id)) return { url: "/m/" + id };
    }
  }
  return item.picture ?? (item.files ?? []).find((f) => f.mime.startsWith("image/"));
}

const PAGE_LABELS: Record<PagePreview["type"], string> = {
  research: "Research", report: "Report", comparison: "Comparison", concept: "Concept", prototype: "Prototype",
};

function kindLabel(item: ShelfItem, c?: Ctx): string {
  if (c?.articles?.has(item.id)) return "Article";
  if (item.kind === "page") {
    const page = c?.pages?.get(item.id);
    if (page) return PAGE_LABELS[page.type];
    return item.reference ? "Research" : "Page";
  }
  return typeOf(item);
}

const pvHead = (kind: string, meta = "") =>
  `<span class="pv-head"><span class="pv-kind">${esc(kind)}</span>${meta ? `<span class="pv-meta">${esc(meta)}</span>` : ""}</span>`;

function pageTile(item: ShelfItem, c: Ctx, page: PagePreview | undefined): string {
  const by = page?.by || item.savers[0]?.by || "";
  const byWho = by ? whoIn(c, by) : "";
  const wrap = (cls: string, inner: string) =>
    `<span class="pic-none preview-card ${cls}" data-truncates="the item view">${inner}</span>`;

  if (page?.type === "comparison") {
    const cmp = page.comparison;
    const summary = excerpt(page.answer || cmp?.decides || item.body || "", 110);
    if (!cmp) {
      return wrap("preview-comparison", `${pvHead("Comparison")}<span class="q">${esc(summary || "Comparison")}</span>${byWho ? `<span class="src">Comparison by ${esc(byWho)}</span>` : ""}`);
    }
    const diffs = cmp.diffs.length
      ? `<span class="pv-diffs">${cmp.diffs.map((d) => `<span class="pv-diff"><span class="pv-k">${esc(d.criterion)}</span><span class="pv-v"><b>${esc(d.winner)}</b>${d.other ? ` vs ${esc(d.other)}` : ""}</span></span>`).join("")}</span>`
      : "";
    const foot = cmp.options.length === 2 ? cmp.options.join(" vs ") : `${cmp.winner} · ${plural(Math.max(1, cmp.options.length - 1), "other option")}`;
    return wrap("preview-comparison", `${pvHead("Comparison", plural(cmp.options.length, "option"))}<span class="pv-verdict">${DONE}<span>Winner: <b>${esc(cmp.winner)}</b></span></span>${summary ? `<span class="q">${esc(summary)}</span>` : ""}${diffs}<span class="src">${esc(foot)}</span>`);
  }

  if (page?.type === "concept") {
    const con = page.concept;
    const stepsMeta = con?.stepsTotal ? `${con.stepsDone}/${con.stepsTotal} steps` : "";
    const headMeta = con?.hasClip ? (stepsMeta ? `Clip · ${stepsMeta}` : "Clip") : stepsMeta;
    const summary = excerpt(page.answer || con?.caption || item.body || "");
    const clipBox = con?.hasClip
      ? `<span class="pv-clip">${PLAY}<span>${esc(excerpt(con.caption, 90) || "Clip on page")}${con.clipHost ? ` · ${esc(con.clipHost)}` : ""}</span></span>`
      : "";
    const capNote = !con?.hasClip && con?.caption && excerpt(con.caption) !== summary
      ? `<span class="pv-note">${esc(excerpt(con.caption, 100))}</span>`
      : "";
    const src = `${byWho ? `Concept by ${esc(byWho)}` : "Concept"}${con?.hasClip ? " · Open page to watch" : ""}`;
    return wrap("preview-concept", `${pvHead("Concept", headMeta)}${clipBox}<span class="q">${esc(summary || "Concept")}</span>${capNote}<span class="src">${src}</span>`);
  }

  if (page?.type === "prototype") {
    const proto = page.prototype;
    const snap = proto?.snapshot;
    const imgHtml = snap?.localImage
      ? `<img class="pv-proto-img" src="${esc(fileUrl(c, snap.localImage))}" alt="" loading="lazy" decoding="async">`
      : "";
    const shotHeading = snap?.heading ? `<span class="pv-shot-h">${esc(snap.heading)}</span>` : "";
    const shotLines = (snap?.lines ?? []).map((l) => `<span class="pv-shot-p">${esc(l)}</span>`).join("");
    const fallbackShot = !imgHtml && !shotHeading && !shotLines
      ? `<span class="pv-shot-p">${esc(proto?.tryFirst || proto?.answers || excerpt(page.answer || item.body || "", 90) || "Interactive prototype")}</span>`
      : "";
    const shotCtls = snap?.controls.length
      ? `<span class="pv-shot-ctls">${snap.controls.map((lbl) => `<span class="pv-shot-ctl">${esc(lbl)}</span>`).join("")}</span>`
      : "";
    const summary = excerpt(page.answer || proto?.answers || item.body || "", 120);
    const src = `${byWho ? `Prototype by ${esc(byWho)}` : "Prototype"}${proto?.tryCount ? ` · ${esc(plural(proto.tryCount, "thing"))} to try` : ""}`;
    return wrap("preview-proto", `${pvHead("Prototype", "Static preview")}<span class="pv-proto-shot" aria-hidden="true"><span class="pv-proto-bar"><i></i><i></i><i></i></span><span class="pv-proto-body">${imgHtml}${shotHeading}${shotLines}${fallbackShot}${shotCtls}</span></span>${summary ? `<span class="q">${esc(summary)}</span>` : ""}<span class="src">${src}</span>`);
  }

  if (page?.type === "research" || item.reference) {
    const res = page?.research;
    const summary = excerpt(page?.answer || item.body || "") || excerpt(res?.firstClaim ?? "");
    const meta = res?.findings ? plural(res.findings, "finding") : "";
    const src = `${byWho ? `Research by ${esc(byWho)}` : "Research"}${res?.sources ? ` · ${esc(plural(res.sources, "source"))}` : ""}`;
    return wrap("preview-research article-tile", `${pvHead("Research", meta)}<span class="q">${esc(summary || "Research study")}</span><span class="src">${src}</span>`);
  }

  // Markdown report or untyped page fallback (never repeats title or raw Markdown).
  const cleaned = withoutTitle(item.body ?? "", item.title ?? "");
  const summary = page?.report?.excerpt || excerpt(cleaned);
  const mins = page?.report ? `${page.report.readMinutes} min read` : cleaned ? readTime(cleaned) : "";
  const ticket = page?.ticket ?? item.ticket;
  const label = page?.type === "report" || cleaned ? "Report" : "Page";
  const src = `${byWho ? `${label} by ${esc(byWho)}` : label}${ticket ? ` · ${esc(ticket)}` : ""}`;
  return wrap("preview-report article-tile", `${pvHead(label, mins)}<span class="q">${esc(summary || (ticket ? `${label} for ${ticket}` : "Markdown report"))}</span><span class="src">${src}</span>`);
}

/** The no-picture tile. On a card (c given) it never repeats the caption's title: an article, research page, report,
 *  comparison, concept or prototype shows its structured safe preview, a long note its first line after the title, a
 *  short note who wrote it (plus saver note when present), and a link the first sentence of its summary (or saver note)
 *  or else its site. As a stack's cover it shows the cleaned title and the site or kind; as a mini beside a caption it
 *  shows only the site or kind, so a link's path is printed once, in the caption. */
type TileMode = "card" | "cover" | "mini";
function tile(item: ShelfItem, c?: Ctx, mode: TileMode = c ? "card" : "cover"): string {
  const host = hostOf(item.url);
  const words = (q: string, src: string, cls = "", head = "") =>
    `<span class="pic-none${cls}" data-truncates="the item view">${head}<span class="q">${esc(q)}</span>${src ? `<span class="src">${src}</span>` : ""}</span>`;
  if (mode === "mini") return words(host || kindLabel(item, c), "", ` host${item.kind === "idea" ? " note" : ""}`);
  const article = c?.articles?.get(item.id);
  if (mode === "card" && article && c) {
    const attr = articleByline(article.contributors, c.owner, item.savers[0]?.by);
    const summary = excerpt(article.summary) || excerpt(withoutTitle(article.markdown, article.title));
    return words(summary, attr ? esc(attr) : "", " article-tile", pvHead("Article", readTime(article.markdown)));
  }
  if (mode === "card" && item.kind === "page" && c) return pageTile(item, c, c.pages?.get(item.id));
  if (item.kind === "idea") {
    const parts = noteOf(item);
    if (mode === "cover" || !c) return words(parts.title, "", " note");
    const s = item.savers[0];
    const ownerLabel = s ? (who(c, s.by) === "You" ? "Your note" : `${s.by}'s note`) : "A note";
    const saverNote = item.savers.find((x) => x.note?.trim())?.note?.trim() ?? "";
    if (parts.long) {
      const body = excerpt(parts.dek);
      const q = (body && body !== parts.title ? body : excerpt(saverNote)) || ownerLabel;
      return words(q, `${s ? `By ${esc(whoIn(c, s.by))} · ` : ""}${when(item.createdAt, c.now)}`, " note long-note");
    }
    const noteExcerpt = saverNote ? excerpt(saverNote) : "";
    if (noteExcerpt && noteExcerpt !== parts.title) {
      return words(noteExcerpt, `${esc(ownerLabel)} · ${when(item.createdAt, c.now)}`, " note long-note");
    }
    return `<span class="pic-none note"><span class="q">${esc(ownerLabel)}</span><span class="src">${when(item.createdAt, c.now)}</span></span>`;
  }
  const t = titleOf(item);
  if (mode === "cover") {
    if (item.kind === "page") return words(article?.title.trim() || t.text, esc(kindLabel(item, c)));
    return words(item.title ? t.text : host || t.text, esc(item.title ? host || typeOf(item) : typeOf(item)));
  }
  const source = host || item.classifiers?.source || "";
  const rawDesc = item.description?.trim() && item.description.trim() !== item.title?.trim() ? item.description : "";
  const saverNote = item.savers.find((s) => s.note?.trim())?.note?.trim() ?? "";
  const dek = rawDesc ? excerpt(rawDesc) : (saverNote && saverNote !== item.title?.trim() ? excerpt(saverNote) : "");
  return dek ? words(dek, esc(source || typeOf(item)), " link-summary") : words(source || typeOf(item), esc(typeOf(item)), " host");
}

/** A card's or the item view's main picture: a playable file, else the page picture, else the tile. On a card a video
 *  is its poster with a play chip (its length once the script reads it): the chip plays it in place, and without the
 *  script the chip opens the item, where the video has its controls. The loading line shows only while the script
 *  says it's loading (data-state), so without the script a picture is never stuck behind it. */
function media(c: Ctx, item: ShelfItem, where: "card" | "detail", dims: ReadonlyMap<string, ImageDims> | undefined = c.dims): string {
  if (item.kind === "page" && where === "detail") return "";
  const video = videoOf(item, c);
  const image = imageOf(item, c);
  const t = titleOf(item);
  const open = where === "card" ? `<a class="open" href="${esc(itemHref(c, item.id))}" tabindex="-1" aria-hidden="true"></a>` : "";
  if (video) {
    const preview = video.preview;
    const poster = preview?.poster ? ` poster="${esc(fileUrl(c, preview.poster))}"` : "";
    const seconds = Math.ceil((preview?.durationMs ?? 0) / 1000);
    const duration = seconds ? Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0") : "Play";
    const state = poster ? "" : `<span class="preview-state">${preview?.state === "failed" ? "Preview unavailable" : "Preparing preview"}</span>`;
    if (where === "detail") return `<div class="pic" data-media="video"><video controls preload="metadata" playsinline src="${esc(fileUrl(c, video.url))}"${poster} aria-label="${esc(t.text)}"></video><span class="pic-msg" aria-hidden="true">Loading video</span>${state}</div>`;
    return `<div class="pic" data-media="video"><video preload="none" playsinline src="${esc(fileUrl(c, video.url))}"${poster} aria-hidden="true" tabindex="-1"></video><span class="pic-msg" aria-hidden="true">Loading video</span>${state}${open}<a class="media-ctl" href="${esc(itemHref(c, item.id))}" data-play aria-label="Play ${esc(t.text)}"><span class="pp">${PLAY}</span><span class="tm" data-dur>${duration}</span></a></div>`;
  }
  if (image) {
    const d = dims?.get(image.url);
    const sizeAttrs = d && d.width > 0 && d.height > 0 ? ` width="${d.width}" height="${d.height}"` : "";
    return `<div class="pic" data-media="picture"><img src="${esc(fileUrl(c, image.url))}"${sizeAttrs} alt="${where === "detail" ? esc(t.text) : ""}" loading="lazy" decoding="async"><span class="pic-msg" aria-hidden="true">Loading picture</span>${open}</div>`;
  }
  if (where === "detail" && item.kind === "idea" && (c.articles?.has(item.id) || noteOf(item).long)) return "";
  return `<div class="pic tile">${where === "card" ? tile(item, c, "card") : tile(item, undefined, "cover")}${open}</div>`;
}

/** A small square: a stack's layer, a rail row, a trail mini. Beside its own caption (mode "mini") a tile shows only
 *  the site or the type. */
export function thumb(c: Ctx, item: ShelfItem | undefined, mode: "cover" | "mini" = "cover"): string {
  if (!item) return "";
  const poster = videoOf(item, c)?.preview?.poster;
  const image = poster ? { url: poster } : imageOf(item, c);
  return image ? `<img src="${esc(fileUrl(c, image.url))}" alt="" loading="lazy" decoding="async">` : tile(item, c, mode);
}

// ---------------------------------------------------------------- actions

/** A keep, toss or restore: one item or several. The kit Button's markup, so it is one control style everywhere. */
function reviewForm(c: Ctx, ids: string[], action: "keep" | "toss", label: string, style: ButtonStyle, cls = ""): string {
  // Keep-all stands alone in the head, so it is its own scope for the pending and rolled-back marks.
  return `<form method="post" action="${esc(c.base)}/review"${cls === "all" ? " data-action-scope" : ""} data-review="${action}">${hidden("csrf", c.csrf)}${hidden("action", action)}${hidden("back", c.back)}${ids.map((id) => hidden("ids", id)).join("")}${button(style, esc(label), { size: cls === "all" ? "touch" : "compact", cls: `${action}${cls ? ` ${cls}` : ""}`, attrs: ` data-action="${action}"` })}</form>`;
}

/** Keep and Toss (or Restore): one row of two compact outlined buttons, side by side at any width. */
function reviewActs(c: Ctx, item: ShelfItem): string {
  if (item.state === "kept") return "";
  const keep = reviewForm(c, [item.id], "keep", item.state === "tossed" ? "Restore" : "Keep", "secondary");
  const toss = item.state === "suggested" ? reviewForm(c, [item.id], "toss", "Toss", "secondary") : "";
  return `<div class="acts">${keep}${toss}</div>`;
}

// ---------------------------------------------------------------- a card

function previewText(c: Ctx, item: ShelfItem, title: string) {
  const article = c.articles?.get(item.id);
  const page = item.kind === "page" ? c.pages?.get(item.id) : undefined;
  const parts = !article && item.kind === "idea" ? noteOf(item) : null;
  const heading = article?.title.trim() || title;
  return { article, page, parts, heading };
}

export function card(c: Ctx, item: ShelfItem, life: ItemLife | undefined, opts: { why?: string } = {}): string {
  const t = titleOf(item);
  const { article, page, parts, heading } = previewText(c, item, t.text);
  const video = videoOf(item, c);
  const hasMedia = !!(video || imageOf(item, c));
  let dek = "";
  let attr = "";
  let meta = "";
  if (hasMedia && (!video || page?.concept || article)) {
    if (article) {
      dek = excerpt(article.summary) || excerpt(withoutTitle(article.markdown, article.title));
      attr = articleByline(article.contributors, c.owner, item.savers[0]?.by);
      meta = `Article · ${readTime(article.markdown)}`;
    } else if (item.kind === "page") {
      const by = page?.by || item.savers[0]?.by || "";
      const byWho = by ? whoIn(c, by) : "";
      if (page?.type === "research" || item.reference) {
        dek = excerpt(page?.answer || item.body || "") || excerpt(page?.research?.firstClaim ?? "");
        attr = [byWho ? `Research by ${byWho}` : "Research", page?.research?.findings ? plural(page.research.findings, "finding") : "", page?.research?.sources ? plural(page.research.sources, "source") : ""].filter(Boolean).join(" · ");
      } else if (page?.type === "concept") {
        dek = excerpt(page.answer || page.concept?.caption || item.body || "");
        attr = [byWho ? `Concept by ${byWho}` : "Concept", page.concept?.stepsTotal ? `${page.concept.stepsDone}/${page.concept.stepsTotal} steps` : ""].filter(Boolean).join(" · ");
      } else {
        const cleaned = withoutTitle(item.body ?? "", item.title ?? "");
        dek = page?.report?.excerpt || excerpt(cleaned);
        const mins = page?.report ? `${page.report.readMinutes} min read` : cleaned ? readTime(cleaned) : "";
        attr = [byWho ? `Report by ${byWho}` : "Report", page?.ticket ?? item.ticket ?? "", mins].filter(Boolean).join(" · ");
      }
    } else if (parts) {
      const s = item.savers[0];
      const saverNote = item.savers.find((x) => x.note?.trim())?.note?.trim() ?? "";
      dek = parts.long ? (excerpt(parts.dek) || excerpt(saverNote)) : excerpt(saverNote);
      attr = parts.long
        ? (s ? `By ${whoIn(c, s.by)}` : "Note")
        : (s ? (who(c, s.by) === "You" ? "Your note" : `${s.by}'s note`) : "A note");
    } else if (item.kind === "link") {
      const host = hostOf(item.url);
      const source = host || item.classifiers?.source || "";
      const rawDesc = item.description?.trim() && item.description.trim() !== item.title?.trim() ? item.description : "";
      const saverNote = item.savers.find((s) => s.note?.trim())?.note?.trim() ?? "";
      dek = rawDesc ? excerpt(rawDesc) : (saverNote && saverNote !== item.title?.trim() ? excerpt(saverNote) : "");
      const kindName = typeOf(item);
      attr = source ? (kindName !== "Link" ? `${source} · ${kindName}` : source) : kindName;
    }
  } else if (hasMedia && video) {
    dek = article ? excerpt(article.summary) : parts?.long ? excerpt(parts.dek) : "";
    attr = article ? articleByline(article.contributors, c.owner, item.savers[0]?.by) : parts?.long && item.savers[0] ? `By ${whoIn(c, item.savers[0].by)}` : "";
  }
  const liveEntry = item.kind === "page" && page?.type === "prototype"
    ? `<div class="pv-entry"><a class="kit-button pv-live" data-style="secondary" data-size="compact" href="${esc(c.base)}/p/${esc(item.id)}?back=${esc(encodeURIComponent(c.back))}" aria-label="Open live sandbox for ${esc(heading)}">Open live sandbox</a></div>`
    : "";
  const topics = item.classifiers?.topics ?? [];
  const isNew = item.state === "suggested";
  // A new card's New mark sits on its state line, above Keep and Toss, so the two buttons keep one row on a phone.
  const state = isNew ? `<span class="newn">New</span>` : item.state === "tossed" ? `<span class="badge">Tossed</span>` : lifeLabel(life);
  // A page's "private" only means not public (spec part 11): shelf readers see it, so its card carries no Private badge.
  const extra = `${item.visibility === "private" && item.kind !== "page" ? `<span class="badge priv">Private</span>` : ""}${opts.why ? `<span class="why">${esc(opts.why)}</span>` : ""}`;
  return `<article class="card" id="i-${esc(item.id)}" data-id="${esc(item.id)}" data-state="${esc(item.state)}" data-show="${lifeShow(item, life)}" data-handable="${item.visibility === "shared" && item.state !== "tossed" && item.kind !== "page"}" data-action-scope>
${media(c, item, "card")}
<a class="ct" href="${esc(itemHref(c, item.id))}"${!article && t.thirdParty ? ` title="${FROM_PAGE_TITLE}"` : ""}>${esc(heading)}</a>
${dek ? `<p class="card-dek">${esc(dek)}</p>` : ""}
${attr ? `<p class="card-attr">${esc(attr)}</p>` : ""}
${meta ? `<p class="card-meta">${esc(meta)}</p>` : ""}
${liveEntry}
${topics.length ? `<ul class="tags" aria-label="Tags">${topics.map((x) => `<li class="tag">${esc(x)}</li>`).join("")}</ul>` : ""}
${state || extra ? `<div class="crow">${state}${extra}</div>` : ""}
${reviewActs(c, item)}
</article>`;
}

function wall(c: Ctx, items: ShelfItem[], lives: Map<string, ItemLife>, why?: (i: ShelfItem) => string | undefined, tight = false): string {
  return `<div class="wall${tight ? " tight" : ""}">${items.map((i) => card(c, i, lives.get(i.id), { ...(why?.(i) ? { why: why(i)! } : {}) })).join("\n")}</div>`;
}

// ---------------------------------------------------------------- stacks

/** A board with nothing on it yet: its top card says so, never a blank one. */
const EMPTY_COVER = `<span class="pic-none empty-cover"><span class="q">Nothing here yet</span><span class="src">Add items from an item's Boards</span></span>`;

/** A stack: up to three covers, then its name and count; the new count sits on the caption row, never over a cover. */
function stack(c: Ctx, o: { href: string; name: string; count: number; newCount?: number; covers: ShelfItem[]; topics?: string[]; board?: string; meta?: string; small?: boolean; loose?: boolean }): string {
  const layers = [...o.covers].slice(0, 3).reverse();
  while (layers.length < 3) layers.unshift(undefined as unknown as ShelfItem);
  return `<a class="stack${o.small ? " small" : ""}${o.loose ? " loose" : ""}" href="${esc(o.href)}"${o.board ? ` data-board="${esc(o.board)}"` : ""}>
<span class="pile" aria-hidden="true">${layers.map((it, i) => `<span>${it ? thumb(c, it) : i === 2 && !o.loose ? EMPTY_COVER : ""}</span>`).join("")}</span>
<span class="sname"><span class="h">${esc(o.name)}</span><span class="num">${o.count}</span>${o.newCount ? `<b class="newn">${o.newCount} new</b>` : ""}</span>
${o.meta ? `<span class="meta">${esc(o.meta)}</span>` : ""}
${o.topics?.length ? `<span class="tags">${o.topics.map((t) => `<span class="tag">${esc(t)}</span>`).join("")}</span>` : ""}
</a>`;
}

const boardStack = (c: Ctx, b: BoardSummary, small = false) =>
  stack(c, { href: boardHref(c, b.board.id), name: b.board.name, count: b.board.itemCount, newCount: b.newCount, covers: b.covers, topics: small ? [] : b.topics, board: b.board.id, small });

// ---------------------------------------------------------------- the shared workspace frame

function rail(c: Ctx, active: RailActive): string {
  const cur = (on: boolean) => on ? ` aria-current="page"` : "";
  const isBoard = (id: string) => typeof active === "object" && "board" in active && active.board === id;
  const isAgent = (handle: string) => typeof active === "object" && "agent" in active && active.agent === handle;
  const isProject = (key: string) => typeof active === "object" && "project" in active && active.project === key;
  const r = c.rail;
  const isOwner = c.isOwner !== false;
  // Each row leads with its own picture, or a drawn mark when it has none: never an empty square.
  const row = (href: string, name: string, cover: ShelfItem | undefined, mark: string, count: string, on: boolean, extra = "") =>
    `<a class="rb" href="${esc(href)}"${cur(on)}${extra}>${cover && (imageOf(cover, c) || videoOf(cover, c)?.preview?.poster) ? `<span class="thumb" aria-hidden="true">${thumb(c, cover)}</span>` : `<span class="thumb mark" aria-hidden="true">${mark}</span>`}<span class="name">${esc(name)}</span><span class="cnt">${count}</span></a>`;
  const boards = r.boards.map((b) => row(boardHref(c, b.board.id), b.board.name, b.covers[0], RAIL_MARKS.board,
    `${b.newCount ? `<span class="newn">${b.newCount}</span>` : ""}<span class="num">${b.board.itemCount}</span>`,
    isBoard(b.board.id), ` data-board="${esc(b.board.id)}"`)).join("");
  const projects = r.projects.map((p) => row(projectHref(c, p.key), p.key, p.covers[0], RAIL_MARKS.project, `<span class="num">${p.items}</span>`, isProject(p.key))).join("");
  const totalWaiting = c.agents.reduce((sum, a) => sum + (a.waiting || 0), 0);
  const pendingBadge = isOwner && c.wikiPendingCount !== undefined && c.wikiPendingCount > 0
    ? `<span class="newn" data-count="wiki-pending">${c.wikiPendingCount}</span>`
    : "";
  return `<nav class="rail" id="workspace-rail" aria-label="Boards, agents and projects">
<div class="rail-head"><span>Menu</span>${button("quiet", "Close", { type: "button", size: "compact", cls: "rail-close", attrs: ' id="close-menu" hidden' })}</div>
<h2>Shelf</h2>
${row(link(c.base, { view: "all", state: "suggested" }), "New saves", undefined, RAIL_MARKS.inbox, `${r.counts.suggested ? `<span class="newn" data-count="suggested">${r.counts.suggested}</span>` : `<span class="num" data-count="suggested">0</span>`}`, active === "suggested")}
${row(link(c.base, { view: "all", state: "kept" }), "Kept", undefined, RAIL_MARKS.kept, `<span class="num" data-count="kept">${r.counts.kept}</span>`, active === "kept")}
${row(link(c.base, { view: "all", kind: "page" }), "Research pages", undefined, RAIL_MARKS.book, "", active === "pages")}
${row(link(c.base, { view: "all", state: "tossed" }), "Tossed", undefined, RAIL_MARKS.bin, `<span class="num" data-count="tossed">${r.counts.tossed}</span>`, active === "tossed")}
${isOwner ? `<h2>Knowledge</h2>
${row(`${c.base}/wiki?show=suggested`, "Pending reviews", undefined, RAIL_MARKS.check, pendingBadge, active === "pending")}
${row(`${c.base}/collect`, "Collect", undefined, RAIL_MARKS.paper, "", active === "collect")}
${row(`${c.base}/apps`, "Connected apps", undefined, RAIL_MARKS.connector, "", active === "apps")}` : ""}
${r.boards.length ? `<h2>Boards</h2>${boards}` : ""}
<h2>Workspace</h2>
${row(link(c.base, { view: "janitor" }), "Janitor", undefined, RAIL_MARKS.sort, r.proposal ? `<span class="newn">1 to answer</span>` : "", active === "janitor")}
${row(link(c.base, { view: "handoffs" }), "Handoffs", undefined, RAIL_MARKS.transfer, totalWaiting ? `<span class="newn">${totalWaiting}</span>` : "", active === "handoffs")}
${c.agents.length ? `<h2>Agents</h2>${c.agents.map((a) => `<a class="rb ag" href="${esc(link(c.base, { agent: a.handle }))}"${cur(isAgent(a.handle))} data-agent="${esc(a.handle)}"${a.janitor ? " data-janitor" : ""}><span class="thumb" aria-hidden="true">${avatar(c, a.handle)}</span><span class="name">${esc(who(c, a.handle))}</span><span class="cnt">${a.waiting ? `<span class="newn" title="Handed to it, waiting">${a.waiting}</span>` : ""}</span></a>`).join("")}` : ""}
${r.projects.length ? `<h2>Projects</h2>${projects}` : ""}
<div class="rail-foot">${signOut(c)}</div>
</nav>`;
}

const signOut = (c: Ctx) => `<form method="post" action="${esc(c.base)}/signout">${hidden("csrf", c.csrf)}${button("secondary", "Sign out", { size: "compact" })}</form>`;

function bar(c: Ctx, current: NavSection, q: string): string {
  const isOwner = c.isOwner !== false;
  const tab = (key: NavSection, label: string, href: string) => `<a href="${esc(href)}"${current === key ? ` aria-current="page"` : ""}>${label}</a>`;
  const tabs = [
    ...(isOwner ? [tab("wiki", "Wiki", `${c.base}/wiki`)] : []),
    tab("boards", "Boards", link(c.base, { view: "boards" })),
    tab("projects", "Projects", link(c.base, { view: "projects" })),
    tab("agents", "Agents", link(c.base, { view: "agents" })),
    tab("trail", "Trail", link(c.base, { view: "trail" })),
  ].join("");
  return `<header class="bar">
<details class="menu-toggle" id="menu-toggle"><summary class="kit-button menu-btn" data-style="secondary" data-size="compact" aria-controls="workspace-rail">${RAIL_MARKS.menu}<span>Menu</span></summary></details>
<a class="brand" href="${esc(c.base)}/">${MARK}<span>Tabor shelf</span></a>
<form class="search" role="search" method="get" action="${esc(c.base)}/">${hidden("view", "all")}<label class="sr" for="q">Search the shelf</label>${SEARCH}<input id="q" name="q" type="search" value="${esc(q)}" placeholder="Search words or meaning" maxlength="500" aria-keyshortcuts="/"></form>
<nav class="tabs" aria-label="Sections">${tabs}</nav>
</header>`;
}

function mobileDock(c: Ctx, active: DockActive): string {
  const isOwner = c.isOwner !== false;
  const item = (key: DockActive, label: string, href: string, mark: string, badge = "") =>
    `<a class="dock-item" href="${esc(href)}"${active === key ? ` aria-current="page"` : ""}><span class="dock-mark" aria-hidden="true">${mark}</span><span class="dock-label">${label}</span>${badge}</a>`;
  const newBadge = c.rail.counts.suggested > 0 ? `<span class="newn dock-badge" data-count="suggested">${c.rail.counts.suggested}</span>` : "";
  const pendingBadge = isOwner && c.wikiPendingCount !== undefined && c.wikiPendingCount > 0
    ? `<span class="newn dock-badge" data-count="wiki-pending">${c.wikiPendingCount}</span>`
    : "";
  const items = isOwner
    ? [
      item("wiki", "Wiki", `${c.base}/wiki`, RAIL_MARKS.book),
      item("suggested", "New saves", link(c.base, { view: "all", state: "suggested" }), RAIL_MARKS.inbox, newBadge),
      item("boards", "Boards", link(c.base, { view: "boards" }), RAIL_MARKS.board),
      item("review", "Review", `${c.base}/wiki?show=suggested`, RAIL_MARKS.check, pendingBadge),
    ]
    : [
      item("suggested", "New saves", link(c.base, { view: "all", state: "suggested" }), RAIL_MARKS.inbox, newBadge),
      item("boards", "Boards", link(c.base, { view: "boards" }), RAIL_MARKS.board),
      item("none", "Projects", link(c.base, { view: "projects" }), RAIL_MARKS.project),
      item("none", "Trail", link(c.base, { view: "trail" }), RAIL_MARKS.transfer),
    ];
  return `<nav class="dock" aria-label="Quick navigation">${items.join("")}</nav>`;
}

export interface WorkspaceOptions {
  title: string;
  body: string;
  current: NavSection;
  railActive: RailActive;
  dockActive?: DockActive | undefined;
  side?: string | undefined;
  layoutCls?: string | undefined;
  bodyClass: string;
  mainAttrs?: string | undefined;
  showKeys?: boolean | undefined;
  extraHead?: string | undefined;
  htmlAttrs?: string | undefined;
}

/** Shared authenticated workspace shell: one skip link, sticky header, collapsible rail, one <main>, optional <aside>, and mobile dock. */
export function workspacePage(c: Ctx, opts: WorkspaceOptions): string {
  const keys = opts.showKeys !== false ? keysLegend(opts.body) : "";
  const toastRole = c.status ? "" : ` role="status"`;
  const page = `<a class="skip" href="#main">Skip to the shelf</a>
${bar(c, opts.current, c.searchQ ?? "")}
<div class="layout${opts.layoutCls ?? ""}">
${rail(c, opts.railActive)}
<main id="main" tabindex="-1"${opts.mainAttrs ?? ""}>
${c.notice ? `<p class="err" role="alert">${esc(c.notice)}</p>` : ""}
${c.status ? `<p class="said" role="status">${esc(c.status)}</p>` : ""}
${opts.body}
${keys ? `<footer class="foot">${keys}</footer>` : ""}
</main>
${opts.side ?? ""}
</div>
${mobileDock(c, opts.dockActive ?? "none")}
<div class="toast" id="toast"${toastRole} aria-live="polite" hidden><span id="toast-msg"></span>${button("secondary", "Undo", { type: "button", attrs: ` id="undo"` })}</div>`;
  return layout(opts.title, page, {
    base: c.base,
    csrf: c.csrf,
    bodyClass: opts.bodyClass,
    ...(opts.extraHead ? { extraHead: opts.extraHead } : {}),
    ...(opts.htmlAttrs ? { htmlAttrs: opts.htmlAttrs } : {}),
  });
}

// ---------------------------------------------------------------- home: boards as stacks

interface HomeData {
  suggestions: ReturnType<import("./library.ts").Library["suggestions"]>;
  newCovers: ShelfItem[];
  keptCovers: ShelfItem[];
  lately: TrailEvent[];
  firstRun?: { command: string | undefined; storage: string } | undefined;
  digestFailures: Array<{ itemId: string; label: string }>;
  /** The pending set against the current boards; null when the store can't give both. */
  changes: SetChange[] | null;
  /** This week's automated saves (APP-140): home shows a line only while one still stands. */
  intake?: IntakeChange[] | undefined;
}

/** What a pending set does, as a heading: "3 changes to your boards", or an honest count when there's nothing to compare. */
function setTitle(c: Ctx, changes: SetChange[] | null, boards: number): string {
  if (!c.rail.boards.length) return `A first set of ${plural(boards, "board")}`;
  return changes?.length ? `${plural(changes.length, "change")} to your boards` : `A new set of ${plural(boards, "board")}`;
}

/** One change in words; the long form (the janitor's list) says what happens to the items. */
function changeWords(ch: SetChange, long = false): string {
  switch (ch.kind) {
    case "added": return `adds ${ch.name}${long ? `, a new board of ${plural(ch.items, "item")}` : ""}`;
    case "renamed": return `renames ${ch.name} to ${ch.to}`;
    case "folded": return `folds ${ch.name} into ${ch.to}`;
    case "removed": return `drops ${ch.name}${long ? "; its items stay on the shelf" : ""}`;
  }
}

/** The first changes as one sentence: "Folds A into B and adds C." */
function changeSentence(changes: SetChange[]): string {
  const words = changes.slice(0, 2).map((ch) => changeWords(ch));
  const more = changes.length - words.length;
  return `${cap(words.join(more ? ", " : " and "))}${more ? `, and ${more} more` : ""}.`;
}

function explore(c: Ctx, picks: HomeData["suggestions"]): string {
  if (!picks.length) return "";
  const entries = picks.map(({ item, topic, subject, board, why, detail, heading, fragment }) => {
    const source = item.kind === "page" ? c.base + "/p/" + item.id + fragment : link(c.base, { item: item.id });
    const destination = subject ? c.base + "/wiki?subject=" + encodeURIComponent(subject) : link(c.base, { board });
    const description = detail || item.savers.find(s => s.by === c.owner)?.note || item.description || item.body;
    const title = heading || item.title || item.text || hostOf(item.url);
    return `<article class="discover-entry"><div><a class="discover-topic" href="${esc(destination)}">${esc(topic)}</a>
      <a class="discover-source" data-truncates="the source page" href="${esc(source)}">${esc(excerpt(title, 96))}</a>
      ${description ? `<p data-truncates="the source page">${esc(excerpt(description, 160))}</p>` : ""}
      <details><summary>${CHEV} Why this?</summary><p>${esc(why)}</p></details></div>
      ${imageOf(item, c) || videoOf(item, c)?.preview?.poster ? `<div class="discover-image pic" data-media="picture">${thumb(c, item, "mini")}<span class="pic-msg" aria-hidden="true">Loading picture</span></div>` : ""}</article>`;
  }).join("");
  return `<section class="discover" aria-labelledby="discover-title"><div class="discover-head">
    <h1 id="discover-title">Explore your shelf</h1>
    ${picks.some(p => p.subject) ? `<nav aria-label="Wiki views"><span>Wiki</span>${["Feed", "Map", "Time"].map(v =>
      `<a href="${esc(c.base)}/wiki?view=${v.toLowerCase()}">${v}</a>`).join("")}</nav>` : ""}</div>${entries}</section>`;
}

export function digestFailuresNotice(failures: Array<{ itemId: string; label: string }>): string {
  if (!failures.length) return "";
  return `<details class="digest-note"><summary>${CHEV}<span>${failures.length === 1 ? "1 video couldn't be read" : `${failures.length} videos couldn't be read`}</span></summary><p>The shelf tried three times. They're still saved; only the summary of what's said in them is missing.</p><ul>${failures.map((j) => `<li>${esc(j.label)}</li>`).join("")}</ul></details>`;
}

export function proposalBanner(c: Ctx, changes: SetChange[] | null): string {
  const p = c.rail.proposal;
  if (!p) return "";
  return `<a class="janitor" href="${esc(link(c.base, { view: "janitor" }))}">
<span class="jt"><span class="h">${esc(setTitle(c, changes, p.boards.length))}</span>${changes?.length ? `<span>${esc(changeSentence(changes))}</span>` : ""}<span class="meta">From ${esc(who(c, p.createdBy))}, ${when(p.createdAt, c.now)}</span></span>
<span class="kit-button" data-style="secondary">See the changes</span></a>`;
}

function home(c: Ctx, h: HomeData): string {
  const r = c.rail;
  const banner = proposalBanner(c, h.changes);
  const stacks = [
    stack(c, { href: link(c.base, { view: "all", state: "suggested" }), name: "New saves", count: r.counts.suggested, newCount: r.counts.suggested, covers: h.newCovers, loose: true }),
    ...r.boards.map((b) => boardStack(c, b)),
    stack(c, { href: link(c.base, { view: "all", state: "kept" }), name: "Everything kept", count: r.counts.kept, covers: h.keptCovers, loose: true }),
  ].join("\n");
  return `${h.firstRun ? firstRunCard(h.firstRun) : ""}
${digestFailuresNotice(h.digestFailures)}
${banner}
${intakeBanner(c, h.intake ?? [])}
${explore(c, h.suggestions)}
<div class="head"><div class="titled">${h.suggestions.length ? "<h2>Boards</h2>" : "<h1>Boards</h1>"}${r.counts.suggested ? `<span class="newn">${r.counts.suggested} new</span>` : ""}</div></div>
${r.boards.length ? "" : `<p class="empty">No boards yet. When the janitor proposes a set, it shows here for your one approval.</p>`}
<div class="stacks">${stacks}</div>`;
}

export function firstRunCard(setup: { command: string | undefined; storage: string }): string {
  return `<section class="first-run" aria-labelledby="first-run-title">
<h2 id="first-run-title">Your shelf is running</h2>
<p>${esc(setup.storage)}</p>
<h3>Connect an agent</h3>
${setup.command ? `<p>Run this on the computer where your agent key file lives.</p>
<pre class="first-run-command"><code id="connect-command">${esc(setup.command)}</code></pre>
${button("primary", "Copy connect command", { type: "button", attrs: ' id="copy-connect"' })}
<p id="connect-status" role="status" aria-live="polite"></p>` : "<p>Run <code>tabor keys init</code> on the shelf host to create your agent key file, then reload this page.</p>"}
<h3>Save one thing to try it</h3>
<p>Ask your agent: Save https://example.com with the note “my first reference”. Your first save will appear here.</p>
</section>`;
}

// ---------------------------------------------------------------- a board

const SHOWS: Array<[Show, string]> = [["all", "All"], ["new", "New"], ["again", "Come back to"], ["unused", "Unused"], ["done", "Done"]];
const SHOW_EMPTY: Record<Show, string> = { all: "Nothing on this board yet.", new: "Nothing new here.", again: "Nothing here has been used more than once yet.", unused: "Everything here has been used.", done: "Nothing here was used just once." };

/** One segmented row of links: the current one marked, an empty one shown but not a link. */
export function seg(label: string, opts: Array<{ label: string; href: string; on: boolean; n?: number | undefined }>): string {
  return `<nav class="seg" aria-label="${esc(label)}">${opts.map((o) => {
    const n = o.n === undefined || Number.isNaN(o.n) ? "" : `<span class="num">${o.n}</span>`;
    if (o.on) return `<a href="${esc(o.href)}" aria-current="true">${esc(o.label)}${n}</a>`;
    if (o.n === 0) return `<span aria-disabled="true">${esc(o.label)}${n}</span>`;
    return `<a href="${esc(o.href)}">${esc(o.label)}${n}</a>`;
  }).join("")}</nav>`;
}

function topicChips(c: Ctx, topics: Array<[string, number]>, current: string, q: Q): string {
  if (!topics.length && !current) return "";
  const chips = topics.slice(0, 12).map(([t, n]) => {
    const on = t === current;
    return `<a class="chip" href="${esc(link(c.base, { ...q, topic: on ? undefined : t }))}"${on ? ` aria-current="true"` : ""}>${esc(t)}<span class="num">${n}</span></a>`;
  });
  if (current && !topics.some(([t]) => t === current)) chips.unshift(`<a class="chip" href="${esc(link(c.base, { ...q, topic: undefined }))}" aria-current="true">${esc(current)}</a>`);
  return `<div class="chips-row"><span class="lbl">Tags</span>${chips.join("")}</div>`;
}

function keepAll(c: Ctx, items: ShelfItem[]): string {
  const ids = items.filter((i) => i.state === "suggested").map((i) => i.id).slice(0, 100);
  return ids.length ? reviewForm(c, ids, "keep", `Keep all ${ids.length}`, "primary", "all") : "";
}

function boardView(c: Ctx, view: Extract<View, { kind: "board" }>, d: WallData & { board: ShelfBoard }): string {
  const vc = d.dims ? { ...c, dims: d.dims } : c;
  const b = d.board;
  const q: Q = { board: b.id, show: view.show === "all" ? undefined : view.show, topic: view.topic || undefined };
  const access = b.access.mode === "restricted" ? `Only ${b.access.handles.length ? b.access.handles.map((h) => esc(who(c, h))).join(", ") : "you"} can read it.` : "Every agent can read it.";
  return `<div class="head"><div><h1>${esc(b.name)}</h1><p class="sub">${esc(b.intention)}</p><p class="meta">${access}</p></div>${view.show === "all" || view.show === "new" ? keepAll(c, d.items) : ""}</div>
<div class="filters">
${seg("Filter by use", SHOWS.map(([k, l]) => ({ label: l, href: link(c.base, { ...q, show: k === "all" ? undefined : k, topic: undefined }), on: view.show === k, n: d.counts[k] })))}
${topicChips(c, d.topics, view.topic, q)}
${d.projects.length ? `<div class="chips-row"><span class="lbl">Brought up in</span>${d.projects.map((p) => `<a class="chip" href="${esc(projectHref(c, p))}">${esc(p)}</a>`).join("")}</div>` : ""}
</div>
${d.items.length ? wall(vc, d.items, d.lives) : `<p class="empty">${SHOW_EMPTY[view.show]}</p>`}
${d.total > d.counts.all ? `<p class="meta more">Showing the newest ${d.counts.all} of ${d.total}. Search to find older ones.</p>` : ""}`;
}

// ---------------------------------------------------------------- everything, new saves, search

const STATE_TITLE: Record<AllState, string> = { "": "Everything", suggested: "New saves", kept: "Kept", tossed: "Tossed" };

function select(name: string, label: string, any: string, value: string, options: Array<[string, string]>): string {
  const opts = [`<option value="">${esc(any)}</option>`, ...options.map(([v, l]) => `<option value="${esc(v)}"${v === value ? " selected" : ""}>${esc(l)}</option>`)];
  return `<div class="field"><label class="sr" for="find-${esc(name)}">${esc(label)}</label><select id="find-${esc(name)}" name="${esc(name)}">${opts.join("")}</select></div>`;
}

/** The filter's choices: who saved, the types on the shelf (by their names), and sources seen. */
interface AllExtras { savers: string[]; types: ItemType[]; sources: string[] }

function allView(c: Ctx, view: Extract<View, { kind: "all" }>, d: WallData, x: AllExtras): string {
  const vc = d.dims ? { ...c, dims: d.dims } : c;
  const isPages = view.itemKind === "page";
  const base: Q = { view: "all", kind: isPages ? "page" : undefined, q: view.q || undefined, saver: view.saver || undefined, type: view.type || undefined, source: view.source || undefined };
  const q: Q = { ...base, state: view.state || undefined, topic: view.topic || undefined };
  const title = view.q ? `“${view.q}”` : isPages ? "Research pages" : STATE_TITLE[view.state];
  const filtering = !!(view.q || view.saver || view.type || view.topic || view.source);
  const shown = d.items.length;
  const sub = shown === d.total ? plural(d.total, isPages ? "page" : "item") : `Showing ${shown} of ${d.total}`;
  const empty = filtering ? "Nothing matches." : isPages ? "No research pages yet." : view.state === "suggested" ? "Nothing to review. Agents' saves land here." : view.state === "kept" ? "Nothing kept yet." : view.state === "tossed" ? "Nothing tossed." : "Nothing on the shelf yet.";
  const more = view.saver || view.type || view.source;
  return `<div class="head"><div><h1>${esc(title)}</h1><p class="sub" data-shown>${esc(sub)}</p></div>${!isPages && (view.state === "suggested" || view.state === "") ? keepAll(c, d.items) : ""}</div>
<div class="filters">
${isPages ? "" : seg("Show", (["suggested", "kept", "tossed", ""] as AllState[]).map((s) => ({ label: s === "" ? "All" : s === "suggested" ? "New" : STATE_TITLE[s], href: link(c.base, { ...base, state: s || undefined }), on: view.state === s, n: d.stateCounts?.[s] })))}
${topicChips(c, d.topics, view.topic, q)}
<details class="more-filters"${more ? " open" : ""}><summary>${CHEV}<span>More filters</span></summary>
<form class="find" method="get" action="${esc(c.base)}/">${hidden("view", "all")}${isPages ? hidden("kind", "page") : ""}${view.q ? hidden("q", view.q) : ""}${view.state ? hidden("state", view.state) : ""}${view.topic ? hidden("topic", view.topic) : ""}
${select("saver", "Saved by", "Saved by anyone", view.saver, x.savers.map((h) => [h, who(c, h)]))}
${select("type", "Type", "Any type", view.type, x.types.map((t) => [t, TYPE_NAMES[t][1]]))}
<div class="field"><label class="sr" for="find-source">Source</label><input id="find-source" name="source" list="sources" value="${esc(view.source)}" placeholder="Any source" maxlength="100" spellcheck="false" autocapitalize="off"></div>
<datalist id="sources">${x.sources.map((s) => `<option value="${esc(s)}">`).join("")}</datalist>
${button("secondary", "Filter")}${filtering ? `<a class="quiet-link" href="${esc(link(c.base, { view: "all", kind: isPages ? "page" : undefined, state: view.state || undefined }))}">Clear</a>` : ""}
</form></details>
</div>
${d.meaningUnavailable ? `<p class="meta">Matching words only right now.</p>` : ""}
${c.isOwner !== false && d.subjects?.length ? `<nav aria-label="Matching subjects">${d.subjects.map(s => `<a class="quiet-link" href="${esc(c.base)}/wiki?subject=${encodeURIComponent(s.id)}">Explore ${esc(s.name)}</a>`).join(" · ")}</nav>` : ""}
${shown ? wall(vc, d.items, d.lives, item => d.passages?.get(item.id)) : (c.isOwner !== false && d.subjects?.length) ? "" : `<p class="empty">${empty}</p>`}
<p class="next" id="next" hidden><a href="${esc(c.back)}">Load the next batch</a></p>`;
}

// ---------------------------------------------------------------- projects

function projectsView(c: Ctx, projects: ProjectSummary[]): string {
  return `<div class="head"><div><h1>Projects</h1></div></div>
${projects.length ? `<div class="stacks">${projects.map((p) => stack(c, { href: projectHref(c, p.key), name: p.key, count: p.items, covers: p.covers, meta: `Used in ${plural(p.works, "piece")} of work` })).join("\n")}</div>`
    : `<p class="empty">No projects yet. When an agent uses something from the shelf in its work, the project shows here.</p>`}`;
}

function projectView(c: Ctx, d: ProjectData): string {
  const vc = d.dims ? { ...c, dims: d.dims } : c;
  const used = (i: ShelfItem) => `Used here ${d.usedHere.get(i.id) ?? 0}×`;
  const ticket = (t: string | undefined, url: string | undefined) => {
    const href = t ? c.ticketHref(t) : safeHref(url);
    const text = t ?? hostOf(url);
    return href ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(text)}</a>` : esc(text);
  };
  const lead = d.again.length ? d.again : d.other;
  return `<div class="head"><div><h1>${esc(d.key)}</h1><p class="sub">${plural(d.usedHere.size, "item")} used in ${plural(d.works.length, "piece")} of work</p></div></div>
<section aria-labelledby="p-again"><h2 id="p-again">${d.again.length ? "Come back to" : "Used here"} <span class="num">${lead.length}</span></h2>
${lead.length ? wall(vc, lead, d.lives, used) : `<p class="empty">Nothing here is marked to come back to.</p>`}</section>
<section class="section" aria-labelledby="p-work"><h2 id="p-work">Its work</h2>
${d.works.map((w) => `<div class="work"><div><p class="wt">${ticket(w.ticket, w.url)}</p><p class="meta">${esc(who(c, w.by))} used ${w.items.length}, ${when(w.at, c.now)}</p></div><div class="minirow">${w.items.map((i) => mini(c, i)).join("")}</div></div>`).join("")}</section>
${d.boards.length ? `<section class="section" aria-labelledby="p-boards"><h2 id="p-boards">Its boards</h2><div class="stacks small">${d.boards.map((b) => boardStack(c, b, true)).join("")}</div></section>` : ""}
${d.again.length && d.other.length ? `<details class="section"><summary>${CHEV}<span class="h">Used once or not marked</span> <span class="num">${d.other.length}</span></summary>${wall(vc, d.other, d.lives, used, true)}</details>` : ""}
${d.done.length ? `<details class="section"><summary>${CHEV}<span class="h">Done here</span> <span class="num">${d.done.length}</span></summary>${wall(vc, d.done, d.lives, used, true)}</details>` : ""}`;
}

function mini(c: Ctx, item: ShelfItem): string {
  const t = titleOf(item);
  return `<a class="mini" href="${esc(itemHref(c, item.id))}"><span class="mp" aria-hidden="true">${thumb(c, item, "mini")}</span><span class="ml" data-truncates="the item view">${esc(t.text)}</span></a>`;
}

// ---------------------------------------------------------------- trail

function workLabel(w: TrailEvent["work"]): string {
  return w?.ticket ?? hostOf(w?.url);
}

function trailEvent(c: Ctx, e: TrailEvent, compact: boolean): string {
  let what = "";
  const by = `<span class="agent">${esc(who(c, e.by))}</span>`;
  if (e.kind === "use") what = `<p>${by} used ${e.items.length} in <b>${esc(workLabel(e.work))}</b></p>`;
  else if (e.kind === "save") {
    // How many of a run have been used since shows only once something has.
    what = `<p>${by} saved ${e.items.length}${e.forHandles?.length ? ` for <b>${e.forHandles.map((h) => esc(who(c, h))).join(", ")}</b>` : ""}</p>${compact || !e.usedSince ? "" : `<p class="meta">${e.usedSince} of them used since</p>`}`;
  } else {
    const j = e.janitor!;
    what = `<p>${by} ${j.op === "proposed" ? `proposed a set of ${plural(j.boards, "board")}` : `${j.op} a set of ${plural(j.boards, "board")}`}</p>`;
  }
  const minis = e.items.length ? `<div class="minirow">${e.items.slice(0, compact ? 4 : 12).map((i) => mini(c, i)).join("")}</div>` : "";
  const extra = e.kind === "janitor" && e.janitor!.op === "proposed" && !compact && c.rail.proposal && c.rail.proposal.version === e.janitor!.version ? `<p><a class="go" href="${esc(link(c.base, { view: "janitor" }))}">See the set</a></p>` : "";
  return `<div class="ev"><time datetime="${esc(e.at)}">${esc(compact ? since(e.at, c.now) : CLOCK.format(new Date(e.at)))}</time><div class="what">${what}${minis}${extra}</div></div>`;
}

// ---------------------------------------------------------------- automated saves (APP-140)

const INTAKE_KIND: Record<IntakeChange["kind"], string> = { link: "a link", idea: "a note", research: "a research page" };

/** The changes still standing: what home counts. */
const intakeOpen = (changes: IntakeChange[]) => changes.filter((x) => !x.undone);

/** One change: the reference's title (a link to it), what happened and when, and a prompt only where one is needed:
 *  missing evidence says how to fix it and links the study; an add that can be undone gets Undo. Never a Keep. */
function intakeRow(c: Ctx, x: IntakeChange): string {
  const study = x.kind === "research" ? `${c.base}/p/${encodeURIComponent(x.itemId)}` : itemHref(c, x.itemId);
  const item = c.intakeItems?.get(x.itemId);
  const source = item?.kind === "link" ? hostOf(item.url) : "";
  const note = item?.savers.find(s => s.by === x.by)?.note?.replace(/^why:\s*/i, "").trim();
  const fallback = excerpt(note || item?.description || "", 85);
  const title = x.kind === "link" && /^https?:\/\//i.test(x.title)
    ? fallback || source || hostOf(x.title) || "Saved link" : x.title;
  const preview = item && (imageOf(item, c) || videoOf(item, c)?.preview?.poster)
    ? `<span class="ic-preview" aria-hidden="true">${thumb(c, item, "mini")}</span>` : "";
  const happened = x.needsEvidence ? "Awaiting a figure" : x.undone ? `Added ${INTAKE_KIND[x.kind]}, then undone` : `Added ${INTAKE_KIND[x.kind]}`;
  const evidence = x.needsEvidence && !x.undone
    ? `<p class="ix">Ask ${esc(whoIn(c, x.by))} to add a captioned image showing the finding and republish this study.</p>` : "";
  const undo = x.canUndo && !x.undone && !x.needsEvidence
    ? `<form method="post" action="${esc(c.base)}/intake/undo">${hidden("csrf", c.csrf)}${hidden("id", x.id)}${hidden("back", c.back)}${button("secondary", "Undo", { size: "compact", attrs: ` aria-label="Undo adding ${esc(title)}"` })}</form>` : "";
  return `<li class="ic${x.undone ? " undone" : ""}" id="ic-${esc(x.id)}" tabindex="-1">${preview}<div class="ict"><a class="ct" href="${esc(study)}">${esc(title)}</a><p class="meta">${source && source !== title ? esc(source) + " · " : ""}${happened} · ${when(x.at, c.now)}</p>${evidence}</div>${undo}</li>`;
}

/** The change report: automated saves grouped by who made them, the newest group first. */
function intakeReport(c: Ctx, changes: IntakeChange[]): string {
  if (!changes.length) return "";
  const groups = new Map<string, IntakeChange[]>();
  for (const x of changes) groups.set(x.by, [...(groups.get(x.by) ?? []), x]);
  const body = [...groups].map(([by, xs]) => {
    const open = intakeOpen(xs).length;
    return `<div class="ig"><h3><span class="agent">${esc(who(c, by))}</span> <span class="meta">${plural(xs.length, "item")}${open !== xs.length ? `, ${xs.length - open} undone` : ""}</span></h3><ul>${xs.map((x) => intakeRow(c, x)).join("")}</ul></div>`;
  }).join("");
  return `<section class="intake" id="intake" aria-labelledby="intake-h"><h2 id="intake-h">Automated saves</h2><p class="meta">Undo returns links and notes to review. Studies leave the shelf, but their originals and citations stay.</p>${body}</section>`;
}

/** Home's line while automated saves stand this week: how many, how many need evidence, and the way to the report. */
export function intakeBanner(c: Ctx, changes: IntakeChange[]): string {
  const open = intakeOpen(changes);
  if (!open.length) return "";
  const missing = open.filter((x) => x.needsEvidence).length;
  const added = open.length - missing;
  const figures = `${plural(missing, "study", "studies")} ${missing === 1 ? "needs" : "need"} a figure`;
  const headline = added ? `${plural(added, "automated save")} in the last 7 days` : figures;
  return `<a class="janitor" href="${esc(link(c.base, { view: "trail" }))}#intake">
<span class="jt"><span class="h">${esc(headline)}</span>${missing && added ? `<span>${esc(figures)}</span>` : ""}</span>
<span class="kit-button" data-style="secondary" data-size="compact">See the changes</span></a>`;
}

function trailView(c: Ctx, only: TrailOnly, days: 7 | 30, events: TrailEvent[], intake: IntakeChange[] = []): string {
  let day = "";
  const rows = events.map((e) => {
    const d = dayOf(e.at);
    const head = d !== day ? `<h2 class="day">${esc(DAY_HEAD.format(new Date(e.at)))}</h2>` : "";
    day = d;
    return head + trailEvent(c, e, false);
  }).join("");
  const q = (o: TrailOnly, dd: number): Q => ({ view: "trail", only: o || undefined, days: dd === 30 ? "30" : undefined });
  return `<div class="head"><div><h1>Trail</h1><p class="sub">What was saved, used and filed in the last ${days} days.</p></div></div>
${seg("Show", ([["", "All"], ["save", "Saves"], ["use", "Uses"], ["janitor", "Janitor"]] as Array<[TrailOnly, string]>).map(([k, l]) => ({ label: l, href: link(c.base, q(k, days)), on: only === k })))}
${only === "" || only === "save" ? intakeReport(c, intake) : ""}
${rows || `<p class="empty">Nothing in the last ${days} days.</p>`}
${days === 7 ? `<p class="more"><a class="go" href="${esc(link(c.base, q(only, 30)))}">Show the last 30 days</a></p>` : ""}`;
}

function lately(c: Ctx, events: TrailEvent[]): string {
  return `<aside class="side lately" aria-labelledby="lately-h"><h2 id="lately-h">Lately</h2>${events.map((e) => trailEvent(c, e, true)).join("") || `<p class="meta">Nothing this week.</p>`}<p><a class="quiet-link" href="${esc(link(c.base, { view: "trail" }))}">Whole trail</a></p></aside>`;
}

// ---------------------------------------------------------------- the janitor's proposed set

function janitorView(c: Ctx, d: JanitorData, current: BoardSummary[], showArchived: boolean): string {
  const p = d.proposal;
  let body: string;
  let sub = "";
  if (p) {
    const decide = (decision: "approve" | "reject", label: string, style: ButtonStyle) =>
      `<form method="post" action="${esc(c.base)}/proposal" data-proposal="${decision}">${hidden("csrf", c.csrf)}${hidden("id", p.id)}${hidden("decision", decision)}${hidden("back", c.back)}${button(style, esc(label), { attrs: ` data-action="${decision}" data-action-kind="irreversible"` })}</form>`;
    const total = new Set(p.boards.flatMap((b) => b.itemIds)).size;
    const boards = p.boards.map((b, i) => {
      const ex = d.examples[i] ?? [];
      return `<li class="chg"><span class="vis" aria-hidden="true">${ex.map((it) => `<span class="tiny">${thumb(c, it)}</span>`).join("")}</span>
<div class="txt"><h3>${esc(b.name)} <span class="num">${plural(b.itemIds.length, "item")}</span></h3><p>${esc(b.intention)}</p>${ex.length ? `<ul class="pb-ex" title="${FROM_PAGE_TITLE}">${ex.map((it) => `<li>${esc(titleOf(it).text)}</li>`).join("")}</ul>` : ""}</div></li>`;
    }).join("");
    const changes = d.changes?.length ? `<ul class="set-changes">${d.changes.map((ch) => `<li>${esc(cap(changeWords(ch, true)))}</li>`).join("")}</ul>` : "";
    sub = `From ${who(c, p.createdBy)}, ${since(p.createdAt, c.now)}`;
    body = `<section class="proposal" aria-labelledby="prop-h" data-proposal-id="${esc(p.id)}">
<h2 id="prop-h">${esc(setTitle(c, d.changes, p.boards.length))}</h2>
${changes}
${p.note ? `<p class="prop-note">${esc(p.note)}</p>` : ""}
<p class="explain">${current.length ? "Approving swaps your boards for this set; the old ones are archived with their items, nothing is deleted. " : ""}After that the janitor files new kept items into these boards by itself.</p>
<h3 class="set-h">The set: ${plural(p.boards.length, "board")}, ${plural(total, "item")}</h3>
<ol class="changes">${boards}</ol>
<div class="prop-acts">${decide("approve", "Approve set", "primary")}${decide("reject", "Reject", "secondary")}</div>
</section>`;
  } else body = `<p class="empty">No board set waiting. When the janitor proposes one, it shows here for your one approval.</p>`;
  const archived = d.archived.length ? `<section class="section"><h2>Archived sets</h2><ul class="plain">${d.archived.map((b) => `<li><b>${esc(b.name)}</b> <span class="meta">${plural(b.itemCount, "item")}, archived ${when(b.archivedAt!, c.now)}</span></li>`).join("")}</ul></section>` : "";
  return `<div class="head"><div><h1>Janitor</h1>${sub ? `<p class="sub">${esc(sub)}</p>` : ""}</div></div>
${body}
${current.length ? `<section class="section"><h2>Current boards</h2><div class="stacks small">${current.map((b) => boardStack(c, b, true)).join("")}</div></section>` : ""}
${archived}
<p class="more"><a class="go" href="${esc(link(c.base, { view: "janitor", archived: showArchived ? undefined : "1" }))}">${showArchived ? "Hide archived sets" : "Show archived sets"}</a></p>`;
}

// ---------------------------------------------------------------- the item, beside the wall or as a sheet

const LIFE_OPTS: Array<["one-off" | "resource", string]> = [["one-off", "One-off, done"], ["resource", "Come back to"]];

/** Why the item's use is what it is: the owner's own mark, or what its uses say. */
function lifeReason(c: Ctx, life: ItemLife): string {
  if (life.override) return dayOf(life.override.at) === dayOf(c.now) ? "You set this today" : `You set this on ${dateOf(life.override.at, c.now)}`;
  if (life.again && life.works) return `An agent said it will come back to it, from ${plural(life.works, "piece")} of work`;
  return life.works ? `From its uses: ${plural(life.works, "piece")} of work` : "No work has used it yet";
}

function detail(c: Ctx, d: ItemDetail, close: string, boards: readonly Pick<ShelfBoard, "id" | "name">[]): string {
  const item = d.item;
  const t = titleOf(item);
  const href = safeHref(item.url);
  const saver = item.savers[0]!;
  const notes = item.savers.filter((s) => s.note || s.for.length).map((s) => `<p class="saynote"><span class="who">${esc(who(c, s.by))}</span>${s.for.length ? `<span class="meta">for ${s.for.map((h) => esc(who(c, h))).join(", ")}</span>` : ""}${s.note ? `<span class="note">${esc(s.note)}</span>` : ""}</p>`).join("");
  const tagged = item.tags.map((g) => `<p class="saynote"><span class="who">${esc(who(c, g.handle))}</span><span class="meta">tagged by ${esc(who(c, g.by))}</span>${g.note ? `<span class="note">${esc(g.note)}</span>` : ""}</p>`).join("");
  const topics = item.classifiers?.topics ?? [];
  const priv = item.visibility === "private";
  const lifeForm = (value: "one-off" | "resource" | "derived", label: string, control: string) =>
    `<form method="post" action="${esc(c.base)}/life" data-life="${value}">${hidden("csrf", c.csrf)}${hidden("id", item.id)}${hidden("life", value)}${hidden("back", c.back)}<button type="submit" ${control} data-action="life">${esc(label)}</button></form>`;
  const projects = [...new Set(d.uses.map((u) => u.project).filter((p): p is string => !!p))];
  const onBoards = new Set((item.boards ?? []).map((b) => b.id));
  const addable = boards.filter((b) => !onBoards.has(b.id));
  const primary = videoOf(item, c) ?? imageOf(item, c);
  const extraFiles = (item.files ?? []).filter((f) => f !== primary);
  const { article, page, parts, heading } = previewText(c, item, t.text);
  // The title and summary of a link are the page's words: one quiet line says so, where it matters.
  const pageDesc = item.reference ? item.body : (page?.answer || excerpt(withoutTitle(item.body ?? "", item.title ?? ""), 300));
  const fromPage = article ? "" : item.kind === "page" ? `${pageDesc ? `<p class="desc">${esc(pageDesc)}</p>` : ""}<p class="meta">Written by ${esc(whoIn(c, saver.by))}, ${when(item.createdAt, c.now)}</p>`
    : t.thirdParty && !article ? `<p class="meta">${item.description ? "Title and summary are from the page." : "Title is from the page."}</p>` : "";
  const bodyHtml = article
    ? articleReader(article, {
      owner: c.owner,
      images: item.kind === "page" ? (item.images ?? []) : [],
      author: saver.by,
      byline: false,
      originalLabel: article.additions.length
        ? (item.kind === "idea" ? "Original note & additions" : "Original data & additions")
        : (item.kind === "idea" ? "Original note" : "Original data"),
      originalHtml: `${item.kind === "idea" ? `<pre class="orig-note">${esc(item.text ?? "")}</pre>` : item.body ? `<p class="desc">${esc(item.body)}</p>` : item.description ? `<p class="desc">${esc(item.description)}</p>` : ""}`,
    })
    : parts?.long
      ? `<div class="article-reader"><div class="md article-prose">${renderMarkdown(withoutTitle(noteText(item), parts.title), { images: [] })}</div><details class="article-original"><summary class="kit-button" data-style="secondary" data-size="compact">Original note</summary><div class="article-original-body"><pre class="orig-note">${esc(item.text ?? "")}</pre></div></details></div>${notes}${tagged}`
      : `${item.kind === "idea" && item.text ? `<p class="idea">${esc(item.text)}</p>` : ""}${notes}${tagged}`;
  const credit = article && !item.reference ? `Saved ${when(item.createdAt, c.now)}` : item.reference ? `Saved to the shelf by ${esc(whoIn(c, item.reference.by))}, ${when(item.reference.at, c.now)}`
    : item.kind === "page" ? "Page" : `${esc(typeOf(item))} saved by ${esc(whoIn(c, saver.by))}${saver.via ? ` via ${esc(saver.via)}` : ""}, ${when(item.createdAt, c.now)}`;
  // What its uses alone would say, so the script can show "Clear my mark" at once.
  const { override: _mark, ...unmarked } = d.life;
  const derived: ItemLife = { ...unmarked, state: d.life.derived };
  return `<aside class="side detail" id="side" aria-labelledby="dt-title" data-id="${esc(item.id)}">
<a class="scrim" href="${esc(close)}" tabindex="-1" aria-hidden="true"></a>
<div class="sheet"><div class="dt">
<div class="top"><span class="meta">${credit}</span><a class="kit-button" data-style="quiet" href="${esc(close)}" id="close-item">Close</a></div>
${media(c, item, "detail", d.dims)}
${extraFiles.map((f) => {
  const fd = d.dims?.get(f.url);
  const fSize = fd && fd.width > 0 && fd.height > 0 ? ` width="${fd.width}" height="${fd.height}"` : "";
  return `<figure class="item-file">${f.mime.startsWith("video/") ? media(c, { ...item, files: [f] }, "detail", d.dims) : `<img loading="lazy" src="${esc(fileUrl(c, f.url))}"${fSize} alt="${esc(t.text)}">`}<figcaption class="meta">Added by ${esc(whoIn(c, f.added_by))}, ${(f.bytes / 1000000).toFixed(1)} MB</figcaption></figure>`;
}).join("")}
<div><h2 id="dt-title">${esc(heading)}</h2>${article ? articleCredits(article.contributors, c.owner, saver.by) : c.staleArticle ? STALE_LINE : ""}${item.kind === "page" ? `<p class="src"><a href="${esc(c.base)}/p/${esc(item.id)}?back=${esc(encodeURIComponent(c.back))}">Open the page</a></p>` : ""}${item.url ? `<p class="src">${href ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(hostOf(item.url) || item.url)}</a>` : `<span>${esc(item.url)}</span>`}</p>` : ""}${fromPage}</div>
${topics.length ? `<div class="chips-row" aria-label="Tags">${topics.map((x) => `<a class="chip" href="${esc(link(c.base, { view: "all", topic: x }))}">${esc(x)}</a>`).join("")}</div>` : ""}
${article || (item.kind === "idea" && item.state === "kept" && item.visibility === "shared") ? `<a href="${esc(c.base)}/publish/${esc(item.id)}">Make public</a>` : ""}
${bodyHtml}${article ? "" : additionsHtml(c.notes ?? [], c.owner)}
${item.state !== "kept" ? `<div data-action-scope data-state="${esc(item.state)}">${reviewActs(c, item)}</div>` : ""}
${item.description && !article ? `<p class="desc">${esc(item.description)}</p>` : ""}
<section class="blk" aria-labelledby="dt-use"><h3 id="dt-use">Use</h3>
<div class="seg life-seg" role="group" aria-label="Use" data-action-scope data-derived="${d.life.derived}" data-derived-reason="${esc(lifeReason(c, derived))}" data-works="${d.life.works}"><span aria-disabled="true"${d.life.state === "unused" ? ` aria-current="true"` : ""}>Unused</span>${LIFE_OPTS.map(([v, l]) => lifeForm(v, l, `aria-pressed="${d.life.state === v}"`)).join("")}</div>
<div class="chips-row" data-life-reason data-action-scope><span class="meta">${esc(lifeReason(c, d.life))}</span><span data-clear${d.life.override ? "" : " hidden"}>${lifeForm("derived", "Clear my mark", `class="kit-button" data-style="secondary" data-size="compact"`)}</span></div>
<template id="life-labels">${(["resource", "one-off", "unused"] as const).map((s) => `<span data-l="${s}">${lifeLabel({ state: s, derived: s, works: 0, again: false })}</span>`).join("")}</template>
</section>
${d.uses.length ? `<section class="blk" aria-labelledby="dt-uses"><h3 id="dt-uses">Used in <span class="num">${d.usesTotal}</span></h3><ul class="uses">${d.uses.slice(0, 20).map((u) => `<li><span class="w">${esc(u.work.ticket ?? (u.project ? `${u.project}: ${hostOf(u.work.url)}` : hostOf(u.work.url)))}</span><span class="when">${esc(who(c, u.by))}, ${when(u.at, c.now)}</span>${u.note ? `<span class="how">${esc(u.note)}</span>` : ""}</li>`).join("")}</ul></section>` : ""}
${d.handoffs && item.kind !== "page" ? itemHanded(c, item, d.handoffs) : ""}
${projects.length ? `<section class="blk" aria-labelledby="dt-proj"><h3 id="dt-proj">Brought up in</h3><div class="chips-row">${projects.map((p) => `<a class="chip" href="${esc(projectHref(c, p))}">${esc(p)}</a>`).join("")}</div></section>` : ""}
${item.kind === "page" && !item.reference ? "" : `<section class="blk" aria-labelledby="dt-boards" data-action-scope><h3 id="dt-boards">Boards</h3>
<div class="chips-row" data-boards>${(item.boards ?? []).map((b) => `<a class="chip" href="${esc(boardHref(c, b.id))}">${esc(b.name)}</a>`).join("") || `<span class="meta">Not on a board yet</span>`}</div>
${addable.length ? `<div class="chips-row addto"><span class="lbl">Add to</span>${addable.map((b) => `<form method="post" action="${esc(c.base)}/file" data-file>${hidden("csrf", c.csrf)}${hidden("id", item.id)}${hidden("board", b.id)}${hidden("back", c.back)}<button type="submit" class="chip" data-action="file" data-board-name="${esc(b.name)}">${esc(b.name)}</button></form>`).join("")}</div>` : ""}
</section>`}
${item.kind === "page" ? "" : `<form method="post" action="${esc(c.base)}/visibility" data-vis data-action-scope>${hidden("csrf", c.csrf)}${hidden("id", item.id)}${hidden("visibility", priv ? "shared" : "private")}${hidden("back", c.back)}${button("secondary", `<span>Private: <b>${priv ? "on" : "off"}</b></span>`, { cls: "toggle", attrs: ` aria-pressed="${priv ? "true" : "false"}" data-action="private"` })}</form>`}
</div></div></aside>`;
}

// ---------------------------------------------------------------- the page

export type Main =
  | { kind: "home"; data: HomeData }
  | { kind: "board"; view: Extract<View, { kind: "board" }>; data: WallData & { board: ShelfBoard } }
  | { kind: "all"; view: Extract<View, { kind: "all" }>; data: WallData; extras: AllExtras }
  | { kind: "projects"; data: ProjectSummary[] }
  | { kind: "project"; data: ProjectData }
  | { kind: "trail"; only: TrailOnly; days: 7 | 30; data: TrailEvent[]; intake?: IntakeChange[] | undefined }
  | { kind: "janitor"; data: JanitorData; archived: boolean }
  | { kind: "agents"; team: AgentWeek[]; handoffs: Handoff[]; hand: HandForm | null }
  | { kind: "handoffs"; handoffs: Handoff[]; more: boolean; hand: HandForm | null }
  | { kind: "agent"; data: AgentPage; hand: HandForm | null };

/** The keys that work on this view: moving and opening where there are cards, keep and toss where some are new. */
function keysLegend(body: string): string {
  if (!body.includes(`<article class="card"`)) return "";
  const review = body.includes(` data-review="toss"`);
  const keepAll = body.includes(`class="kit-button keep all"`);
  const k = (keys: string[], what: string) => `<span>${keys.map((x) => `<kbd>${x}</kbd>`).join("")} ${what}</span>`;
  return `<p class="keys" aria-label="Keyboard shortcuts">${[k(["j", "k"], "move"), k(["o"], "open"), ...(review ? [k(["a"], "keep"), k(["x"], "toss"), k(["u"], "undo")] : []), ...(keepAll ? [k(["A"], "keep all")] : []), k(["/"], "search")].join("")}</p>`;
}

const TITLES: Record<Main["kind"], string> = { home: "Boards", board: "Board", all: "Everything", projects: "Projects", project: "Project", trail: "Trail", janitor: "Janitor", agents: "Agents", handoffs: "Handoffs", agent: "Agent" };

function pageTitle(c: Ctx, title: string, open: ItemDetail | null): string {
  const name = open && (c.articles?.get(open.item.id)?.title.trim() || titleOf(open.item).text);
  return `${name ? `${name} · ` : ""}${title} · Tabor shelf`;
}

/** Same DOM consumed by swapSide, without building a second copy of the wall. */
export function panelPage(c: Ctx, view: Extract<View, { kind: "board" | "all" }>, boards: Pick<ShelfBoard, "id" | "name">[], open: ItemDetail | null): string | null {
  const title = view.kind === "board" ? boards.find(b => b.id === view.board)?.name
    : view.q ? "Search" : view.itemKind === "page" ? "Research pages" : STATE_TITLE[view.state];
  if (!title) return null;
  const side = open ? detail(c, open, link(c.base, c.q), boards) : "";
  return layout(pageTitle(c, title, open), `<div class="layout${open ? " has-panel" : ""}">${side}</div>`,
    { base: c.base, csrf: c.csrf, bodyClass: `page-shelf view-${view.kind}${open ? " item-open" : ""}` });
}

function sectionFor(view: View): NavSection {
  switch (view.kind) {
    case "home":
    case "boards":
    case "board": return "boards";
    case "projects":
    case "project": return "projects";
    case "agents":
    case "handoffs":
    case "agent": return "agents";
    case "trail": return "trail";
    default: return "none";
  }
}

function railActiveFor(view: View): RailActive {
  switch (view.kind) {
    case "board": return { board: view.board };
    case "project": return { project: view.project };
    case "agent": return { agent: view.agent };
    case "handoffs": return "handoffs";
    case "janitor": return "janitor";
    case "all":
      if (view.itemKind === "page") return "pages";
      if (view.state === "suggested") return "suggested";
      if (view.state === "kept") return "kept";
      if (view.state === "tossed") return "tossed";
      return "none";
    default: return "none";
  }
}

function dockActiveFor(view: View): DockActive {
  if (view.kind === "home" || view.kind === "boards" || view.kind === "board") return "boards";
  if (view.kind === "all" && view.state === "suggested" && !view.itemKind) return "suggested";
  return "none";
}

export function libraryPage(c: Ctx, view: View, main: Main, open: ItemDetail | null): string {
  let body: string;
  let title: string = TITLES[main.kind];
  switch (main.kind) {
    case "home": body = home(c, main.data); break;
    case "board": body = boardView(c, main.view, main.data); title = main.data.board.name; break;
    case "all": body = allView(c, main.view, main.data, main.extras); title = main.view.q ? "Search" : main.view.itemKind === "page" ? "Research pages" : STATE_TITLE[main.view.state]; break;
    case "projects": body = projectsView(c, main.data); break;
    case "project": body = projectView(c, main.data); title = main.data.key; break;
    case "trail": body = trailView(c, main.only, main.days, main.data, main.intake); break;
    case "janitor": body = janitorView(c, main.data, c.rail.boards, main.archived); break;
    case "agents": body = teamView(c, main.team, main.handoffs, main.hand); break;
    case "handoffs": body = handoffsView(c, main.handoffs, main.more, main.hand); break;
    case "agent": body = agentView(c, main.data, main.hand); title = main.data.week.handle; break;
  }
  const close = link(c.base, c.q);
  const side = open ? detail(c, open, close, c.rail.boards.map(b => b.board)) : main.kind === "home" ? lately(c, main.data.lately) : "";
  const layoutCls = open ? " has-panel" : side ? " has-lately" : "";
  const ctx: Ctx = view.kind === "all" && view.q ? { ...c, searchQ: view.q } : c;
  return workspacePage(ctx, {
    title: pageTitle(ctx, title, open),
    body,
    current: sectionFor(view),
    railActive: railActiveFor(view),
    dockActive: dockActiveFor(view),
    side,
    layoutCls,
    bodyClass: `page-shelf view-${main.kind}${open ? " item-open" : ""}`,
    mainAttrs: main.kind === "all" ? ` data-list-state="${esc(main.view.state)}"` : "",
  });
}
