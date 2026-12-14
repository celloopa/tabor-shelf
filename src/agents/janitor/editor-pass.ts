// The janitor's article pass (APP-131): walks the shelf's queue of originals that have no current article
// (`shelf_article_queue`), drafts each with the editor (editor.ts: `eligible`, then `edit`) and saves it against the
// revision it read (`shelf_article_save`). An original the editor judges not to be research is remembered by id and
// revision only, so it isn't offered to the model again until it changes; a failed one waits a day, so neither a
// non-study nor a failure is retried every pass, and the cursor moves past both so they never block the rest.
// Nothing here prints saved words, drafts or raw errors: lines carry ids, counts and short error codes only.
import { readFileSync } from "node:fs";
import { proseVoice } from "../../store/voice.ts";
import { writePrivateState, type StateFs } from "./state.ts";
import type { ArticleSource } from "../../server/articles.ts";
import { edit, eligible, type Editor } from "./editor.ts";
import type { CallTool } from "./shelf.ts";

const ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const REVISION = /^[0-9a-f]{64}$/;
const KINDS = new Set(["research", "report", "idea"]);
/** shelf_article_queue takes a limit of 1 to 10. */
export const QUEUE_PAGE = 10;
/** A failed original (draft refused, save refused) is offered again after a day, or at once when it changes. */
const FAIL_RETRY_MS = 24 * 60 * 60 * 1000;
/** The state file never grows past this many remembered ids per list. */
const MAX_ENTRIES = 5000;
/** Shelf errors that say the shelf itself, not this original, is the trouble: the pass stops instead of moving on. */
const STOP_CODES = new Set(["network", "unauthorized", "rate-limited", "http", "bad-answer"]);

interface Failed {
  revision: string;
  at: string;
}

export interface EditState {
  version: 1;
  /** Originals the editor judged not research: id to the revision it read. */
  skipped: Record<string, string>;
  /** Originals whose draft or save failed: id to the revision and when. */
  failed: Record<string, Failed>;
  /** Where the loop's hook picks up next time; null starts at the head of the queue. */
  cursor: string | null;
}

export const emptyEditState = (): EditState => ({ version: 1, skipped: {}, failed: {}, cursor: null });

/** Reads the editor's state; a missing file is empty, and an unreadable one is empty with a warning (no path text from the file). */
export function loadEditState(path: string, read: (p: string) => string = (p) => readFileSync(p, "utf8")): { state: EditState; warning?: string } {
  let raw: string;
  try {
    raw = read(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return { state: emptyEditState() };
    return { state: emptyEditState(), warning: "can't read the editor state; starting empty" };
  }
  try {
    const v = JSON.parse(raw);
    if (v?.version !== 1 || typeof v.skipped !== "object" || v.skipped === null) throw new Error("shape");
    const state = emptyEditState();
    for (const [id, rev] of Object.entries(v.skipped as Record<string, unknown>)) {
      if (ULID.test(id) && typeof rev === "string" && REVISION.test(rev)) state.skipped[id] = rev;
    }
    for (const [id, f] of Object.entries((v.failed ?? {}) as Record<string, any>)) {
      if (ULID.test(id) && typeof f?.revision === "string" && REVISION.test(f.revision) && typeof f.at === "string" && !Number.isNaN(Date.parse(f.at))) {
        state.failed[id] = { revision: f.revision, at: f.at };
      }
    }
    if (typeof v.cursor === "string" && ULID.test(v.cursor)) state.cursor = v.cursor;
    return { state };
  } catch {
    return { state: emptyEditState(), warning: "the editor state isn't valid; starting empty" };
  }
}

const keepLast = <T>(r: Record<string, T>): Record<string, T> => {
  const entries = Object.entries(r);
  return entries.length > MAX_ENTRIES ? Object.fromEntries(entries.slice(-MAX_ENTRIES)) : r;
};

/** Writes the whole state to a temp file beside it (mode 600), then renames it over the old one. */
function saveEditState(path: string, state: EditState, fs?: StateFs): void {
  writePrivateState(path, { version: 1, skipped: keepLast(state.skipped), failed: keepLast(state.failed), cursor: state.cursor }, fs);
}

/** One queue entry as an ArticleSource, rebuilt from checked fields only; null when it isn't one. */
export function toSource(v: any): ArticleSource | null {
  if (!v || typeof v !== "object") return null;
  if (typeof v.id !== "string" || !ULID.test(v.id) || typeof v.revision !== "string" || !REVISION.test(v.revision)) return null;
  if (!KINDS.has(v.kind) || typeof v.title !== "string" || typeof v.text !== "string" || typeof v.by !== "string") return null;
  if (!Array.isArray(v.additions)) return null;
  const additions = [];
  for (const a of v.additions) {
    if (typeof a?.by !== "string" || typeof a.at !== "string" || typeof a.text !== "string") return null;
    if (a.work !== undefined && typeof a.work !== "string") return null;
    if (a.finding !== undefined || a.version !== undefined) {
      if (!a.work || !Number.isSafeInteger(a.finding) || a.finding < 0 || !Number.isSafeInteger(a.version) || a.version < 1) return null;
    }
    // Where an addition's finding is now: an index, or null when it changed, went or is ambiguous. Only with a finding.
    if (a.currentIndex !== undefined && (a.finding === undefined || (a.currentIndex !== null && (!Number.isSafeInteger(a.currentIndex) || a.currentIndex < 0)))) return null;
    additions.push({ by: a.by, at: a.at, text: a.text, ...(a.work ? { work: a.work } : {}),
      ...(a.finding !== undefined ? { finding: a.finding, version: a.version, currentIndex: a.currentIndex ?? null } : {}) });
  }
  return { id: v.id, kind: v.kind, revision: v.revision, title: v.title, text: v.text, by: v.by, additions };
}

/** A short, fixed-alphabet error code for a line out: never the error's message. */
export function errorCode(e: unknown): string {
  const code = (e as { code?: unknown })?.code;
  return typeof code === "string" && /^[a-z][a-z0-9_-]{0,39}$/.test(code) ? code : "error";
}

export interface EditStats {
  /** Queue entries read. */
  scanned: number;
  /** Model calls including one possible voice repair (dry run counts candidates only). */
  generated: number;
  saved: number;
  /** Saved, and the shelf already had that edition. */
  unchanged: number;
  /** Judged not research: by eligible() before any model call, or by the model. */
  notResearch: number;
  /** Already judged not research at this revision, or failed within the last day: passed over without a call. */
  known: number;
  failed: number;
  /** Queue entries that weren't a well-formed source. */
  invalid: number;
  /** True when the pass read to the end of the queue. */
  reachedEnd: boolean;
  /** The shelf error code that stopped the pass early, if any. */
  stopped?: string;
}

export interface EditPassOptions {
  call: CallTool;
  preferences?: import("../../generated/types.ts").AgentSettings["editor"];
  generate: Editor;
  statePath: string;
  dryRun: boolean;
  /** Maximum model calls per pass including voice repairs. */
  maxGenerations: number;
  /** At most this many queue pages are read in one pass. */
  maxPages: number;
  /** Start where the last hook pass stopped (and remember where this one stops); otherwise from the head. */
  useCursor: boolean;
  /** Offer failed originals again at once (the manual backfill), instead of after a day. */
  retryFailed: boolean;
  out: (line: string) => void;
  now?: () => Date;
  fs?: StateFs;
  read?: (p: string) => string;
}

/**
 * One pass over the article queue. A dry run reads the queue and the state, calls neither the model nor
 * shelf_article_save, and writes nothing: it counts what it would draft.
 */
export async function editPass(o: EditPassOptions): Promise<EditStats> {
  const now = o.now ?? (() => new Date());
  const loaded = loadEditState(o.statePath, o.read);
  if (loaded.warning) o.out(loaded.warning);
  const state: EditState = { version: 1, skipped: { ...loaded.state.skipped }, failed: { ...loaded.state.failed }, cursor: loaded.state.cursor };
  const stats: EditStats = { scanned: 0, generated: 0, saved: 0, unchanged: 0, notResearch: 0, known: 0, failed: 0, invalid: 0, reachedEnd: false };
  const startedAtHead = !o.useCursor || state.cursor === null;
  let after: string | undefined = o.useCursor ? (state.cursor ?? undefined) : undefined;
  const seen = new Set<string>();
  const fail = (id: string, revision: string) => {
    stats.failed++;
    delete state.failed[id]; // re-insert at the end, so the cap drops the oldest
    state.failed[id] = { revision, at: now().toISOString() };
  };
  const skip = (id: string, revision: string) => {
    stats.notResearch++;
    delete state.skipped[id];
    state.skipped[id] = revision;
    delete state.failed[id];
  };

  try {
    pages: for (let page = 0; page < o.maxPages; page++) {
      if (stats.generated >= o.maxGenerations) break;
      const from = after;
      const res = await o.call("shelf_article_queue", { limit: QUEUE_PAGE, ...(after ? { after } : {}) });
      if (!res || !Array.isArray(res.items)) throw Object.assign(new Error("bad queue answer"), { code: "bad-answer" });
      for (const item of res.items.slice(0, QUEUE_PAGE)) {
        if (stats.generated >= o.maxGenerations) break pages;
        stats.scanned++;
        const src = toSource(item);
        if (!src) {
          stats.invalid++;
          if (typeof item?.id === "string" && ULID.test(item.id)) after = item.id;
          continue;
        }
        after = src.id;
        seen.add(src.id);
        if (state.skipped[src.id] === src.revision) {
          stats.known++;
          continue;
        }
        const f = state.failed[src.id];
        if (f && f.revision === src.revision && !o.retryFailed && now().getTime() - Date.parse(f.at) < FAIL_RETRY_MS) {
          stats.known++;
          continue;
        }
        if (!eligible(src)) {
          skip(src.id, src.revision);
          continue;
        }
        stats.generated++;
        if (o.dryRun) {
          o.out(`  ${src.id}  would draft`);
          continue;
        }
        let draft;
        try {
          draft = await edit(src, o.generate, o.preferences);
          if (draft) {
            const issue = proseVoice(draft.title, draft.markdown, draft.summary, draft.changes);
            if (issue && stats.generated < o.maxGenerations) {
              stats.generated++;
              draft = await edit(src, input => o.generate({ ...input,
                prompt: `A previous draft failed this check. ${issue} Rewrite from the original below.\n${input.prompt}` }), o.preferences);
            }
            if (issue && (!draft || proseVoice(draft.title, draft.markdown, draft.summary, draft.changes))) {
              fail(src.id, src.revision);
              o.out(`  ${src.id}  voice check failed`);
              continue;
            }
          }
        } catch {
          fail(src.id, src.revision);
          o.out(`  ${src.id}  draft failed`);
          continue;
        }
        if (draft === null) {
          skip(src.id, src.revision);
          o.out(`  ${src.id}  not research`);
          continue;
        }
        try {
          const saved = await o.call("shelf_article_save", { id: src.id, revision: src.revision, ...draft });
          if (saved?.changed === false) stats.unchanged++;
          else stats.saved++;
          delete state.failed[src.id];
          delete state.skipped[src.id];
          o.out(`  ${src.id}  ${saved?.changed === false ? "unchanged" : "saved"}`);
        } catch (e) {
          const code = errorCode(e);
          if (STOP_CODES.has(code)) {
            stats.stopped = code;
            o.out(`  ${src.id}  not saved (${code}); stopping this pass`);
            break pages;
          }
          fail(src.id, src.revision);
          o.out(`  ${src.id}  not saved (${code})`);
        }
      }
      const next = typeof res.next === "string" && ULID.test(res.next) ? res.next : undefined;
      // No next page, or a next that doesn't move: the end of the queue (never a busy loop on one page).
      if (!next || next === from) {
        stats.reachedEnd = true;
        after = undefined;
        break;
      }
      after = next;
    }
    if (stats.reachedEnd && startedAtHead && !stats.stopped) {
      // A whole read from the head: forget originals the queue no longer holds (given an article, or gone).
      for (const id of Object.keys(state.skipped)) if (!seen.has(id)) delete state.skipped[id];
      for (const id of Object.keys(state.failed)) if (!seen.has(id)) delete state.failed[id];
    }
    if (o.useCursor) state.cursor = stats.reachedEnd ? null : (after ?? null);
  } finally {
    if (!o.dryRun && JSON.stringify(state) !== JSON.stringify(loaded.state)) saveEditState(o.statePath, state, o.fs);
  }
  return stats;
}
