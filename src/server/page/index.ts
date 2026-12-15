import { wikiChart } from "./wiki-chart.ts";
import { matchesSubject, readOwnerWiki, readOwnerWikiSummary, reviewWikiSuggestion, type WikiShow } from "../wiki.ts";
import { articleViews, staleArticles, workNotes, type ArticleView } from "../articles.ts";
// His shelf page (spec part 7, APP-23): server-rendered HTML behind his owner key, mounted in createApp.
//   GET  /                    the shelf: tabs To review (suggested), Shelf (kept), Tossed; search; filters
//   GET  /signin, POST /signin  one password field; only an owner key signs in; sets the session cookie
//   POST /signout             ends the session and clears the cookie
//   POST /review              {ids (1 to 100), action: keep | toss}: waits UNDO_MS, then the store's review
//   POST /review/undo         {token}: cancels a review still waiting
//   POST /visibility          {id, visibility}: the store's setVisibility
//   POST /proposal            {id, decision: approve | reject}: the store's approveProposal or rejectProposal (part 10)
//   POST /hand, /hand/back    {ids (1 to 20), handle, note?}: hand items to an agent (a tag from him), or take his back
//   POST /pickup, /pickup/undo  {id} / {id, at}: "I've read it" for a handoff to him, and its undo (part 17)
//   GET  /p/:id               a page (APP-72): an agent's report, its Markdown rendered through an allow-list
//                             (markdown.ts); signed out, sign-in comes first and then comes back here
//   POST /p/:id/reference     {action: save | remove}: a research page on or off his shelf (APP-121, setPageReference)
//   POST /intake/undo         {id}: takes back one automated save on the Trail's change report (APP-140, undoIntake)
//   GET  /assets/shelf.css, /assets/shelf.js, and the kit's stylesheets (kit-css.ts): tokens.css, kit-mode.css,
//        kit-sdk.css, kit-button.css, kit-field.css
// Every path above sits under the base path (TABOR_BASE_PATH, e.g. /shelf; "" for the root): the page's links, forms,
// redirects, assets, the script's fetches and the session cookie's Path all carry it. With a base path, the bare base
// (/shelf) redirects to the page (/shelf/).
// Every POST needs a same-origin Origin header and the session's CSRF token (form field `csrf` or header
// `x-csrf-token`); sign-in uses a pre-session token instead. The page reads and writes only through the store's own
// calls with the actor his key made, so it can't show or do what the store wouldn't. JSON in (with a JSON answer), or a
// plain form (with a 303 back), so the page works without its script.
import { readFileSync } from "node:fs";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { bearerToken } from "../auth.ts";
import type { ItemType, ShelfItem, Topic } from "../../generated/types.ts";
import { ShelfError, type Actor, type Filters, type Shelf } from "../../store/index.ts";
import { callerOf, RateLimit } from "../rate.ts";
import { PendingReviews, UNDO_MS } from "./pending.ts";
import { KIT_CSS } from "./kit-css.ts";
import { esc, safeHref } from "./html.ts";
import { typedPageContent, frameDocument, FRAME_CSP, pagePreviews } from "./typed.ts";
import { button, hidden, reportContent, reportPage, signinPage } from "./render.ts";
import { Library, type AllState, type Show, type TrailOnly, type View } from "./library.ts";
import { digestFailuresNotice, firstRunCard, intakeBanner, libraryPage, link, panelPage, proposalBanner, titleOf, TYPE_NAMES, workspacePage, type Ctx, type IntakeChange, type Main, type Q, type WorkspaceOptions } from "./views.ts";
import { AgentsReader } from "./agents.ts";
import type { MentionQueue } from "../../tools/index.ts";
import { itemUses, migrateCitations, setItemLife } from "../citations.ts";
import { Sharing } from "./sharing.ts";
import { newToken, sameToken, Sessions, SESSION_MS, type Session } from "./sessions.ts";

export const COOKIE = "tabor_session";
const PRE_COOKIE = "tabor_pre";
export const REVIEW_MAX = 100;
/** Sign-in tries a minute, for the whole server: one owner, so a guesser is slowed for everyone. */
const SIGNIN_PER_MINUTE = 10;
const WRITES_PER_MINUTE = 300;
const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const HANDLE = /^[a-z][a-z0-9-]{1,31}$/;
/** A hand or a take back carries at most this many items: the hand form shows twelve. */
const HAND_MAX = 20;
const PLATFORMS = ["x.com", "youtube.com", "github.com", "instagram.com", "threads.com", "tiktok.com", "shelf"];

import { existsSync } from "node:fs";
import { connectLine, home } from "../../setup/config.ts";
import { join } from "node:path";

interface PageDeps {
  shareUrl?: string | undefined;
  address?: string | undefined;
  setup?: { agentKeyFile: string; storage: string; publicUrl?: string | undefined } | undefined;
  fileOrigin?: string | undefined;
  shelf: Shelf;
  now?: (() => number) | undefined;
  log?: ((line: Record<string, unknown>) => void) | undefined;
  /** How long a keep or toss waits for undo. Default 5 s. */
  undoMs?: number | undefined;
  /** false in tests: pending reviews commit only on a page load, sign-out or flush. */
  timers?: boolean | undefined;
  /** The path every route, link and cookie sits under ("/shelf"), or "" for the root. Checked by checkBasePath. */
  basePath?: string | undefined;
  /** A ticket's Hive page with {key} for the key (TABOR_TICKET_URL): a page links its ticket there; unset, it's text. */
  ticketUrl?: string | undefined;
  /** The mention queue (spec part 5): a handoff from the page tells the agent once its undo window has passed. */
  mentions?: MentionQueue | undefined;
}

const DAY_MS = 86_400_000;

const SHOWS: readonly Show[] = ["all", "new", "again", "unused", "done"];
const ONLY: readonly TrailOnly[] = ["", "save", "use", "janitor"];
const PROJECT = /^[A-Z][A-Z0-9]{0,15}$/;

/** The page's place from its query: the view, and its own query (without the open item) for links back to it. The old
 *  tabs still land: ?tab=review is the new saves, shelf is what's kept, tossed is tossed, boards is home. */
export function parseView(q: Record<string, string>): { view: View; viewQ: Q } {
  const text = (v: string | undefined, max: number) => (v ?? "").trim().slice(0, max);
  const board = text(q.board, 26);
  const tabState: Record<string, AllState> = { review: "suggested", shelf: "kept", tossed: "tossed" };
  if (ULID.test(board)) {
    const show = SHOWS.includes(q.show as Show) ? q.show as Show : "all";
    const topic = text(q.topic, 32);
    return { view: { kind: "board", board, show, topic }, viewQ: { board, show: show === "all" ? undefined : show, topic: topic || undefined } };
  }
  // A search, a filter or an old tab link opens the everything view.
  if (q.view === "all" || q.q || q.saver || q.type || q.source || q.state || q.kind === "page" || (q.tab && q.tab in tabState)) {
    const state: AllState = q.state === "suggested" || q.state === "kept" || q.state === "tossed" ? q.state : q.state === undefined && q.tab ? tabState[q.tab] ?? "" : "";
    const itemKind = q.kind === "page" ? "page" as const : undefined;
    const v = { kind: "all" as const, state, q: text(q.q, 500), topic: text(q.topic, 32), saver: text(q.saver, 32), type: text(q.type, 32), source: text(q.source, 100), ...(itemKind ? { itemKind } : {}) };
    return { view: v, viewQ: { view: "all", kind: itemKind, state: state || undefined, q: v.q || undefined, topic: v.topic || undefined, saver: v.saver || undefined, type: v.type || undefined, source: v.source || undefined } };
  }
  const project = text(q.project, 16);
  if (PROJECT.test(project)) return { view: { kind: "project", project }, viewQ: { project } };
  // The Agents view (part 17): Team, Handoffs, an agent's page; hand=1 opens the hand form on any of them.
  const hand = q.hand === "1";
  const agent = text(q.agent, 32);
  if (HANDLE.test(agent)) return { view: { kind: "agent", agent, hand }, viewQ: { agent } };
  if (q.view === "agents") return { view: { kind: "agents", hand }, viewQ: { view: "agents" } };
  if (q.view === "handoffs") {
    const more = q.more === "used";
    return { view: { kind: "handoffs", more, hand }, viewQ: { view: "handoffs", more: more ? "used" : undefined } };
  }
  if (q.view === "projects") return { view: { kind: "projects" }, viewQ: { view: "projects" } };
  if (q.view === "trail") {
    const only = ONLY.includes(q.only as TrailOnly) ? q.only as TrailOnly : "";
    const days = q.days === "30" ? 30 : 7;
    return { view: { kind: "trail", only, days }, viewQ: { view: "trail", only: only || undefined, days: days === 30 ? "30" : undefined } };
  }
  // A stale answer comes back to the janitor's view, which shows the newest set.
  if (q.view === "janitor" || q.proposal === "stale" || (q.tab === "boards" && q.archived === "1")) {
    const archived = q.archived === "1";
    return { view: { kind: "janitor", archived }, viewQ: { view: "janitor", archived: archived ? "1" : undefined } };
  }
  if (q.view === "boards" || q.tab === "boards") return { view: { kind: "boards" }, viewQ: { view: "boards" } };
  return { view: { kind: "home" }, viewQ: {} };
}

/** A base path is "" (the root) or "/seg[/seg...]": a leading slash, no trailing one, plain URL-safe segments. */
export function checkBasePath(raw: string | undefined): string {
  const v = raw ?? "";
  if (v === "") return "";
  if (!/^(\/[A-Za-z0-9._~-]+)+$/.test(v) || /\/\.{1,2}(\/|$)/.test(v)) {
    throw new Error("TABOR_BASE_PATH must start with / and have no trailing slash (e.g. /shelf), or be empty for the root");
  }
  return v;
}

/** The page's CSP. A page (APP-72) may also load its own listed images: each by its exact origin and path. */
export const cspWith = (images: readonly string[] = [], clips: readonly string[] = []) => [
  "default-src 'self'", "script-src 'self'", "style-src 'self'", ["img-src 'self' data:", ...images].join(" "), "connect-src 'self'",
  ["media-src 'self'", ...clips].join(" "), "font-src 'self'", "form-action 'self'", "frame-ancestors 'none'", "frame-src 'self'", "base-uri 'none'", "object-src 'none'",
].join("; ");

/** A page's image as a CSP source: its origin and path (a source can't carry a query), or null when it isn't plain https. */
export function imageSource(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" || u.username || u.password) return null;
    const src = `${u.origin}${u.pathname}`;
    return /^https:\/\/[^\s;,'"]+$/.test(src) ? src : null;
  } catch {
    return null;
  }
}

/** A ticket's link from the pattern (TABOR_TICKET_URL, with {key}), when the result is plain http(s); else null. */
export function ticketHref(pattern: string | undefined, ticket: string): string | null {
  if (!pattern || !pattern.includes("{key}")) return null;
  return safeHref(pattern.replace("{key}", encodeURIComponent(ticket)));
}

const ASSETS: Record<string, { body: string; type: string }> = {
  "shelf.css": { body: readFileSync(new URL("./assets/shelf.css", import.meta.url), "utf8"), type: "text/css; charset=utf-8" },
  "shelf.js": { body: readFileSync(new URL("./assets/shelf.js", import.meta.url), "utf8"), type: "text/javascript; charset=utf-8" },
  ...Object.fromEntries(["typed.css", "typed.js"].map((name) => [name, { body: readFileSync(new URL(`./assets/${name}`, import.meta.url), "utf8"), type: name.endsWith("css") ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8" }])),
  ...Object.fromEntries(Object.entries(KIT_CSS).map(([name, body]) => [name, { body, type: "text/css; charset=utf-8" }])),
};

const errBody = (code: string, message: string) => ({ error: { code, message } });

/** localhost, 127.x and [::1] get a cookie without Secure (plain http in local mode); every other host gets Secure. */
function isLocalHost(hostname: string): boolean {
  return hostname === "localhost" || /^127\.\d+\.\d+\.\d+$/.test(hostname) || hostname === "[::1]" || hostname === "::1";
}

/** The public origin the shelf is reached at (TABOR_PUBLIC_URL), when set. Behind a proxy such as Tailscale Funnel the
 *  server may see 127.0.0.1 as its host, so the page trusts this origin for the Origin check and the Secure cookie. */
export function publicOrigin(env: Record<string, string | undefined> = process.env): URL | undefined {
  const v = env.TABOR_PUBLIC_URL?.trim();
  if (!v) return undefined;
  try {
    return new URL(v);
  } catch {
    return undefined;
  }
}

/** The request's Origin names this server's own host, or the configured public origin. A missing or "null" Origin is
 *  refused. */
export function sameOrigin(c: Context, pub: URL | undefined = publicOrigin()): boolean {
  const origin = c.req.header("origin");
  if (!origin || origin === "null") return false;
  try {
    const o = new URL(origin);
    if (pub && o.origin === pub.origin) return true;
    return o.host === new URL(c.req.url).host;
  } catch {
    return false;
  }
}

/** A path on this site, under the base path, to come back to after a form, or the page itself. */
function safeBack(v: unknown, base: string): string {
  const home = `${base}/`;
  if (typeof v !== "string" || !/^\/(?![/\\])[^\s]*$/.test(v) || v.length >= 2000) return home;
  try {
    const u = new URL(v, "http://tabor.local");
    if (u.origin !== "http://tabor.local") return home;
    if (u.pathname.startsWith("//") || u.pathname.startsWith("/\\")) return home;
    const hash = /^#[A-Za-z0-9._:-]{1,120}$/.test(u.hash) ? u.hash : "";
    if (u.pathname === base && base !== "") return home + u.search + hash;
    if (!u.pathname.startsWith(home)) return home;
    return u.pathname + u.search + hash;
  } catch {
    return home;
  }
}

/** A local /wiki path on this site (under the base path) to come back to after reviewing a Wiki suggestion. */
function safeWikiBack(v: unknown, base: string): string {
  const fallback = `${base}/wiki`;
  if (typeof v !== "string" || !/^\/(?![/\\])[^\s]*$/.test(v) || v.length >= 2000) return fallback;
  try {
    const u = new URL(v, "http://x");
    if (u.origin !== "http://x" || u.pathname !== fallback) return fallback;
    u.searchParams.delete("said");
    return u.pathname + u.search;
  } catch {
    return fallback;
  }
}

/** What a no-script form says when it comes back (spec parts 7 and 17): one fixed line per outcome, carried as
 *  ?said=<code> on the 303 back, so no text from the request is ever shown. An ok line is a status; the rest are
 *  refusals, shown as the page's notice. The mark is one-time: the page's own forms come back without it. */
const SAID = {
  handed: { ok: true, text: "Handed on." },
  "already-handed": { ok: true, text: "Already handed to them." },
  "taken-back": { ok: true, text: "Taken back." },
  "already-told": { ok: true, text: "Taken back, but they had already been told about it." },
  read: { ok: true, text: "Marked as read." },
  "life-failed": { ok: false, text: "Couldn't change how it's used. Try again." },
  "file-failed": { ok: false, text: "Couldn't add it to that board. Try again." },
  "unfile-failed": { ok: false, text: "Couldn't take it off that board. Try again." },
  "visibility-failed": { ok: false, text: "Couldn't change who can see it. Try again." },
  "page-saved": { ok: true, text: "Saved to your shelf." },
  "page-removed": { ok: true, text: "Removed from your shelf. The page and its uses are still here." },
  "reference-failed": { ok: false, text: "Couldn't change whether it's on your shelf. Try again." },
  "review-gone": { ok: false, text: "Couldn't do that: it may be gone already. Reload and try again." },
  "pick-items": { ok: false, text: "Pick something to hand on." },
  "pick-agent": { ok: false, text: "Pick who to hand it to." },
  "not-agent": { ok: false, text: "Hand it to one of your agents." },
  "cant-read": { ok: false, text: "Agents can't read a private or tossed item, so it can't be handed on." },
  "no-handoff": { ok: false, text: "Couldn't find that handoff." },
  "item-gone": { ok: false, text: "That item isn't on the shelf any more." },
  "picked-up": { ok: false, text: "They've already picked it up, so it stays with them." },
  "intake-undone": { ok: true, text: "Undone. The original is still available." },
  "intake-stale": { ok: false, text: "This save has changed or was already undone. Check the latest entry." },
  "wiki-approved": { ok: true, text: "Approved for your Wiki." },
  "wiki-dismissed": { ok: true, text: "Suggestion dismissed." },
  "wiki-stale": { ok: false, text: "That suggestion is no longer available." },
  "wiki-failed": { ok: false, text: "Couldn't update that suggestion. Try again." },
  failed: { ok: false, text: "That didn't go through. Try again." },
} as const;
type Said = keyof typeof SAID;

/** The page to go back to, with what the form said. */
function backWith(v: unknown, base: string, said: Said): string {
  const back = new URL(safeBack(v, base), "http://x");
  back.searchParams.set("said", said);
  return back.pathname + back.search;
}

/** The page's own path and query for its forms to come back to, without the one-time ?said= mark. */
function backOf(c: Context): string {
  const u = new URL(c.req.url);
  u.searchParams.delete("said");
  return c.req.path + (u.search || "");
}

/** What the page lends the OAuth routes (src/server/oauth/): its sessions, its write guard (Origin, session, CSRF and the
 *  write limit), its security headers, and shared workspace rendering for /apps. */
export type Page = Hono & {
  pending: PendingReviews;
  sessions: Sessions;
  shutdown: () => number;
  guard: (c: Context) => Promise<{ s: Session; json: boolean; fields: Record<string, unknown> } | Response>;
  headers: (c: Context, csp?: string) => void;
  workspace: (c: Context, s: Session, opts: WorkspaceOptions) => string;
};

export function createPage(deps: PageDeps): Page {
  const app = new Hono();
  const shelf = deps.shelf;
  const base = checkBasePath(deps.basePath);
  /** A path on the page under the base path: at("/signin") is "/shelf/signin"; at("/") is "/shelf/". */
  const at = (path: string) => `${base}${path}`;
  const cookiePath = base || "/";
  const now = deps.now ?? Date.now;
  const write = deps.log ?? ((line: Record<string, unknown>) => console.log(JSON.stringify(line)));
  // Every page line carries its own time ("at", ISO, from now()), so review speed (APP-28 proof 3) can be read from a
  // log taken without docker's --timestamps. A review line's time is its commit, UNDO_MS after his click.
  const log = (line: Record<string, unknown>) => write(typeof line.kind === "string" && line.kind.startsWith("shelf_page") ? { ...line, at: new Date(now()).toISOString() } : line);
  // An item's uses and life live beside the store (citations.ts); the page reads them, so their tables must exist.
  migrateCitations(shelf.db);
  const sessions = new Sessions(shelf, now);
  // Expired sessions are swept at start (the constructor) and hourly.
  const sweeper = deps.timers === false ? null : setInterval(() => {
    try { sessions.sweep(); } catch { /* the store closed: shutdown is under way */ }
  }, 3_600_000);
  sweeper?.unref?.();
  const pending = new PendingReviews({ shelf, now, undoMs: deps.undoMs, timers: deps.timers, log });
  const signinFails = new RateLimit(SIGNIN_PER_MINUTE, now);
  const writes = new RateLimit(WRITES_PER_MINUTE, now);
  /** His automated saves from the last `days` days, newest first; none for anyone but the owner. */
  const intakeOf = (actor: Actor, days: number): IntakeChange[] => {
    if (actor.handle !== shelf.ownerHandle) return [];
    const from = now() - days * DAY_MS;
    return shelf.intakeChanges(actor).filter((x) => x.needsEvidence || Date.parse(x.at) >= from);
  };

  const secure = (c: Context) => {
    const pub = publicOrigin();
    if (pub) return pub.protocol === "https:";
    return !isLocalHost(new URL(c.req.url).hostname);
  };
  const security = (c: Context, csp = cspWith(deps.fileOrigin ? [deps.fileOrigin] : [], deps.fileOrigin ? [deps.fileOrigin] : [])) => {
    c.header("content-security-policy", csp);
    c.header("x-content-type-options", "nosniff");
    // same-origin, not no-referrer: under no-referrer browsers send `Origin: null` on form posts, which the origin check refuses.
    c.header("referrer-policy", "same-origin");
    c.header("x-frame-options", "DENY");
    c.header("cache-control", "no-store");
  };
  const html = (c: Context, body: string, status: 200 | 400 | 403 | 404 | 429 = 200) => {
    security(c);
    return c.html(body, status);
  };

  const sessionOf = (c: Context): Session | null => sessions.get(getCookie(c, COOKIE));
  const isOwnerActor = (actor: Actor): boolean =>
    actor.handle === shelf.ownerHandle &&
    actor.scopes.includes("shelf:owner") &&
    !shelf.workers.bound(actor.keyName) &&
    shelf.accessLevel(actor) === "write";
  const signinRedirect = (c: Context, preserve = true): string => {
    if (!preserve) return at("/signin");
    const u = new URL(c.req.url);
    const next = safeBack(u.pathname + u.search, base);
    return next !== at("/") ? `${at("/signin")}?next=${encodeURIComponent(next)}` : at("/signin");
  };
  const firstRunInfo = (c: Context): { command: string | undefined; storage: string } | undefined => {
    if (shelf.db.prepare("SELECT 1 FROM items UNION ALL SELECT 1 FROM pages LIMIT 1").get()) return undefined;
    const file = deps.setup?.agentKeyFile ?? join(home(), "agent.key");
    return {
      command: existsSync(file) ? connectLine(deps.setup?.publicUrl ?? new URL(c.req.url).origin + base, file) : undefined,
      storage: deps.setup?.storage ?? "Your shelf is ready for notes, links and media.",
    };
  };
  const digestFailuresOf = (actor: Actor, lib: Library): Array<{ itemId: string; label: string }> => {
    const jobs = shelf.digestJobs(actor, "failed");
    if (jobs.length) lib.getMany(jobs.map((j) => j.itemId));
    return jobs.map((j) => {
      const item = lib.get(j.itemId);
      return { itemId: j.itemId, label: item?.title ?? item?.url ?? j.itemId };
    });
  };
  const ownerPendingTotal = (actor: Actor): number | undefined => {
    try {
      return readOwnerWikiSummary(shelf, actor).total;
    } catch (err) {
      if (err instanceof ShelfError && err.code === "forbidden") throw err;
      log({ kind: "shelf_page_error", op: "wiki-summary", error: err instanceof Error ? err.name : "unknown" });
      return undefined;
    }
  };
  const buildWorkspace = (
    c: Context,
    s: Session,
    opts: {
      lib?: Library;
      q?: Q;
      status?: string | undefined;
      notice?: string | undefined;
      preReadHandoffs?: boolean;
      wikiPendingCount?: number | undefined;
      skipWikiSummary?: boolean;
    } = {},
  ) => {
    const lib = opts.lib ?? new Library(shelf, s.actor);
    const currentNow = now();
    const agents = new AgentsReader(shelf, s.actor, currentNow, lib);
    if (opts.preReadHandoffs) agents.handoffs();
    const rail = lib.rail();
    const waiting = agents.waiting();
    // lib.rail() already verified s.actor against the keys table; check owner shape without another check(actor) SQL.
    const isOwner = s.actor.handle === shelf.ownerHandle &&
      s.actor.scopes.includes("shelf:owner") &&
      !shelf.workers.bound(s.actor.keyName);
    const wikiPendingCount = opts.wikiPendingCount !== undefined
      ? opts.wikiPendingCount
      : (isOwner && !opts.skipWikiSummary ? ownerPendingTotal(s.actor) : undefined);
    const mediaBases = [new URL(c.req.url).origin + base, ...(deps.setup?.publicUrl ? [deps.setup.publicUrl] : [])];
    const ctx: Ctx = {
      mediaBases,
      base,
      csrf: s.csrf,
      now: currentNow,
      owner: shelf.ownerHandle,
      isOwner,
      wikiPendingCount,
      back: backOf(c),
      q: opts.q ?? {},
      rail,
      status: opts.status,
      notice: opts.notice,
      ticketHref: (t: string) => ticketHref(deps.ticketUrl, t),
      agents: agents.handles().map((a) => ({ ...a, waiting: waiting.get(a.handle) ?? 0 })),
    };
    return { ctx, lib, agents, rail, isOwner };
  };
  const renderWorkspace = (c: Context, s: Session, opts: WorkspaceOptions): string => {
    const { ctx, rail } = buildWorkspace(c, s);
    const coverPageIds = [...new Set([...rail.boards.flatMap((b) => b.covers), ...rail.projects.flatMap((p) => p.covers)].filter((i) => i.kind === "page").map((i) => i.id))];
    if (coverPageIds.length) ctx.pages = pagePreviews(shelf, coverPageIds, ctx.mediaBases);
    return workspacePage(ctx, opts);
  };

  const renderWikiWorkspace = (
    c: Context,
    session: Session,
    opts: {
      subject?: string | undefined;
      includeArchives: boolean;
      offset: number;
      view: "feed" | "map" | "time";
      show: WikiShow;
      focus?: string | undefined;
      isRoot: boolean;
    },
  ) => {
    const { subject, includeArchives, offset, view, show, focus, isRoot } = opts;
    const rawUrl = (id = "", start = 0, archive = includeArchives, mode: string = view, focusId = "", showMode: WikiShow = show) => {
      const params = new URLSearchParams({ subject: id, offset: String(start), archive: archive ? "1" : "0", view: mode });
      if (showMode !== "all") params.set("show", showMode);
      if (focusId) params.set("focus", focusId);
      return at("/wiki?") + params.toString();
    };
    const url = (id = "", start = 0, archive = includeArchives, mode: string = view, focusId = "", showMode: WikiShow = show) =>
      esc(rawUrl(id, start, archive, mode, focusId, showMode));
    if (!isOwnerActor(session.actor)) {
      const { ctx } = buildWorkspace(c, session, { skipWikiSummary: true });
      return html(c, workspacePage(ctx, {
        title: "Wiki · Tabor shelf",
        body: `<div class="wiki"><p class="err" role="alert">Only the shelf owner can open this view.</p></div>`,
        current: "none",
        railActive: "none",
        bodyClass: "page-shelf page-report",
        showKeys: false,
      }), 403);
    }
    const saidKey = c.req.query("said") ?? "";
    const said = Object.hasOwn(SAID, saidKey) ? SAID[saidKey as Said] : undefined;
    const statusText = said?.ok ? said.text : undefined;
    const noticeText = said && !said.ok ? said.text : undefined;

    if (isRoot) {
      const firstRun = firstRunInfo(c);
      if (firstRun) {
        const { ctx, lib } = buildWorkspace(c, session, { wikiPendingCount: 0, status: statusText, notice: noticeText });
        const alerts = [
          digestFailuresNotice(digestFailuresOf(session.actor, lib)),
          intakeBanner(ctx, intakeOf(session.actor, 7)),
        ].filter(Boolean).join("");
        return html(c, workspacePage(ctx, {
          title: "Wiki · Tabor shelf",
          body: `<div class="wiki">${alerts}<div class="wiki-head"><h1>Wiki</h1></div>${firstRunCard(firstRun)}</div>`,
          current: "wiki",
          railActive: "none",
          dockActive: "wiki",
          bodyClass: "page-shelf view-wiki",
          showKeys: false,
        }));
      }
    }

    const partialWiki = c.req.header("x-tabor-wiki") === "1";
    const wikiSlice = readOwnerWiki(shelf, session.actor, { ...(subject ? { subject } : {}), includeArchives, offset, show, includeUses: false });
    const { pages, sources, itemsById, next, suggestedTopicsCount, suggestedLinksCount } = wikiSlice;
    const totalSuggested = suggestedTopicsCount + suggestedLinksCount;
    const visible = pages.filter(p => !subject || matchesSubject(p, subject));
    const ids = [...new Set(sources.map(s => s.id))];
    const formBack = isRoot ? at("/wiki") : backOf(c);
    const reviewAction = (ro: { action: "accept" | "approve" | "dismiss"; id: string; label: string; style: "primary" | "secondary"; context: string }) =>
      `<form class="wiki-review-form" data-wiki-review="${ro.action}" data-review-id="${esc(ro.id)}" method="post" action="${esc(at("/wiki/review"))}">` +
      `${hidden("csrf", session.csrf)}${hidden("action", ro.action)}${hidden("id", ro.id)}${hidden("back", formBack)}` +
      `${button(ro.style, esc(ro.label), { size: "touch", cls: `wiki-review-btn wiki-review-${ro.action}`, attrs: ` data-action="wiki-review" aria-label="${esc(`${ro.label}: ${ro.context}`)}"` })}</form>`;
    const openTarget = (source: (typeof sources)[number], item: ReturnType<typeof itemsById.get>) => {
      const note = source.note;
      const isPage = Boolean(source.finding || item?.kind === "page");
      const fragment = note ? "#note-" + note : source.finding ? "#f-" + (source.finding.index + 1) : "";
      const returnTo = rawUrl(subject ?? "", offset, includeArchives, view, view === "feed" ? "" : source.id, show)
        + (view === "feed" ? "#source-" + ids.indexOf(source.id) : "#wiki-evidence");
      const href = isPage ? at("/p/") + source.id + "?back=" + encodeURIComponent(returnTo) + fragment
        : at("/?item=") + source.id + fragment;
      const label = note ? "Open work note" : source.finding ? "Open finding" : isPage ? "Open research page" : "Open shelf item";
      return { href, label };
    };
    const chartResult = view === "feed" ? { html: "", selectedId: "" } : wikiChart({
      view,
      pages: visible,
      sources,
      itemsById,
      focusId: focus,
      hasMore: next !== undefined,
      subjectUrl: id => rawUrl(id, 0, includeArchives, view, "", show),
      focusUrl: id => rawUrl(subject ?? "", offset, includeArchives, view, id, show) + "#wiki-evidence",
      openUrl: openTarget,
      reviewAction,
    });
    const marked = new Set<string>();
    const sections = visible.map(p => {
      const distinctCount = new Set(p.links.map(l => sources.find(s => s.target === l.target)?.id).filter(Boolean)).size;
      const cards = p.links.map(linkItem => {
        const source = sources.find(s => s.target === linkItem.target)!;
        const others = pages.filter(other => other.id !== p.id && source.backlinks.includes(other.id));
        const open = openTarget(source, itemsById.get(source.id));
        const number = ids.indexOf(source.id);
        const anchor = marked.has(source.id) ? "" : ` id="source-${number}" tabindex="-1"`;
        marked.add(source.id);
        const cardClasses = [
          chartResult.selectedId && chartResult.selectedId === source.id ? "is-focused" : "",
          linkItem.suggested ? "wiki-card-suggested" : "",
        ].filter(Boolean).join(" ");
        const cardClsAttr = cardClasses ? ` class="${cardClasses}"` : "";
        const badges = [
          source.note ? `<span class="wiki-badge wiki-badge-note">Work note</span>` : "",
          linkItem.suggested ? (p.suggested ? "" : `<span class="wiki-badge wiki-badge-suggested">Suggested</span>`)
            : `<span class="wiki-badge">${linkItem.pinned ? "Pinned" : "Approved"}</span>`,
          linkItem.relation ? `<span class="wiki-rel">${esc(linkItem.relation)}</span>` : "",
        ].filter(Boolean).join("");
        const hasLinkReview = !p.suggested && linkItem.suggested && linkItem.reviewKind === "link" && linkItem.reviewId;
        const linkScope = hasLinkReview ? ` data-action-scope data-review-scope="${esc(linkItem.reviewId!)}"` : "";
        const linkReviewActs = hasLinkReview
          ? `<div class="wiki-review-acts">${
            reviewAction({ action: "approve", id: linkItem.reviewId!, label: "Approve", style: "primary", context: linkItem.heading || source.title })
          }${
            reviewAction({ action: "dismiss", id: linkItem.reviewId!, label: "Dismiss", style: "secondary", context: linkItem.heading || source.title })
          }</div>`
          : "";
        return `<article${anchor}${cardClsAttr}${linkScope}><div class="wiki-card-top"><h3>${view === "time" ? number + 1 + ". " : ""}<a href="${esc(open.href)}">${esc(linkItem.heading || source.title)}</a></h3><div class="wiki-card-badges">${badges}</div></div>` +
          `<p>${esc(linkItem.reason)}</p>${source.finding ? `<blockquote>${esc(source.finding.claim)}</blockquote>` : ""}` +
          `${source.notes.map(n => `<p class="wiki-note"><b>${esc(n.by)}</b> · ${esc(n.text)}</p>`).join("")}` +
          `${others.length ? `<p class="wiki-also">Also in ` + others.map(o => `<a href="${url(o.id)}">${esc(o.name)}</a>`).join(", ") + "</p>" : ""}` +
          `${linkReviewActs}</article>`;
      }).join("");
      const hasTopicReview = p.suggested && p.reviewKind === "draft" && p.reviewId;
      const topicScope = hasTopicReview ? ` data-action-scope data-review-scope="${esc(p.reviewId!)}"` : "";
      const topicReviewActs = hasTopicReview
        ? `<div class="wiki-review-acts">${
          reviewAction({ action: "accept", id: p.reviewId!, label: "Approve topic", style: "primary", context: p.name })
        }${
          reviewAction({ action: "dismiss", id: p.reviewId!, label: "Dismiss", style: "secondary", context: p.name })
        }</div>`
        : "";
      return `<section class="wiki-section${p.suggested ? " wiki-section-suggested" : ""}"${topicScope}><div class="wiki-sec-head"><span class="eyebrow">${esc(p.kind)}</span><span class="num">${distinctCount} ${distinctCount === 1 ? "source" : "sources"}</span>${p.suggested ? `<span class="wiki-badge wiki-badge-suggested">Suggested</span>` : ""}</div><div class="wiki-sec-title-row"><h2><a href="${url(p.id)}">${esc(p.name)}</a>${p.archived ? " (archived)" : ""}</h2>${topicReviewActs}</div>${cards}</section>`;
    }).join("");
    const summaryParts: string[] = [];
    if (suggestedTopicsCount > 0) summaryParts.push(`${suggestedTopicsCount} ${suggestedTopicsCount === 1 ? "suggested topic" : "suggested topics"}`);
    if (suggestedLinksCount > 0) summaryParts.push(`${suggestedLinksCount} ${suggestedLinksCount === 1 ? "suggested link" : "suggested links"}`);
    const reviewBar = totalSuggested > 0
      ? `<div class="wiki-review-bar" role="region" aria-label="Suggestions waiting for review" data-topics="${suggestedTopicsCount}" data-links="${suggestedLinksCount}" data-show="${show}">` +
        `<p class="wiki-review-summary"><span>${esc(`${summaryParts.join(" and ")} waiting for review.`)}</span></p>` +
        `<nav class="seg wiki-show" aria-label="Filter by review status">${(["all", "approved", "suggested"] as const).map(mode => {
          const label = mode === "all" ? "All" : mode === "approved" ? "Approved" : `Suggested <span class="num" data-count="wiki-pending">${totalSuggested}</span>`;
          return `<a href="${url(subject ?? "", 0, includeArchives, view, "", mode)}"${show === mode ? ' aria-current="page"' : ""}>${label}</a>`;
        }).join("")}</nav></div>`
      : "";
    const activeFilter = subject
      ? `<p class="wiki-filter-bar"><span>Filtered by <b>${esc(subject)}</b></span> <a class="quiet-link" href="${url("", 0, includeArchives, view, "", show)}">Clear filter</a></p>`
      : "";
    const savesOnlyState = `<div class="wiki-saves-only"><p class="wiki-empty">No linked references here yet. Your saves are ready to review or browse.</p><nav class="wiki-empty-links" aria-label="Shelf shortcuts"><a class="kit-button" data-style="primary" data-size="touch" href="${esc(link(base, { view: "all", state: "suggested" }))}">New saves</a><a class="kit-button" data-style="secondary" data-size="touch" href="${esc(link(base, { view: "all", state: "kept" }))}">Kept</a><a class="kit-button" data-style="secondary" data-size="touch" href="${esc(link(base, { view: "boards" }))}">Boards</a></nav></div>`;
    const emptyState = subject
      ? `<p class="wiki-empty">No ${show === "suggested" ? "suggested " : show === "approved" ? "approved " : ""}linked references match “${esc(subject)}”. <a class="quiet-link" href="${url("", 0, includeArchives, view, "", "all")}">Show all subjects</a></p>`
      : show === "suggested"
        ? `<p class="wiki-empty">No suggestions waiting for review. <a class="quiet-link" href="${url("", 0, includeArchives, view, "", "all")}">Show all references</a></p>`
        : show === "approved"
          ? `<p class="wiki-empty">No approved references yet.${totalSuggested > 0 ? ` <a class="quiet-link" href="${url("", 0, includeArchives, view, "", "suggested")}">Review suggestions</a>` : ""}</p>`
          : isRoot ? savesOnlyState : `<p class="wiki-empty">No linked references here yet.</p>`;
    const pager = offset > 0 || next
      ? `<nav class="wiki-pager" aria-label="More references">${
        offset > 0 ? `<a class="kit-button" data-style="secondary" data-size="compact" href="${url(subject, Math.max(0, offset - 20))}">Previous references</a>` : ""
      }${
        next ? `<a class="kit-button" data-style="secondary" data-size="compact" href="${url(subject, next)}">More references</a>` : ""
      }</nav>`
      : "";
    const focusCarry = focus && chartResult.selectedId === focus ? focus : "";
    const buildSide = (suggestedCount: number, libForSide: Library) => {
      if (view !== "feed") return "";
      const subjectRows = visible.map(p => {
        const n = new Set(p.links.map(l => sources.find(s => s.target === l.target)?.id).filter(Boolean)).size;
        const on = subject ? matchesSubject(p, subject) : false;
        return `<a class="wiki-side-row" href="${url(p.id, 0, includeArchives, view, "", show)}"${on ? ' aria-current="true"' : ""}><span class="wiki-side-name">${esc(p.name)}</span><span class="num">${n}</span></a>`;
      }).join("");
      const newCovers = suggestedCount > 0 ? libForSide.covers("suggested") : [];
      const newRows = newCovers.map(it => `<a class="wiki-side-row" href="${esc(link(base, { item: it.id }))}"><span class="wiki-side-name">${esc(titleOf(it).text)}</span></a>`).join("");
      if (!subjectRows && !newRows) return "";
      return `<aside class="side lately wiki-side" aria-label="Subjects and new saves">` +
        `${subjectRows ? `<section class="wiki-side-part"><h2>Subjects</h2><div class="wiki-side-list">${subjectRows}</div>${subject ? `<p><a class="quiet-link" href="${url("", 0, includeArchives, view, "", show)}">All subjects</a></p>` : ""}</section>` : ""}` +
        `${newRows ? `<section class="wiki-side-part"><h2>New saves <span class="num" data-count="suggested">${suggestedCount}</span></h2><div class="wiki-side-list">${newRows}</div><p><a class="quiet-link" href="${esc(link(base, { view: "all", state: "suggested" }))}">Review all new saves</a></p></section>` : ""}` +
        `</aside>`;
    };
    const wikiInner = (alertsHtml: string) => `<div class="wiki${view !== "feed" && chartResult.html ? " wiki-wide" : ""}">` +
      `${alertsHtml}` +
      `<div class="wiki-head"><div><h1>Wiki</h1><nav class="wiki-crumbs" aria-label="Wiki filters"><a href="${url("", 0, includeArchives, view, "", "all")}">All subjects</a><span aria-hidden="true">·</span><a href="${url("", 0, !includeArchives, view, "", show)}">${includeArchives ? "Hide archived projects" : "Show archived projects"}</a></nav></div><nav class="seg wiki-views" aria-label="View references">${["feed", "map", "time"].map(mode =>
        `<a href="${url(subject, offset, includeArchives, mode, mode === "feed" ? "" : focusCarry, show)}"${view === mode ? ' aria-current="page"' : ""}>${mode[0]!.toUpperCase() + mode.slice(1)}</a>`).join("")}</nav></div>` +
      `${reviewBar}` +
      `<form class="wiki-search" method="get" action="${esc(at("/wiki"))}"><input type="hidden" name="view" value="${view}"><input type="hidden" name="archive" value="${includeArchives ? "1" : "0"}">${show !== "all" ? `<input type="hidden" name="show" value="${show}">` : ""}<label class="sr" for="wiki-subject">Find a subject or alias</label><div class="search"><input id="wiki-subject" type="search" name="subject" maxlength="100" value="${esc(subject ?? "")}" placeholder="Find a subject or alias"></div><button type="submit" class="kit-button" data-style="secondary" data-size="compact">Find</button></form>` +
      `${activeFilter}${chartResult.html}${sections || emptyState}${pager}</div>`;

    if (partialWiki) {
      const side = view === "feed" ? buildSide(shelf.stateCounts({ actor: session.actor }).suggested, new Library(shelf, session.actor)) : "";
      const bodyClass = `page-shelf view-wiki${view !== "feed" && chartResult.html ? " view-wiki-wide" : ""}`;
      const layoutCls = side ? " has-lately" : "";
      security(c);
      c.header("cache-control", "no-store");
      return c.json({
        title: "Wiki · Tabor shelf",
        wiki: wikiInner(""),
        side,
        bodyClass,
        layoutCls,
        wikiPendingCount: totalSuggested,
        show,
      });
    }

    const { ctx, lib, rail } = buildWorkspace(c, session, { wikiPendingCount: totalSuggested, status: statusText, notice: noticeText });
    const rootAlerts = isRoot ? [
      digestFailuresNotice(digestFailuresOf(session.actor, lib)),
      rail.proposal ? proposalBanner(ctx, lib.changes(rail.proposal, rail.boards)) : "",
      intakeBanner(ctx, intakeOf(session.actor, 7)),
    ].filter(Boolean).join("") : "";
    const side = buildSide(rail.counts.suggested, lib);
    const coverPageIds = [...new Set([...rail.boards.flatMap((b) => b.covers), ...rail.projects.flatMap((p) => p.covers)].filter((i) => i.kind === "page").map((i) => i.id))];
    if (coverPageIds.length) ctx.pages = pagePreviews(shelf, coverPageIds, ctx.mediaBases);

    const wikiBody = wikiInner(rootAlerts);
    return html(c, workspacePage(ctx, {
      title: "Wiki · Tabor shelf",
      body: wikiBody,
      current: "wiki",
      railActive: show === "suggested" ? "pending" : "none",
      dockActive: show === "suggested" ? "review" : "wiki",
      side,
      layoutCls: side ? " has-lately" : "",
      bodyClass: `page-shelf view-wiki${view !== "feed" && chartResult.html ? " view-wiki-wide" : ""}`,
      showKeys: false,
    }));
  };

  app.get(at("/wiki"), c => {
    const session = sessionOf(c);
    if (!session) return c.redirect(signinRedirect(c), 303);
    const subject = c.req.query("subject")?.trim();
    const includeArchives = c.req.query("archive") === "1";
    const offset = Math.max(0, Number.parseInt(c.req.query("offset") ?? "0", 10) || 0);
    const requested = c.req.query("view");
    const view = requested === "map" || requested === "time" ? requested : "feed";
    const requestedShow = c.req.query("show");
    const show: WikiShow = requestedShow === "approved" || requestedShow === "suggested" ? requestedShow : "all";
    const focus = c.req.query("focus")?.trim();
    try {
      return renderWikiWorkspace(c, session, { subject, includeArchives, offset, view, show, focus, isRoot: false });
    } catch (err) {
      if (err instanceof ShelfError && err.code === "forbidden") {
        endSession(c, session);
        return c.redirect(signinRedirect(c), 303);
      }
      throw err;
    }
  });
  app.get(at("/m/:id"), (c) => {
    const session = sessionOf(c);
    const token = bearerToken(c.req.header("authorization"));
    const actor = session?.actor ?? (token ? shelf.authenticate(token) : null);
    if (actor && shelf.workers.bound(actor.keyName)) return c.notFound();
    const media = actor ? shelf.getMedia({ actor, id: c.req.param("id")!, ownerSession: !!session }) : null;
    if (!media) return c.body(null, 404, { "cache-control": "no-store" });
    return c.body(Buffer.from(media.bytes), 200, {
      "content-type": media.mime,
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "cache-control": "private, max-age=86400",
      "cross-origin-resource-policy": "same-origin",
    });
  });
  const endSession = (c: Context, s: Session | null) => {
    if (s) {
      pending.flushSession(s);
      sessions.close(s);
    }
    deleteCookie(c, COOKIE, { path: cookiePath, secure: secure(c), httpOnly: true, sameSite: "Strict" });
  };

  /** Reads a JSON or form body into plain fields; `ids` is always a list. */
  const readBody = async (c: Context): Promise<{ json: boolean; fields: Record<string, unknown> } | null> => {
    const type = c.req.header("content-type") ?? "";
    try {
      if (type.startsWith("application/json")) {
        const b = JSON.parse(await c.req.text()) as unknown;
        return b && typeof b === "object" && !Array.isArray(b) ? { json: true, fields: b as Record<string, unknown> } : null;
      }
      if (type.startsWith("application/x-www-form-urlencoded") || type.startsWith("multipart/form-data")) {
        const b = await c.req.parseBody({ all: true });
        const fields: Record<string, unknown> = { ...b };
        if (fields.ids !== undefined && !Array.isArray(fields.ids)) fields.ids = [fields.ids];
        return { json: false, fields };
      }
    } catch {
      return null;
    }
    return null;
  };

  /** A state-changing request's session, after the Origin and CSRF checks, or the refusal. */
  const guardWrite = async (c: Context): Promise<{ s: Session; json: boolean; fields: Record<string, unknown> } | Response> => {
    security(c);
    if (!sameOrigin(c)) {
      log({ kind: "shelf_page", op: "refused", path: c.req.path, reason: "origin" });
      return c.json(errBody("forbidden", "cross-origin request refused"), 403);
    }
    const s = sessionOf(c);
    if (!s) return c.json(errBody("unauthorized", "sign in first"), 401);
    const body = await readBody(c);
    if (!body) return c.json(errBody("invalid", "send JSON or a form"), 400);
    const token = c.req.header("x-csrf-token") ?? (typeof body.fields.csrf === "string" ? body.fields.csrf : undefined);
    if (!sameToken(token, s.csrf)) {
      log({ kind: "shelf_page", op: "refused", path: c.req.path, reason: "csrf" });
      return c.json(errBody("forbidden", "missing or wrong CSRF token"), 403);
    }
    if (!writes.take(s.hash)) {
      c.header("retry-after", "60");
      return c.json(errBody("rate-limited", "too many changes a minute"), 429);
    }
    return { s, ...body };
  };

  const shelfError = (c: Context, err: unknown) => {
    if (err instanceof ShelfError) return c.json(errBody(err.code, err.message), err.code === "forbidden" ? 403 : err.code === "not-found" ? 404 : err.code === "conflict" ? 409 : 400);
    log({ kind: "shelf_page_error", error: err instanceof Error ? err.name : "unknown" });
    return c.json(errBody("internal", "something went wrong in the shelf"), 500);
  };

  const pageLimit = bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json(errBody("too-big", "requests are at most 64 KB"), 413) });

  const sharing = new Sharing(shelf,base,deps.address,deps.shareUrl);
  app.get(at("/publish/:id/preview"), c => {
    const s = sessionOf(c);
    if (!sharing.owner(s)) return c.notFound();
    const id = c.req.param("id");
    const doc = id ? sharing.previewDocument(id) : null;
    if (!doc) return c.notFound();
    c.header("content-security-policy","default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'");
    c.header("x-content-type-options","nosniff");
    c.header("referrer-policy","no-referrer");
    c.header("cache-control","no-store");
    return c.html(doc);
  });
  const renderSharing = (c: Context, s: Session, frag: { title: string; body: string }) =>
    html(c, renderWorkspace(c, s, {
      title: `${frag.title} · Tabor shelf`,
      body: frag.body,
      current: "none",
      railActive: "collect",
      bodyClass: "page-shelf page-sharing",
      showKeys: false,
    }));
  for (const path of ["/collect","/publish/:id"]) {
    app.get(at(path), c => {
      const s = sessionOf(c);
      if (!sharing.owner(s)) return c.notFound();
      const id = c.req.param("id");
      try {
        return renderSharing(c, s, id ? sharing.editorContent(s, id) : sharing.homeContent(s));
      } catch (err) { return shelfError(c,err); }
    });
    app.post(at(path),bodyLimit({maxSize: 512 * 1024}),async c => {
      const guard = await guardWrite(c);
      if (guard instanceof Response) return guard;
      const {s,fields} = guard;
      if (!sharing.owner(s)) return c.notFound();
      try {
        const id = c.req.param("id");
        if (!id) return c.redirect(at("/publish/"+sharing.create(s,String(fields.request ?? ""))),303);
        const preview = await sharing.act(s,id,fields);
        if (!preview) return c.redirect(at("/publish/"+encodeURIComponent(id)),303);
        return renderSharing(c, s, sharing.editorContent(s, id, preview));
      } catch (err) { return shelfError(c,err); }
    });
  }

  // ---------------------------------------------------------------- assets

  app.get(at("/assets/:font{.+\\.woff2}"), (c) => {
    const name = c.req.param("font") ?? "";
    if (!["national-park-latin-wght-normal.woff2", "martian-mono-latin-wght-normal.woff2"].includes(name)) return c.notFound();
    c.header("content-type", "font/woff2");
    c.header("cache-control", "public, max-age=86400");
    return c.body(readFileSync(new URL(`./assets/fonts/${name}`, import.meta.url)));
  });

  app.get(at("/assets/:name"), (c) => {
    const a = ASSETS[c.req.param("name") ?? ""];
    if (!a) return c.notFound();
    c.header("content-type", a.type);
    c.header("x-content-type-options", "nosniff");
    c.header("cache-control", "public, max-age=300");
    return c.body(a.body);
  });

  // ---------------------------------------------------------------- sign in and out

  // ?next= (a path on this page, such as a page's link) is where sign-in goes after; anything else goes to the shelf.
  app.get(at("/signin"), (c) => {
    const next = safeBack(c.req.query("next"), base);
    if (sessionOf(c)) return c.redirect(next, 303);
    const pre = newToken();
    setCookie(c, PRE_COOKIE, pre, { path: at("/signin"), httpOnly: true, secure: secure(c), sameSite: "Strict", maxAge: 600 });
    return html(c, signinPage({ pre, base, next }));
  });

  app.post(at("/signin"), pageLimit, async (c) => {
    let next = at("/");
    const again = (error: string, status: 400 | 403 | 429) => {
      const pre = newToken();
      setCookie(c, PRE_COOKIE, pre, { path: at("/signin"), httpOnly: true, secure: secure(c), sameSite: "Strict", maxAge: 600 });
      return html(c, signinPage({ pre, error, base, next }), status);
    };
    if (!sameOrigin(c)) {
      log({ kind: "shelf_page", op: "signin", ok: false, reason: "origin" });
      return again("That sign-in didn't come from this page. Try again.", 403);
    }
    const body = await readBody(c);
    next = safeBack(body?.fields.next, base);
    const preCookie = getCookie(c, PRE_COOKIE);
    if (!body || !preCookie || !sameToken(typeof body.fields.pre === "string" ? body.fields.pre : undefined, preCookie)) {
      log({ kind: "shelf_page", op: "signin", ok: false, reason: "csrf" });
      return again("The sign-in form expired. Try again.", 403);
    }
    if (!signinFails.take(`signin:${callerOf(c)}`)) {
      log({ kind: "shelf_page", op: "signin", ok: false, reason: "rate" });
      c.header("retry-after", "60");
      return again("Too many tries. Wait a minute.", 429);
    }
    const key = typeof body.fields.key === "string" ? body.fields.key.trim() : "";
    const actor: Actor | null = key ? shelf.authenticate(key) : null;
    const owner = !!actor && !shelf.workers.bound(actor.keyName) && actor.handle === shelf.ownerHandle && actor.scopes.includes("shelf:owner");
    if (!owner) {
      log({ kind: "shelf_page", op: "signin", ok: false, reason: actor ? "not-owner" : "unknown-key" });
      return again(actor ? "Only the owner key opens the shelf page." : "That key isn't one the shelf knows.", 403);
    }
    const old = sessionOf(c);
    if (old) sessions.close(old);
    const { id } = sessions.open(actor);
    setCookie(c, COOKIE, id, { path: cookiePath, httpOnly: true, secure: secure(c), sameSite: "Strict", maxAge: Math.floor(SESSION_MS / 1000) });
    deleteCookie(c, PRE_COOKIE, { path: at("/signin"), secure: secure(c), httpOnly: true, sameSite: "Strict" });
    log({ kind: "shelf_page", op: "signin", ok: true, key: actor.keyName });
    return c.redirect(next, 303);
  });

  app.get(at("/signout"), (c) => c.redirect(sessionOf(c) ? at("/") : at("/signin"), 303));

  app.post(at("/signout"), pageLimit, async (c) => {
    const g = await guardWrite(c);
    if (g instanceof Response) {
      // A signed-out browser posting sign-out just goes to sign-in.
      if (g.status === 401) return c.redirect(at("/signin"), 303);
      return g;
    }
    endSession(c, g.s);
    log({ kind: "shelf_page", op: "signout", ok: true, key: g.s.actor.keyName });
    return c.redirect(at("/signin"), 303);
  });

  // ---------------------------------------------------------------- the shelf

  // The bare base path goes to the page, so /shelf and /shelf/ both open it.
  if (base) app.get(base, (c) => c.redirect(at("/") + (new URL(c.req.url).search || ""), 308));

  app.get(at("/"), async (c) => {
    const s = sessionOf(c);
    if (!s) return c.redirect(signinRedirect(c), 303);
    // Loading a page ends the undo window: what he sees is the store's.
    pending.flushSession(s);
    const q = c.req.query();
    const { view, viewQ } = parseView(q);
    const openId = ULID.test(q.item ?? "") ? q.item! : undefined;
    const said = Object.hasOwn(SAID, q.said ?? "") ? SAID[q.said as Said] : undefined;
    let notice: string | undefined = q.proposal === "stale" ? "That board set changed before your answer reached the shelf, so nothing was decided. Here is the newest."
      : said && !said.ok ? said.text : undefined;
    try {
      const lib = new Library(shelf, s.actor);
      const partial = c.req.header("X-Tabor-Panel") === "1" && (view.kind === "board" || view.kind === "all");

      const common = {
        mediaBases: [new URL(c.req.url).origin + base, ...(deps.setup?.publicUrl ? [deps.setup.publicUrl] : [])],
        base, csrf: s.csrf, now: now(), owner: shelf.ownerHandle, back: backOf(c), q: viewQ,
        status: said?.ok ? said.text : undefined,
        ticketHref: (t: string) => ticketHref(deps.ticketUrl, t),
      };
      const readDetail = (agents: AgentsReader) => {
        const item = openId ? lib.detail(openId) : null;
        if (item) item.handoffs = agents.handoffsForItem(item.item.id);
        return item;
      };
      const loadNotes = (ctx: Ctx, open: ReturnType<typeof readDetail>) => {
        if (open && !ctx.articles?.has(open.item.id)) {
          ctx.notes = workNotes(shelf, s.actor, open.item.id);
          ctx.staleArticle = open.item.kind !== "link" && staleArticles(shelf, s.actor, [open.item.id]).has(open.item.id);
        }
      };
      // Only views without a secondary panel when closed. Home restores Lately via the full route.
      if (partial) {
        const agents = openId ? AgentsReader.forPanel(shelf, s.actor, common.now, lib, openId)
          : new AgentsReader(shelf, s.actor, common.now, lib);
        const open = readDetail(agents);
        if (!openId || open) {
          const boards = open || view.kind === "board" ? shelf.boardChoices(s.actor) : [];
          const panel: Ctx = {
            ...common,
            get rail() { return lib.rail(); },
            agents: open ? agents.handles().map(a => ({ ...a, waiting: 0 })) : [],
            articles: open && open.item.kind !== "link" ? articleViews(shelf, s.actor, [open.item.id]) : new Map(),
            pages: pagePreviews(shelf, open?.item.kind === "page" ? [open.item.id] : [], common.mediaBases),
          };
          loadNotes(panel, open);
          const body = panelPage(panel, view, boards, open);
          if (body) return html(c, body);
        }
      }
      // Only an eligible unfiltered owner start at `/` renders the Wiki Feed. Bare `?item=` stays off Wiki.
      if (view.kind === "home" && !openId && isOwnerActor(s.actor)) {
        return renderWikiWorkspace(c, s, { view: "feed", show: "all", includeArchives: false, offset: 0, isRoot: true });
      }
      const { ctx, agents, rail } = buildWorkspace(c, s, {
        lib,
        q: viewQ,
        status: common.status,
        preReadHandoffs: view.kind === "agents" || view.kind === "handoffs" || view.kind === "agent",
      });
      const handForm = (to?: string) => ({ to, items: agents.handable(), targets: agents.handTargets() });
      let shown: View = view;
      let main: Main;
      const homeMain = (): Main => ({ kind: "home", data: {
        suggestions: lib.suggestions(rail, ctx.now),
        newCovers: lib.covers("suggested"), keptCovers: lib.covers("kept"), lately: lib.trail(7, now(), "", 5),
        firstRun: firstRunInfo(c),
        digestFailures: digestFailuresOf(s.actor, lib),
        changes: lib.changes(rail.proposal, rail.boards),
        intake: intakeOf(s.actor, 7),
      } });
      try {
        switch (view.kind) {
          case "board": main = { kind: "board", view, data: lib.board(view) }; break;
          case "all": {
            const filters: Filters = {
              ...(view.itemKind ? { kind: view.itemKind } : {}),
              ...(HANDLE.test(view.saver) ? { savedBy: view.saver } : {}),
              ...(view.type ? { type: view.type as ItemType } : {}),
              ...(view.topic ? { topic: view.topic as Topic } : {}),
              ...(view.source ? { source: view.source.toLowerCase() } : {}),
            };
            const data = await lib.all(view, filters);
            const savers = [...new Set([shelf.ownerHandle, ...shelf.listKeys().filter((k) => !k.revokedAt && !k.scopes.every((x) => x === "shelf:enrich")).map((k) => k.handle)])].sort();
            const sources = [...new Set([...PLATFORMS, ...data.items.flatMap((i) => [i.classifiers?.source, ...i.savers.map((x) => x.source)]).filter((x): x is string => !!x)])].sort();
            // The type filter offers only the types something on the shelf has (and the one chosen), never an empty one.
            const held = new Set((shelf.db.prepare("SELECT DISTINCT cls_type t FROM items WHERE cls_type IS NOT NULL").all() as Array<{ t: string }>).map((r) => r.t));
            if (view.type) held.add(view.type);
            const types = (Object.keys(TYPE_NAMES) as ItemType[]).filter((t) => held.has(t));
            main = { kind: "all", view, data, extras: { savers, types, sources } };
            break;
          }
          case "projects": main = { kind: "projects", data: rail.projects }; break;
          case "project": main = { kind: "project", data: lib.project(view.project, rail.boards) }; break;
          case "trail": main = { kind: "trail", only: view.only, days: view.days, data: lib.trail(view.days, now(), view.only), intake: intakeOf(s.actor, view.days) }; break;
          case "janitor": main = { kind: "janitor", data: lib.janitor(view.archived, rail.proposal, rail.boards), archived: view.archived }; break;
          case "agents": main = { kind: "agents", team: agents.team(), handoffs: agents.recentHandoffs(), hand: view.hand ? handForm() : null }; break;
          case "handoffs": main = { kind: "handoffs", handoffs: agents.recentHandoffs(), more: view.more, hand: view.hand ? handForm() : null }; break;
          case "agent": {
            const a = ctx.agents.find((x) => x.handle === view.agent);
            if (!a) throw new ShelfError("not-found", "no such agent");
            main = { kind: "agent", data: agents.agent(a.handle, a.janitor), hand: view.hand ? handForm(a.handle) : null };
            break;
          }
          default: main = homeMain();
        }
      } catch (err) {
        if (!(err instanceof ShelfError) || err.code === "forbidden") throw err;
        // His words on the page; the store's own reason goes to the log.
        log({ kind: "shelf_page", op: "view", ok: false, reason: err.code, detail: err.message });
        notice = err.code === "not-found" ? (view.kind === "agent" ? "No agent by that handle has saved, been tagged or used anything." : "That board isn't on the shelf, or isn't one you can open.") : "Couldn't search with those filters. Clear them and try again.";
        if (view.kind === "all") main = { kind: "all", view, data: { items: [], total: 0, lives: new Map(), counts: { all: 0, new: 0, again: 0, unused: 0, done: 0 }, topics: [], projects: [] }, extras: { savers: [], types: [], sources: [] } };
        else { shown = { kind: "boards" }; ctx.q = { view: "boards" }; main = homeMain(); }
      }
      const open = readDetail(agents);
      if (openId && !open) notice ??= "That item isn't on the shelf, or isn't one you can open.";
      const cards = main.kind === "all" || main.kind === "board" ? main.data.items
        : main.kind === "agent" ? main.data.found
        : main.kind === "project" ? [...main.data.again, ...main.data.done, ...main.data.other]
        : main.kind === "home" ? main.data.keptCovers : [];
      const ids = [...new Set([...cards, ...(open ? [open.item] : [])].filter(i => i.kind !== "link").map(i => i.id))];
      const articles = new Map<string, ArticleView>();
      for (let i = 0; i < ids.length; i += 500) {
        for (const [id, article] of articleViews(shelf, s.actor, ids.slice(i, i + 500))) articles.set(id, article);
      }
      ctx.articles = articles;
      if (main.kind === "trail" && (main.only === "" || main.only === "save")) {
        ctx.intakeItems = lib.getMany((main.intake ?? []).filter(x => !x.undone && x.kind !== "idea").map(x => x.itemId));
      }
      const extraItems: ShelfItem[] = [
        ...[...(ctx.intakeItems?.values() ?? [])].filter((i): i is ShelfItem => !!i),
        ...rail.boards.flatMap((b) => b.covers),
        ...rail.projects.flatMap((p) => p.covers),
        ...(main.kind === "home" ? [...main.data.newCovers, ...main.data.lately.flatMap((e) => e.items)] : []),
        ...(main.kind === "project" ? main.data.works.flatMap((w) => w.items) : []),
        ...(main.kind === "trail" ? main.data.flatMap((e) => e.items) : []),
        ...(main.kind === "janitor" ? main.data.examples.flat() : []),
        ...(main.kind === "agents" || main.kind === "handoffs" ? main.handoffs.map((h) => h.item) : []),
        ...(main.kind === "agent" ? [...main.data.handedTo.map((h) => h.item), ...main.data.passedOn.map((h) => h.item), ...main.data.works.flatMap((w) => w.items), ...main.data.knows.map((k) => k.item)] : []),
      ];
      const pageIds = [...new Set([...cards, ...(open ? [open.item] : []), ...extraItems].filter((i) => i.kind === "page").map((i) => i.id))];
      ctx.pages = pagePreviews(shelf, pageIds, ctx.mediaBases);
      loadNotes(ctx, open);
      ctx.notice = notice;
      return html(c, libraryPage(ctx, shown, main, open));
    } catch (err) {
      if (err instanceof ShelfError && err.code === "forbidden") {
        // The key was revoked since sign-in: the session ends with it.
        endSession(c, s);
        return c.redirect(at("/signin"), 303);
      }
      throw err;
    }
  });

  // ---------------------------------------------------------------- a page (APP-72)

  app.get(at("/p/:id/frame"), (c) => {
    const s = sessionOf(c);
    // No sign-in HTML is ever served as an embeddable document.
    if (!s) return c.body(null, 401);
    const id = c.req.param("id") ?? "";
    if (!ULID.test(id)) return c.notFound();
    const bundle = shelf.pageBundle({ actor: s.actor, id });
    if (bundle === null) return c.notFound();
    c.header("content-security-policy", FRAME_CSP);
    c.header("x-content-type-options", "nosniff");
    c.header("referrer-policy", "no-referrer");
    c.header("cache-control", "no-store");
    return c.html(frameDocument(bundle));
  });

  app.get(at("/p/:id"), (c) => {
    const id = c.req.param("id") ?? "";
    const s = sessionOf(c);
    if (!s) return c.redirect(signinRedirect(c, ULID.test(id)), 303);
    const missing = () => html(c, reportPage({ base, now: now(), missing: true }), 404);
    if (!ULID.test(id)) return missing();
    let item: ShelfItem | null;
    try {
      item = shelf.get({ actor: s.actor, id });
    } catch (err) {
      if (err instanceof ShelfError && err.code === "forbidden") {
        endSession(c, s);
        return c.redirect(at("/signin"), 303);
      }
      throw err;
    }
    if (!item || item.kind !== "page") return missing();
    const record = shelf.getPage({ actor: s.actor, id });
    const figures = record?.doc?.type === "research" ? [...(record.doc.body.cover ? [record.doc.body.cover.image] : []), ...(record.doc.body.figures ?? []).map(f => f.image)]
      : record?.doc?.type === "concept" && record.doc.body.figure.image ? [record.doc.body.figure.image] : undefined;
    const images = (figures ?? item.images ?? []).map(imageSource).filter((x): x is string => !!x);
    const clip = record?.doc?.type === "concept" ? record.doc.body.figure.clip : undefined;
    const clipSource = typeof clip === "string" ? imageSource(clip) : null;
    security(c, cspWith(images, clipSource ? [clipSource] : []));
    const article = articleViews(shelf, s.actor, [id]).get(id);
    const notes = article ? [] : workNotes(shelf, s.actor, id);
    // An earlier write-up no longer matches the original: say so in one line, never show its words (APP-144).
    const stale = !article && staleArticles(shelf, s.actor, [id]).has(id);
    const q = c.req.query();
    const back = safeBack(q.back, base);
    if (record?.doc) {
      const research = record.doc.type === "research" ? (() => {
        const u = itemUses(shelf, s.actor, id);
        return { chosen: shelf.isPageReference({ actor: s.actor, id }), boards: (item.boards ?? []).map((b) => ({ id: b.id, name: b.name })), uses: u.uses ?? [], total: u.total ?? 0 };
      })() : undefined;
      const typed = typedPageContent(record, base, record.ticket ? ticketHref(deps.ticketUrl, record.ticket) : null, {
        csrf: s.csrf, back, said: Object.hasOwn(SAID, q.said ?? "") ? SAID[q.said as Said] : undefined,
        article, stale, notes, research, owner: shelf.ownerHandle, canPublish: isOwnerActor(s.actor), ticketHref: (t) => ticketHref(deps.ticketUrl, t),
      });
      return c.html(renderWorkspace(c, s, {
        title: `${typed.title} · Tabor shelf`,
        body: `<div class="typed-page">${typed.inner}</div>`,
        current: "none",
        railActive: "pages",
        bodyClass: "page-shelf page-typed",
        showKeys: false,
        extraHead: typed.extraHead,
        htmlAttrs: typed.htmlAttrs,
      }));
    }
    const report = reportContent({
      base, now: now(), item, article, stale, notes, owner: shelf.ownerHandle,
      ticketHref: item.ticket ? ticketHref(deps.ticketUrl, item.ticket) : null,
      back, canPublish: isOwnerActor(s.actor),
    });
    return c.html(renderWorkspace(c, s, {
      title: `${report.title} · Tabor shelf`,
      body: report.body,
      current: "none",
      railActive: "pages",
      bodyClass: "page-shelf page-report",
      showKeys: false,
    }));
  });

  // A research page on or off his shelf (APP-121): his explicit pick, never its visibility. Idempotent both ways; a form
  // always comes back to this page, with only its checked way back and a fixed line.
  app.post(at("/p/:id/reference"), pageLimit, async (c) => {
    const g = await guardWrite(c);
    if (g instanceof Response) return g;
    const id = c.req.param("id") ?? "";
    const action = g.fields.action;
    if (!ULID.test(id)) return c.json(errBody("invalid", "id: a page id"), 400);
    if (action !== "save" && action !== "remove") return c.json(errBody("invalid", "action: save or remove"), 400);
    const here = (said: Said) => {
      const u = new URL(at(`/p/${id}`), "http://x");
      const back = safeBack(g.fields.back, base);
      if (back !== at("/")) u.searchParams.set("back", back);
      u.searchParams.set("said", said);
      return u.pathname + u.search;
    };
    try {
      const r = shelf.setPageReference({ actor: g.s.actor, id, enabled: action === "save" });
      log({ kind: "shelf_page", op: "page-reference", key: g.s.actor.keyName, ok: true });
      return g.json ? c.json(r) : c.redirect(here(action === "save" ? "page-saved" : "page-removed"), 303);
    } catch (err) {
      log({ kind: "shelf_page", op: "page-reference", key: g.s.actor.keyName, ok: false, reason: err instanceof ShelfError ? err.code : "internal" });
      if (!g.json && err instanceof ShelfError) return c.redirect(here("reference-failed"), 303);
      return shelfError(c, err);
    }
  });

  // ---------------------------------------------------------------- wiki suggestion review (APP-227)

  app.post(at("/wiki/review"), pageLimit, async (c) => {
    const g = await guardWrite(c);
    if (g instanceof Response) return g;
    if (g.s.actor.handle !== shelf.ownerHandle || !g.s.actor.scopes.includes("shelf:owner")) {
      return c.json(errBody("forbidden", "only the owner can review wiki suggestions"), 403);
    }
    const { action, id } = g.fields;
    if (action !== "accept" && action !== "approve" && action !== "dismiss") {
      return c.json(errBody("invalid", "action: accept, approve or dismiss"), 400);
    }
    const targetBack = safeWikiBack(g.fields.back, base);
    if (typeof id !== "string" || !id.trim() || id.length > 128) {
      return g.json ? c.json(errBody("invalid", "id: a suggestion id"), 400)
        : c.redirect(backWith(targetBack, base, "wiki-stale"), 303);
    }
    try {
      if (!reviewWikiSuggestion(shelf, g.s.actor, action, id)) {
        log({ kind: "shelf_page", op: `wiki-${action}`, key: g.s.actor.keyName, ok: false, reason: "stale" });
        return g.json ? c.json(errBody("conflict", SAID["wiki-stale"].text), 409)
          : c.redirect(backWith(targetBack, base, "wiki-stale"), 303);
      }
      log({ kind: "shelf_page", op: `wiki-${action}`, key: g.s.actor.keyName, ok: true });
      const said: Said = action === "dismiss" ? "wiki-dismissed" : "wiki-approved";
      return g.json ? c.json({ ok: true, action, id, status: SAID[said].text })
        : c.redirect(backWith(targetBack, base, said), 303);
    } catch (err) {
      log({ kind: "shelf_page", op: `wiki-${action}`, key: g.s.actor.keyName, ok: false, reason: err instanceof ShelfError ? err.code : "internal" });
      if (err instanceof ShelfError && (err.code === "invalid" || err.code === "conflict" || err.code === "not-found")) {
        return g.json ? c.json(errBody("conflict", SAID["wiki-stale"].text), 409)
          : c.redirect(backWith(targetBack, base, "wiki-stale"), 303);
      }
      if (!g.json) return c.redirect(backWith(targetBack, base, "wiki-failed"), 303);
      return c.json(errBody("internal", SAID["wiki-failed"].text), 500);
    }
  });

  // ---------------------------------------------------------------- automated saves (APP-140)

  // Undo one automated save from the Trail's change report: owner only, the store's undoIntake. It takes back the add and
  // never deletes an original. A change already undone or gone answers {changed: false}; a form says so in a fixed line.
  app.post(at("/intake/undo"), pageLimit, async (c) => {
    const g = await guardWrite(c);
    if (g instanceof Response) return g;
    const { id } = g.fields;
    if (typeof id !== "string" || !ULID.test(id)) return g.json ? c.json(errBody("invalid", "id: a change id"), 400) : c.redirect(backWith(g.fields.back, base, "intake-stale"), 303);
    if (g.s.actor.handle !== shelf.ownerHandle) return c.json(errBody("forbidden", "only the owner can undo an automated save"), 403);
    return written(c, g, "intake-undo", () => {
      try {
        return { id, changed: shelf.undoIntake(g.s.actor, id).changed };
      } catch (err) {
        // Gone or moved on since the page was drawn: stale, not a failure.
        if (err instanceof ShelfError && (err.code === "not-found" || err.code === "conflict")) return { id, changed: false };
        throw err;
      }
    }, { fragment: (r) => r.changed ? "#ic-" + id : "", ok: (r) => (r.changed ? "intake-undone" : "intake-stale"), failed: "failed" });
  });

  // ---------------------------------------------------------------- review, undo, visibility

  app.post(at("/review"), pageLimit, async (c) => {
    const g = await guardWrite(c);
    if (g instanceof Response) return g;
    const { ids, action } = g.fields;
    if (action !== "keep" && action !== "toss") return c.json(errBody("invalid", "action: keep or toss"), 400);
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > REVIEW_MAX) return c.json(errBody("invalid", `ids: 1 to ${REVIEW_MAX}`), 400);
    if (!ids.every((id) => typeof id === "string" && ULID.test(id)) || new Set(ids).size !== ids.length) return c.json(errBody("invalid", "ids: distinct item ids"), 400);
    const r = pending.add(g.s, ids as string[], action);
    if (!g.json) {
      const gone = (ids as string[]).some((id) => !shelf.db.prepare("SELECT 1 FROM items WHERE id = ?").get(id));
      pending.flushSession(g.s);
      return c.redirect(gone ? backWith(g.fields.back, base, "review-gone") : safeBack(g.fields.back, base), 303);
    }
    return c.json({ token: r.token, ids, action, undoMs: r.undoMs });
  });

  app.post(at("/review/undo"), pageLimit, async (c) => {
    const g = await guardWrite(c);
    if (g instanceof Response) return g;
    const token = g.fields.token;
    if (typeof token !== "string" || !pending.undo(g.s, token)) {
      log({ kind: "shelf_page", op: "review-undo", key: g.s.actor.keyName, ok: false, reason: "too-late" });
      return c.json(errBody("too-late", "that review already reached the shelf"), 409);
    }
    log({ kind: "shelf_page", op: "review-undo", key: g.s.actor.keyName, ok: true });
    return c.json({ undone: true });
  });

  app.post(at("/visibility"), pageLimit, async (c) => {
    const g = await guardWrite(c);
    if (g instanceof Response) return g;
    const { id, visibility } = g.fields;
    if (typeof id !== "string" || !ULID.test(id)) return c.json(errBody("invalid", "id: an item id"), 400);
    return written(c, g, "visibility", () => {
      const r = shelf.setVisibility({ actor: g.s.actor, id, visibility: visibility as "shared" | "private" });
      return { id, visibility: r.item.visibility, changed: r.changed };
    }, { failed: "visibility-failed" });
  });

  // ---------------------------------------------------------------- an item's life and its boards (the library)

  /** Runs one write: logs it, then JSON gets the store's answer and a form goes back, with `says.ok`'s line when there
   *  is one. A form the store refuses goes back too, with the line for its code (`says.no`) or `says.failed`, so the page
   *  says so in his words; the store's reason goes only to the log. */
  const written = <R extends object>(c: Context, g: { s: Session; json: boolean; fields: Record<string, unknown> }, op: string, run: () => R,
    says: { fragment?: (r: R) => string; ok?: (r: R) => Said; no?: Partial<Record<string, Said>>; failed: Said }) => {
    try {
      const r = run();
      log({ kind: "shelf_page", op, key: g.s.actor.keyName, ok: true });
      if (!g.json) return c.redirect(says.ok ? backWith(g.fields.back, base, says.ok(r)) + (says.fragment?.(r) ?? "") : safeBack(g.fields.back, base), 303);
      return c.json(r);
    } catch (err) {
      log({ kind: "shelf_page", op, key: g.s.actor.keyName, ok: false, reason: err instanceof ShelfError ? err.code : "internal" });
      if (!g.json && err instanceof ShelfError) return c.redirect(backWith(g.fields.back, base, says.no?.[err.code] ?? says.failed), 303);
      return shelfError(c, err);
    }
  };

  app.post(at("/life"), pageLimit, async (c) => {
    const g = await guardWrite(c);
    if (g instanceof Response) return g;
    const { id, life } = g.fields;
    if (typeof id !== "string" || !ULID.test(id)) return c.json(errBody("invalid", "id: an item id"), 400);
    if (life !== "one-off" && life !== "resource" && life !== "derived") return c.json(errBody("invalid", "life: one-off, resource or derived"), 400);
    return written(c, g, "life", () => setItemLife(shelf, g.s.actor, id, life, () => new Date(now())), { failed: "life-failed" });
  });

  for (const op of ["file", "unfile"] as const) {
    app.post(at(`/${op}`), pageLimit, async (c) => {
      const g = await guardWrite(c);
      if (g instanceof Response) return g;
      const { id, board } = g.fields;
      if (typeof id !== "string" || !ULID.test(id)) return c.json(errBody("invalid", "id: an item id"), 400);
      if (typeof board !== "string" || !ULID.test(board)) return c.json(errBody("invalid", "board: a board id"), 400);
      return written(c, g, op, () => {
        const r = (op === "file" ? shelf.fileItems : shelf.unfileItems).call(shelf, { actor: g.s.actor, board, itemIds: [id] });
        // A form gets the same answer the script gives: a skip other than "already there" is a refusal.
        if (!g.json && r.skipped.some((k) => k.reason !== (op === "file" ? "already-filed" : "not-filed"))) throw new ShelfError("invalid", "skipped");
        return r;
      }, { failed: `${op}-failed` });
    });
  }

  // ---------------------------------------------------------------- board set proposals (spec part 10)

  app.post(at("/proposal"), pageLimit, async (c) => {
    const g = await guardWrite(c);
    if (g instanceof Response) return g;
    const { id, decision } = g.fields;
    if (typeof id !== "string" || !ULID.test(id)) return c.json(errBody("invalid", "id: a proposal id"), 400);
    if (decision !== "approve" && decision !== "reject") return c.json(errBody("invalid", "decision: approve or reject"), 400);
    try {
      const r = decision === "approve" ? shelf.approveProposal({ actor: g.s.actor, id }) : { ...shelf.rejectProposal({ actor: g.s.actor, id }), boards: undefined, archived: undefined };
      log({ kind: "shelf_page", op: `proposal-${decision}`, key: g.s.actor.keyName, ok: true });
      if (!g.json) return c.redirect(safeBack(g.fields.back, base), 303);
      return c.json({ id, state: r.proposal.state, ...(r.boards ? { boards: r.boards.length, archived: r.archived } : {}) });
    } catch (err) {
      log({ kind: "shelf_page", op: `proposal-${decision}`, key: g.s.actor.keyName, ok: false, reason: err instanceof ShelfError ? err.code : "internal" });
      // A set that moved on (superseded, or decided in another tab): the form goes back to the page, which shows the newest.
      if (!g.json && err instanceof ShelfError && (err.code === "conflict" || err.code === "not-found")) {
        const back = new URL(safeBack(g.fields.back, base), "http://x");
        back.searchParams.set("proposal", "stale");
        return c.redirect(back.pathname + back.search, 303);
      }
      return shelfError(c, err);
    }
  });

  // ---------------------------------------------------------------- handoffs (spec part 17)

  /** The ids and handle of a hand or a take back: 1 to 20 item ids, and a handle that isn't his own. A hand goes only
   *  to an agent the shelf already knows, never the janitor (`targets`); a take back may name any handle. */
  const handArgs = (f: Record<string, unknown>, targets?: readonly string[]): { ids: string[]; handle: string } | { said: Said; message: string } => {
    const ids = f.ids === undefined ? [] : Array.isArray(f.ids) ? f.ids : [f.ids];
    if (!ids.length) return { said: "pick-items", message: SAID["pick-items"].text };
    if (ids.length > HAND_MAX || !ids.every((id) => typeof id === "string" && ULID.test(id)) || new Set(ids).size !== ids.length) return { said: "pick-items", message: `Pick 1 to ${HAND_MAX} items to hand on.` };
    if (f.handle === undefined || f.handle === "") return { said: "pick-agent", message: SAID["pick-agent"].text };
    if (typeof f.handle !== "string" || !HANDLE.test(f.handle) || f.handle === shelf.ownerHandle || (targets && !targets.includes(f.handle))) {
      return { said: "not-agent", message: SAID["not-agent"].text };
    }
    return { ids: ids as string[], handle: f.handle };
  };
  /** A handoff's mention waits out the undo window, so a take back before it is sent sends nothing. */
  const handKey = (id: string, handle: string) => `hand:${id}:${handle}`;

  /** A hand or take back's session and arguments, or the refusal: JSON for the script, a 303 back with a line for a form. */
  const guardHand = async (c: Context, hand: boolean) => {
    const g = await guardWrite(c);
    if (g instanceof Response) return g;
    const a = handArgs(g.fields, hand ? new AgentsReader(shelf, g.s.actor, now(), new Library(shelf, g.s.actor)).handTargets() : undefined);
    if ("said" in a) return g.json ? c.json(errBody("invalid", a.message), 400) : c.redirect(backWith(g.fields.back, base, a.said), 303);
    return { g, a };
  };

  app.post(at("/hand"), pageLimit, async (c) => {
    const h = await guardHand(c, true);
    if (h instanceof Response) return h;
    const { g, a } = h;
    const note = typeof g.fields.note === "string" && g.fields.note.trim() ? g.fields.note.trim() : undefined;
    const undoMs = deps.undoMs ?? UNDO_MS;
    return written(c, g, "hand", () => {
      // Private stays private: an agent can't read a private or tossed item, so it can't be handed one.
      for (const id of a.ids) {
        const item = shelf.get({ actor: g.s.actor, id });
        if (!item) throw new ShelfError("not-found", "Couldn't find that item.");
        if (item.visibility !== "shared" || item.state === "tossed" || item.kind === "page") throw new ShelfError("invalid", SAID["cant-read"].text);
      }
      const handed = a.ids.map((id) => {
        const r = shelf.tag({ actor: g.s.actor, id, handles: [a.handle], ...(note ? { note } : {}) });
        if (r.added.length && deps.mentions) {
          deps.mentions.queue({ itemId: id, itemTitle: r.item.title, handles: r.added, taggedBy: g.s.actor.handle, note, idemKey: `${handKey(id, a.handle)}:${now()}`, notBefore: now() + undoMs + 1000 });
        }
        // When this tag was made, so an undo takes back this handoff and never an older one of the same item.
        const tagAt = (shelf.db.prepare("SELECT g.at FROM tags g JOIN items i ON i.seq = g.item_seq WHERE i.id = ? AND g.by = ? AND g.handle = ?").get(id, g.s.actor.handle, a.handle) as { at?: string } | undefined)?.at;
        return { id, added: r.added.length > 0, ...(r.added.length && tagAt ? { at: tagAt } : {}) };
      });
      return { handle: a.handle, handed, undoMs };
    }, { ok: (r) => (r.handed.some((x) => x.added) ? "handed" : "already-handed"), no: { "not-found": "item-gone", invalid: "cant-read" }, failed: "failed" });
  });

  app.post(at("/hand/back"), pageLimit, async (c) => {
    const h = await guardHand(c, false);
    if (h instanceof Response) return h;
    const { g, a } = h;
    return written(c, g, "take-back", () => ({
      handle: a.handle,
      takenBack: a.ids.map((id, i) => {
        const ats = Array.isArray(g.fields.at) ? g.fields.at : g.fields.at === undefined ? [] : [g.fields.at];
        const at = typeof ats[i] === "string" && ats[i] ? (ats[i] as string) : undefined;
        const r = shelf.takeBack({ actor: g.s.actor, id, handle: a.handle, ...(at ? { at } : {}) });
        if (!r.removed) return { id, removed: false };
        // Its mention is dropped if it hasn't gone out; one already sent (or going out now) can't be unsent.
        deps.mentions?.cancel?.(handKey(id, a.handle));
        return { id, removed: true, told: deps.mentions?.told?.(handKey(id, a.handle)) ?? false };
      }),
    }), {
      ok: (r) => (!r.takenBack.some((x) => x.removed) ? "no-handoff" : r.takenBack.some((x) => x.told) ? "already-told" : "taken-back"),
      no: { "not-found": "no-handoff", conflict: "picked-up" }, failed: "failed",
    });
  });

  app.post(at("/pickup"), pageLimit, async (c) => {
    const g = await guardWrite(c);
    if (g instanceof Response) return g;
    const { id } = g.fields;
    if (typeof id !== "string" || !ULID.test(id)) return g.json ? c.json(errBody("invalid", SAID["no-handoff"].text), 400) : c.redirect(backWith(g.fields.back, base, "no-handoff"), 303);
    return written(c, g, "pickup", () => {
      const r = shelf.pickUp({ actor: g.s.actor, id, via: "owner" });
      if (!r) throw new ShelfError("not-found", SAID["no-handoff"].text);
      return r;
    }, { ok: (r) => (r.pickedUp ? "read" : "no-handoff"), no: { "not-found": "no-handoff" }, failed: "failed" });
  });

  app.post(at("/pickup/undo"), pageLimit, async (c) => {
    const g = await guardWrite(c);
    if (g instanceof Response) return g;
    const { id, at: when } = g.fields;
    if (typeof id !== "string" || !ULID.test(id) || typeof when !== "string" || when.length > 40) return c.json(errBody("invalid", SAID["no-handoff"].text), 400);
    return written(c, g, "pickup-undo", () => ({ id, ...shelf.undoPickUp({ actor: g.s.actor, id, at: when }) }), { failed: "failed" });
  });

  /** For SIGTERM: commits every review still waiting (and any made after) and stops the sweep. Answers how many. */
  const shutdown = () => {
    if (sweeper) clearInterval(sweeper);
    return pending.shutdown();
  };

  return Object.assign(app, { pending, sessions, shutdown, guard: guardWrite, headers: security, workspace: renderWorkspace });
}
