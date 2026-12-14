// Local cross-platform offer history and verified shared-source checks.
// Offer history and candidate points stay local; only the parent topic query reaches the shelf.
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { BANNER, run, type Io } from "./shelf.ts";
import type { ShelfItem, ShelfSearchResult, ShelfGetResult, ShelfUsesResult } from "../src/generated/types.ts";
import { clean } from "../src/agents/janitor/shelf.ts";

// A chosen study stays private in storage. Its explicit reference is the grant.
function eligible(item: ShelfItem) {
  return item.state === "kept" && (item.kind === "page" ? Boolean(item.reference) : item.visibility === "shared");
}

const outputOptions = {
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

export const DEFAULT_HISTORY_REL = ".local/share/tabor-shelf/offer-history.jsonl";
export const MAX_HISTORY_BYTES = 256 * 1024;
export const MAX_SCAN_ENTRIES = 500;
export const MAX_RECENT_LIMIT = 50;
export const DEFAULT_RECENT_LIMIT = 20;
export const DEFAULT_WINDOW_DAYS = 30;
export const MAX_WINDOW_DAYS = 365;
export const MAX_SEARCH_HITS = 15;
export const MAX_VERIFY_SOURCES = 3;
export const MAX_LINE_BYTES = 4096;

const DAY_MS = 24 * 60 * 60 * 1000;
const STALE_LOCK_MS = 30_000;
const LOCK_ATTEMPTS = 25;
const LOCK_WAIT_MS = 25;
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

export const OFFER_STATUSES = ["offered", "drafted", "declined", "published"] as const;
export type OfferStatus = (typeof OFFER_STATUSES)[number];

export interface OfferEntry {
  v: 1;
  at: string;
  by: string;
  platform: string;
  status: OfferStatus;
  point: string;
  topic?: string;
  work?: string;
  sources?: string[];
}

interface ParsedOffer {
  lineNo: number;
  legacy: boolean;
  point: string;
  at?: string;
  atMs?: number;
  by?: string;
  platform?: string;
  status?: OfferStatus;
  topic?: string;
  work?: string;
  sources?: string[];
}

export interface HistoryRead {
  content: string;
  truncated: boolean;
}

export interface AnglesIo extends Io {
  now?: () => Date;
  readHistory?: (path: string, maxBytes: number) => HistoryRead | null;
  appendHistory?: (path: string, line: string, isDuplicate: (existing: string) => boolean) => "added" | "duplicate";
}

export class AnglesError extends Error {}

export const HELP = `angles: check a candidate point against local offer history and verified shared shelf sources.

  angles check --q <topic> --point <claim> [--history <file>] [--days N] [--limit N] [--allow-empty] [--json]
  angles record --point <claim> --platform <name> [--by <handle>] [--topic <topic>] [--status offered|drafted|declined|published] [--work <ref>] [--sources id1,id2] [--at ISO] [--history <file>] [--json]
  angles recent [--history <file>] [--days N] [--limit N] [--platform <name>] [--by <handle>] [--status <status>] [--json]

Legacy form (same as check):
  angles --q <topic> --point <claim> --history <file>

Env:
  TABOR_ANGLES_HISTORY   shared local history file (default ~/${DEFAULT_HISTORY_REL})
  TABOR_SHELF_URL, TABOR_SHELF_KEY_FILE, TABOR_SHELF_AS   used by the shelf CLI`;

const STOPWORDS = new Set([
  "and", "the", "for", "our", "you", "your", "are", "this", "that", "these", "those",
  "with", "from", "how", "when", "what", "why", "who", "where", "into", "onto", "about",
  "over", "under", "than", "then", "them", "they", "their", "have", "has", "had", "been",
  "being", "will", "would", "should", "could", "can", "may", "might", "must", "just",
  "also", "only", "more", "most", "some", "such", "very", "too", "not", "but", "all",
  "any", "each", "every", "its", "was", "were", "does", "did", "done", "out", "off",
  "per", "via",
]);

const SECRET_PATTERN = /\btsk_[A-Za-z0-9_-]{8,}|\bsk-[A-Za-z0-9_-]{16,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bBearer\s+[A-Za-z0-9._-]{16,}/i;
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_SLUG = /^[a-z0-9][a-z0-9._-]{0,39}$/;

function stem(word: string): string {
  if (!/^[a-z]+$/.test(word)) return word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word;
  if (word.length <= 4) return word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word;
  let w = word;
  if (w.endsWith("ation") && w.length > 6) return w.slice(0, -3);
  if (w.endsWith("ies") && w.length > 4) return w.slice(0, -3) + "y";
  if (w.endsWith("ied") && w.length > 4) return w.slice(0, -3) + "y";
  if (w.endsWith("ing") && w.length > 5) {
    const base = w.slice(0, -3);
    return /([bcdfghjklmnpqrstvwxz])\1$/.test(base) ? base.slice(0, -1) : base;
  }
  if (w.endsWith("ed") && w.length > 4) {
    const base = w.slice(0, -2);
    return /([bcdfghjklmnpqrstvwxz])\1$/.test(base) ? base.slice(0, -1) : base;
  }
  if (w.endsWith("es") && w.length > 4) {
    w = (w.endsWith("ses") || w.endsWith("xes") || w.endsWith("zes") || w.endsWith("ches") || w.endsWith("shes"))
      ? w.slice(0, -2) : w.slice(0, -1);
  } else if (w.endsWith("s") && !w.endsWith("ss")) {
    w = w.slice(0, -1);
  }
  if (w.length >= 5 && /[bcdfghjklmnpqrstvwxz]e$/.test(w)) return w.slice(0, -1);
  return w;
}

export function words(text: string): Set<string> {
  const matches = text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const out = new Set<string>();
  for (const raw of matches) {
    if (raw.length <= 2 || STOPWORDS.has(raw)) continue;
    const s = stem(raw);
    if (s.length > 2 && !STOPWORDS.has(s)) out.add(s);
  }
  return out;
}

function overlapTerms(a: Set<string>, b: Set<string>): string[] {
  const out: string[] = [];
  for (const w of a) if (b.has(w)) out.push(w);
  return out;
}

function minus(a: Set<string>, excluded: Set<string>): Set<string> {
  const out = new Set<string>();
  for (const w of a) if (!excluded.has(w)) out.add(w);
  return out;
}

function assertNoSecret(value: string, label: string) {
  if (SECRET_PATTERN.test(value)) throw new AnglesError(`Refusing to record ${label} that looks like a key or token.`);
}

function parsePositiveInt(raw: string | undefined, name: string, fallback: number, min: number, max: number): number {
  if (raw === undefined) return fallback;
  if (!/^\d+$/.test(raw)) throw new AnglesError(`--${name} must be a whole number between ${min} and ${max}.`);
  const n = Number(raw);
  if (n < min || n > max) throw new AnglesError(`--${name} must be between ${min} and ${max}.`);
  return n;
}

function parseSlug(raw: string | undefined, name: string): string {
  const value = clean(raw ?? "", 40).toLowerCase();
  if (!value || !SAFE_SLUG.test(value)) throw new AnglesError(`--${name} must be 1-40 lowercase letters, digits, '.', '_' or '-'.`);
  assertNoSecret(value, `--${name}`);
  return value;
}

function parseSources(raw: string | string[] | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const list = (Array.isArray(raw) ? raw : [raw]).flatMap(s => s.split(",")).map(s => s.trim()).filter(Boolean);
  if (!list.length) return undefined;
  const unique = [...new Set(list)];
  if (unique.length > 10) throw new AnglesError("--sources accepts at most 10 item IDs.");
  for (const id of unique) {
    if (!SAFE_ID.test(id)) throw new AnglesError(`Invalid source ID in --sources: ${clean(id, 40)}`);
    assertNoSecret(id, "--sources");
  }
  return unique;
}

export function historyPath(explicit: string | undefined, env: Io["env"], home: string): string {
  if (explicit?.trim()) return explicit.trim();
  if (env.TABOR_ANGLES_HISTORY?.trim()) return env.TABOR_ANGLES_HISTORY.trim();
  return join(home, DEFAULT_HISTORY_REL);
}

function pauseMs(ms: number) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Reads at most maxBytes from the tail of a regular non-symlink local file. Returns null on ENOENT. */
export function safeReadHistory(path: string, maxBytes: number = MAX_HISTORY_BYTES): HistoryRead | null {
  let st;
  try {
    st = lstatSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw new AnglesError("Offer history file is not readable.");
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new AnglesError("Offer history path must be a regular file, not a symlink or directory.");
  }
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | NOFOLLOW);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") return null;
    if (code === "ELOOP") throw new AnglesError("Offer history path must not be a symlink.");
    throw new AnglesError("Offer history file is not readable.");
  }
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile()) throw new AnglesError("Offer history path must be a regular file.");
    if (fst.size === 0) return { content: "", truncated: false };
    const truncated = fst.size > maxBytes;
    const toRead = truncated ? maxBytes : fst.size;
    const offset = truncated ? fst.size - maxBytes : 0;
    const buf = Buffer.allocUnsafe(toRead);
    let read = 0;
    while (read < toRead) {
      const n = readSync(fd, buf, read, toRead - read, offset + read);
      if (n <= 0) break;
      read += n;
    }
    let text = buf.subarray(0, read).toString("utf8");
    if (truncated) {
      const nl = text.indexOf("\n");
      if (nl < 0) throw new AnglesError("Offer history contains an oversized line.");
      text = text.slice(nl + 1);
    }
    return { content: text, truncated };
  } finally {
    closeSync(fd);
  }
}

/** Safely appends one JSONL line to a private (0600) local history file using an exclusive sibling lockfile. */
export function safeAppendHistory(
  path: string,
  line: string,
  isDuplicate: (existing: string) => boolean,
): "added" | "duplicate" {
  if (Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES) throw new AnglesError("Offer record exceeds size limit.");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lockPath = `${path}.lock`;
  let acquired = false;
  for (let i = 0; i < LOCK_ATTEMPTS; i++) {
    try {
      const lockFd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NOFOLLOW, 0o600);
      try { writeSync(lockFd, `${process.pid}\n`); } finally { closeSync(lockFd); }
      acquired = true;
      break;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code;
      if (code === "ELOOP") throw new AnglesError("Offer history lock path must not be a symlink.");
      if (code !== "EEXIST") throw new AnglesError("Could not lock offer history file.");
      try {
        const lst = lstatSync(lockPath);
        if (lst.isSymbolicLink()) throw new AnglesError("Offer history lock path must not be a symlink.");
        if (lst.isFile() && Date.now() - lst.mtimeMs > STALE_LOCK_MS) {
          try { unlinkSync(lockPath); } catch { /* another writer cleared it */ }
          continue;
        }
      } catch (inner) {
        if (inner instanceof AnglesError) throw inner;
      }
      pauseMs(LOCK_WAIT_MS);
    }
  }
  if (!acquired) throw new AnglesError("Offer history is busy; retry shortly.");

  try {
    const existing = safeReadHistory(path, MAX_HISTORY_BYTES);
    if (existing && isDuplicate(existing.content)) return "duplicate";
    let fd: number;
    try {
      fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | NOFOLLOW, 0o600);
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === "ELOOP") {
        throw new AnglesError("Offer history path must not be a symlink.");
      }
      throw new AnglesError("Could not open offer history file for writing.");
    }
    try {
      const fst = fstatSync(fd);
      if (!fst.isFile()) throw new AnglesError("Offer history path must be a regular file.");
      try { fchmodSync(fd, 0o600); } catch { /* best effort on non-POSIX filesystems */ }
      const needsLead = existing !== null && existing.content.length > 0 && !existing.content.endsWith("\n");
      writeSync(fd, (needsLead ? "\n" : "") + line + "\n", null, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return "added";
  } finally {
    try { unlinkSync(lockPath); } catch { /* best effort */ }
  }
}

function readHistoryWithIo(io: AnglesIo, path: string): HistoryRead | null {
  if (io.readHistory) return io.readHistory(path, MAX_HISTORY_BYTES);
  let raw: string;
  try {
    raw = io.readFile(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw new AnglesError("Offer history file is not readable.");
  }
  const bytes = Buffer.byteLength(raw, "utf8");
  if (bytes <= MAX_HISTORY_BYTES) return { content: raw, truncated: false };
  const tail = Buffer.from(raw, "utf8").subarray(bytes - MAX_HISTORY_BYTES).toString("utf8");
  const nl = tail.indexOf("\n");
  if (nl < 0) throw new AnglesError("Offer history contains an oversized line.");
  return { content: tail.slice(nl + 1), truncated: true };
}

function parseHistory(content: string): { entries: ParsedOffer[]; capped: boolean } {
  const rawLines = content.split(/\r?\n/);
  const nonEmpty: Array<{ lineNo: number; text: string }> = [];
  rawLines.forEach((raw, idx) => {
    const trimmed = raw.trim();
    if (trimmed) nonEmpty.push({ lineNo: idx + 1, text: trimmed });
  });
  const capped = nonEmpty.length > MAX_SCAN_ENTRIES;
  const bounded = capped ? nonEmpty.slice(-MAX_SCAN_ENTRIES) : nonEmpty;
  const entries: ParsedOffer[] = [];
  for (const { lineNo, text } of bounded) {
    if (Buffer.byteLength(text, "utf8") > MAX_LINE_BYTES) {
      throw new AnglesError(`Offer history line ${lineNo} exceeds size limit.`);
    }
    if (text.startsWith("{")) {
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch {
        throw new AnglesError(`Offer history line ${lineNo} is not valid JSON.`);
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new AnglesError(`Offer history line ${lineNo} is malformed.`);
      }
      const rec = parsed as Record<string, unknown>;
      if (rec.v !== 1 || typeof rec.point !== "string" || !clean(rec.point, 280)) {
        throw new AnglesError(`Offer history line ${lineNo} is missing required fields.`);
      }
      if (typeof rec.at !== "string" || Number.isNaN(Date.parse(rec.at))) {
        throw new AnglesError(`Offer history line ${lineNo} has an invalid timestamp.`);
      }
      if (typeof rec.platform !== "string" || !SAFE_SLUG.test(rec.platform)) {
        throw new AnglesError(`Offer history line ${lineNo} has an invalid platform.`);
      }
      if (typeof rec.status !== "string" || !(OFFER_STATUSES as readonly string[]).includes(rec.status)) {
        throw new AnglesError(`Offer history line ${lineNo} has an invalid status.`);
      }
      const by = typeof rec.by === "string" && SAFE_SLUG.test(rec.by) ? rec.by : "unspecified";
      const entry: ParsedOffer = {
        lineNo,
        legacy: false,
        point: clean(rec.point, 280),
        at: new Date(Date.parse(rec.at)).toISOString(),
        atMs: Date.parse(rec.at),
        by,
        platform: rec.platform,
        status: rec.status as OfferStatus,
      };
      if (typeof rec.topic === "string" && clean(rec.topic, 120)) entry.topic = clean(rec.topic, 120);
      if (typeof rec.work === "string" && clean(rec.work, 80)) entry.work = clean(rec.work, 80);
      if (Array.isArray(rec.sources)) {
        const validIds = rec.sources.filter((s): s is string => typeof s === "string" && SAFE_ID.test(s)).slice(0, 10);
        if (validIds.length) entry.sources = validIds;
      }
      entries.push(entry);
    } else {
      entries.push({ lineNo, legacy: true, point: clean(text, 280) });
    }
  }
  return { entries, capped };
}

function inWindow(entry: ParsedOffer, nowMs: number, days: number): boolean {
  if (entry.legacy || entry.atMs === undefined) return true;
  const age = nowMs - entry.atMs;
  return age >= -5 * 60_000 && age <= days * DAY_MS;
}

function isSameOffer(existingContent: string, candidate: OfferEntry): boolean {
  const day = candidate.at.slice(0, 10);
  const { entries } = parseHistory(existingContent);
  const targetPoint = clean(candidate.point, 280).toLowerCase();
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    if (e.legacy || !e.at) continue;
    if (e.at.slice(0, 10) !== day) continue;
    if (
      e.platform === candidate.platform &&
      e.status === candidate.status &&
      e.by === candidate.by &&
      (e.work ?? "") === (candidate.work ?? "") &&
      e.point.toLowerCase() === targetPoint
    ) {
      return true;
    }
  }
  return false;
}

interface ClaimMatch {
  kind: "hold" | "caution";
  entry: ParsedOffer;
  matchedTerms: string[];
  score: number;
}

function evaluateClaimOverlap(
  candidateTerms: Set<string>,
  queryTerms: Set<string>,
  entry: ParsedOffer,
): ClaimMatch | null {
  const priorTerms = words(entry.point);
  if (!priorTerms.size) return null;
  const shared = overlapTerms(candidateTerms, priorTerms);
  if (shared.length < 2) return null;

  const topicTerms = new Set(queryTerms);
  if (entry.topic) for (const w of words(entry.topic)) topicTerms.add(w);

  const specificA = minus(candidateTerms, topicTerms);
  const specificB = minus(priorTerms, topicTerms);
  const specificShared = shared.filter(w => !topicTerms.has(w));

  // Two distinct claims sharing only parent-topic words are not a repeated claim.
  if (specificA.size >= 1 && specificB.size >= 1 && specificShared.length === 0) return null;

  const dice = (2 * shared.length) / (candidateTerms.size + priorTerms.size);
  const coversCandidate = shared.length >= Math.max(2, Math.ceil(0.75 * candidateTerms.size));
  const coversPrior = priorTerms.size >= 3 && shared.length >= Math.ceil(0.75 * priorTerms.size);
  const strongSymmetric = shared.length >= 3 && dice >= 0.65;
  const strongSpecific = specificA.size >= 2 && specificB.size >= 2 &&
    specificShared.length >= Math.max(2, Math.ceil(0.75 * Math.min(specificA.size, specificB.size)));

  if (coversCandidate || coversPrior || strongSymmetric || strongSpecific) {
    return { kind: "hold", entry, matchedTerms: shared, score: dice };
  }
  if (specificShared.length >= 2 && dice >= 0.45) {
    return { kind: "caution", entry, matchedTerms: shared, score: dice };
  }
  return null;
}

function describeOffer(e: ParsedOffer): string {
  if (e.legacy) return `recent offer ${e.lineNo}`;
  const date = e.at ? e.at.slice(0, 10) : "unknown-date";
  return `${e.platform}, ${e.status}, ${date}, by ${e.by}`;
}

function toPublicMatch(m: ClaimMatch) {
  return {
    line: m.entry.lineNo,
    legacy: m.entry.legacy,
    ...(m.entry.at ? { at: m.entry.at } : {}),
    ...(m.entry.platform ? { platform: m.entry.platform } : {}),
    ...(m.entry.status ? { status: m.entry.status } : {}),
    ...(m.entry.by ? { by: m.entry.by } : {}),
    point: m.entry.point,
    matchedTerms: m.matchedTerms,
  };
}

async function runRecord(args: string[], io: AnglesIo) {
  const S = { type: "string" } as const;
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      point: S,
      platform: S,
      by: S,
      topic: S,
      status: S,
      work: S,
      sources: { type: "string", multiple: true },
      at: S,
      history: S,
      ...outputOptions,
    },
  });
  if (values.help) { io.out(`${HELP}\n`); return; }
  if (positionals.length) throw new AnglesError("record takes flags only (see angles --help).");

  const point = clean(values.point ?? "", 280);
  if (!point || words(point).size < 2) {
    throw new AnglesError("--point needs a short claim with at least two meaningful words.");
  }
  assertNoSecret(point, "--point");

  const platform = parseSlug(values.platform, "platform");
  const rawStatus = (values.status ?? "offered").trim().toLowerCase();
  if (!(OFFER_STATUSES as readonly string[]).includes(rawStatus)) {
    throw new AnglesError(`--status must be one of: ${OFFER_STATUSES.join(", ")}.`);
  }
  const status = rawStatus as OfferStatus;

  const byRaw = values.by ?? io.env.TABOR_SHELF_AS ?? "unspecified";
  const by = parseSlug(byRaw, "by");

  const topic = values.topic ? clean(values.topic, 120) : undefined;
  if (topic) assertNoSecret(topic, "--topic");

  const work = values.work ? clean(values.work, 80) : undefined;
  if (work) assertNoSecret(work, "--work");

  const sources = parseSources(values.sources);

  let atIso: string;
  if (values.at !== undefined) {
    const parsed = Date.parse(values.at);
    if (Number.isNaN(parsed)) throw new AnglesError("--at must be a valid ISO-8601 timestamp.");
    atIso = new Date(parsed).toISOString();
  } else {
    atIso = (io.now?.() ?? new Date()).toISOString();
  }

  const entry: OfferEntry = {
    v: 1,
    at: atIso,
    by,
    platform,
    status,
    point,
    ...(topic ? { topic } : {}),
    ...(work ? { work } : {}),
    ...(sources ? { sources } : {}),
  };

  const target = historyPath(values.history, io.env, io.home);
  const append = io.appendHistory ?? safeAppendHistory;
  const outcome = append(target, JSON.stringify(entry), (existing) => isSameOffer(existing, entry));

  if (values.json) {
    io.out(JSON.stringify({ status: outcome === "added" ? "recorded" : "already_recorded", entry }) + "\n");
    return;
  }
  if (outcome === "duplicate") {
    io.out(`Already recorded local offer (${platform}, ${status}, by ${by}). Local history only.\n`);
  } else {
    io.out(`Recorded local offer (${platform}, ${status}, by ${by}). Local history only; not sent to shelf or published.\n`);
  }
}

async function runRecent(args: string[], io: AnglesIo) {
  const S = { type: "string" } as const;
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      history: S,
      days: S,
      limit: S,
      platform: S,
      by: S,
      status: S,
      ...outputOptions,
    },
  });
  if (values.help) { io.out(`${HELP}\n`); return; }
  if (positionals.length) throw new AnglesError("recent takes flags only (see angles --help).");

  const days = parsePositiveInt(values.days, "days", DEFAULT_WINDOW_DAYS, 1, MAX_WINDOW_DAYS);
  const limit = parsePositiveInt(values.limit, "limit", DEFAULT_RECENT_LIMIT, 1, MAX_RECENT_LIMIT);
  const platform = values.platform ? parseSlug(values.platform, "platform") : undefined;
  const by = values.by ? parseSlug(values.by, "by") : undefined;
  let status: OfferStatus | undefined;
  if (values.status !== undefined) {
    const s = values.status.trim().toLowerCase();
    if (!(OFFER_STATUSES as readonly string[]).includes(s)) {
      throw new AnglesError(`--status must be one of: ${OFFER_STATUSES.join(", ")}.`);
    }
    status = s as OfferStatus;
  }

  const target = historyPath(values.history, io.env, io.home);
  const read = readHistoryWithIo(io, target);
  const nowMs = (io.now?.() ?? new Date()).getTime();
  const parsed = read ? parseHistory(read.content) : { entries: [], capped: false };
  const filtered = parsed.entries
    .filter(e => inWindow(e, nowMs, days))
    .filter(e => !platform || e.platform === platform)
    .filter(e => !by || e.by === by)
    .filter(e => !status || e.status === status);

  const newestFirst = [...filtered].reverse();
  const shown = newestFirst.slice(0, limit);
  const truncated = !!(read?.truncated || parsed.capped);

  if (values.json) {
    io.out(JSON.stringify({
      windowDays: days,
      totalInWindow: filtered.length,
      shown: shown.length,
      truncated,
      offers: shown.map(e => ({
        ...(e.at ? { at: e.at } : {}),
        ...(e.platform ? { platform: e.platform } : {}),
        ...(e.status ? { status: e.status } : {}),
        ...(e.by ? { by: e.by } : {}),
        ...(e.topic ? { topic: e.topic } : {}),
        ...(e.work ? { work: e.work } : {}),
        ...(e.sources ? { sources: e.sources } : {}),
        point: e.point,
        legacy: e.legacy,
      })),
    }) + "\n");
    return;
  }

  io.out(`Recent local offers: ${shown.length} of ${filtered.length} in last ${days}d (local only; never sent to shelf)${truncated ? " [tail-bounded]" : ""}.\n`);
  for (const e of shown) {
    const meta = e.legacy
      ? `legacy line ${e.lineNo}`
      : [e.at?.slice(0, 10) ?? "", e.platform ?? "", e.status ?? "", e.by ?? ""].filter(Boolean).join("  ");
    const topicPart = e.topic ? `  [${e.topic}]` : "";
    const srcPart = e.sources?.length ? `  (sources: ${e.sources.join(",")})` : "";
    io.out(`  ${meta}${topicPart}  ${e.point}${srcPart}\n`);
  }
}

async function runCheck(args: string[], io: AnglesIo) {
  const S = { type: "string" } as const;
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: {
      q: S,
      point: S,
      history: S,
      days: S,
      limit: S,
      "allow-empty": { type: "boolean" },
      ...outputOptions,
    },
  });
  if (values.help) { io.out(`${HELP}\n`); return; }
  if (positionals.length) throw new AnglesError("check takes flags only (see angles --help).");

  const q = clean(values.q ?? "", 200);
  const point = clean(values.point ?? "", 280);
  if (!q || !point) throw new AnglesError("Missing inputs: supply --q <topic> and --point <short claim>.");

  const days = parsePositiveInt(values.days, "days", DEFAULT_WINDOW_DAYS, 1, MAX_WINDOW_DAYS);
  const limit = parsePositiveInt(values.limit, "limit", MAX_VERIFY_SOURCES, 1, MAX_VERIFY_SOURCES);

  const terms = words(point);
  const query = words(q);
  if (terms.size < 2 || !query.size) throw new AnglesError("Insufficient context: need a topic query and at least two meaningful claim words.");

  const target = historyPath(values.history, io.env, io.home);
  const read = readHistoryWithIo(io, target);
  if (read === null) {
    if (!values["allow-empty"]) {
      throw new AnglesError("Offer history not found; record an offer first or pass --allow-empty for a fresh history.");
    }
  }
  const parsed = read ? parseHistory(read.content) : { entries: [], capped: false };
  if (!parsed.entries.length && !values["allow-empty"]) {
    throw new AnglesError("Offer history is empty; record an offer first or pass --allow-empty for a fresh history.");
  }

  const nowMs = (io.now?.() ?? new Date()).getTime();
  const active = parsed.entries.filter(e => inWindow(e, nowMs, days));

  const holds: ClaimMatch[] = [];
  const cautions: ClaimMatch[] = [];
  for (let i = active.length - 1; i >= 0; i--) {
    const match = evaluateClaimOverlap(terms, query, active[i]!);
    if (!match) continue;
    if (match.kind === "hold") holds.push(match);
    else cautions.push(match);
  }

  if (holds.length) {
    holds.sort((a, b) => b.score - a.score);
    const top = holds.slice(0, 3);
    if (values.json) {
      io.out(JSON.stringify({
        decision: "hold",
        reason: "repeat",
        shelfQueried: false,
        matches: top.map(toPublicMatch),
      }) + "\n");
      return;
    }
    const primary = top[0]!;
    const suffix = top.length > 1 ? ` (+${top.length - 1} more)` : "";
    io.out(`Hold for review. Similar point in ${describeOffer(primary.entry)} (matched: ${primary.matchedTerms.join(", ")})${suffix}.\n`);
    return;
  }

  // Count local recent references to shelf item IDs (kept strictly local).
  const recentSourceCounts = new Map<string, number>();
  for (const e of active) {
    for (const id of e.sources ?? []) {
      recentSourceCounts.set(id, (recentSourceCounts.get(id) ?? 0) + 1);
    }
  }

  async function readShelf<T>(argv: string[]): Promise<T> {
    let result = "";
    let errText = "";
    const status = await run([argv[0]!, "--json", ...argv.slice(1)], {
      ...io,
      out: s => { result += s; },
      err: s => { errText += s; },
    });
    if (status) throw new AnglesError(errText.trim() || "Shelf read failed");
    return JSON.parse(result);
  }

  // Only the parent topic query reaches the shelf; point and local history never leave the machine.
  const pointSpecific = minus(terms, query);
  const claimTerms = pointSpecific.size ? pointSpecific : terms;
  const { hits } = await readShelf<ShelfSearchResult>(["search", "--limit", String(MAX_SEARCH_HITS), "--", q]);
  const candidates = new Map<string, number>();
  for (const hit of hits ?? []) {
    const item = hit?.item;
    if (!item || typeof item.id !== "string" || !SAFE_ID.test(item.id)) continue;
    if (!eligible(item)) continue;
    const match = words([item.title, item.description, item.text, item.body, hit.snippet].filter(Boolean).join(" "));
    const relevance = overlapTerms(query, match).length;
    const pointHit = overlapTerms(claimTerms, match).length;
    if (relevance && pointHit) candidates.set(item.id, relevance + 2 * pointHit);
  }

  const found: Array<{
    id: string;
    title: string;
    description: string;
    citations: number;
    recentOffers: number;
    version?: number;
  }> = [];

  for (const [id] of [...candidates].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, limit)) {
    const uses = await readShelf<ShelfUsesResult>(["uses", id]);
    const got = await readShelf<ShelfGetResult>(["get", id]);
    const item = got.item;
    if (!item || item.id !== id || !eligible(item) || (item.kind === "page" && !got.research) ||
        uses.notFound || uses.id !== id || !Array.isArray(uses.uses)) continue;
    const researchText = got.research
      ? got.research.findings.map(f => `${f.claim} ${f.evidence}`).join(" ")
      : "";
    const evidence = words([item.title, item.description, item.text, item.body, researchText].filter(Boolean).join(" "));
    if (!overlapTerms(query, evidence).length || !overlapTerms(claimTerms, evidence).length) continue;
    found.push({
      id,
      title: clean(item.title || item.text || id, 100),
      description: clean(item.description || item.body || "", 280),
      citations: uses.total ?? uses.uses.length,
      recentOffers: recentSourceCounts.get(id) ?? 0,
      ...(got.research ? { version: got.research.version } : {}),
    });
  }

  found.sort((a, b) => a.citations - b.citations || a.recentOffers - b.recentOffers || a.id.localeCompare(b.id));
  cautions.sort((a, b) => b.score - a.score);
  const topCautions = cautions.slice(0, 2);

  if (!found.length) {
    if (values.json) {
      io.out(JSON.stringify({
        decision: "hold",
        reason: "no_verified_sources",
        shelfQueried: true,
        cautions: topCautions.map(toPublicMatch),
        sources: [],
      }) + "\n");
      return;
    }
    io.out("Hold. No matching shared sources verified.\n");
    return;
  }

  if (values.json) {
    io.out(JSON.stringify({
      decision: "ok",
      banner: BANNER,
      note: "Inspect the originals before drafting. Publication still requires approval.",
      shelfQueried: true,
      cautions: topCautions.map(toPublicMatch),
      sources: found,
    }) + "\n");
    return;
  }

  io.out(`${BANNER}\nInspect the originals before drafting. Publication still requires approval.\n`);
  for (const c of topCautions) {
    io.out(`Review note: partial overlap with ${describeOffer(c.entry)} (matched: ${c.matchedTerms.join(", ")}).\n`);
  }
  for (const item of found) io.out(JSON.stringify(item) + "\n");
}

// Point labels are supplied by the editor. Similar wording is a reason to review, never proof.
export async function angles(args: string[], io: AnglesIo) {
  const [first, ...rest] = args;
  if (!first || first === "--help" || first === "-h" || first === "help") {
    io.out(`${HELP}\n`);
    return;
  }
  if (first === "record") return runRecord(rest, io);
  if (first === "recent") return runRecent(rest, io);
  if (first === "check") return runCheck(rest, io);
  if (first.startsWith("-")) return runCheck(args, io);
  throw new AnglesError(`Unknown subcommand: ${clean(first, 40)} (use check, record or recent).`);
}

export function createDiskIo(overrides: Partial<AnglesIo> = {}): AnglesIo {
  return {
    env: process.env,
    home: homedir(),
    fetch: globalThis.fetch,
    readFile: p => readFileSync(p, "utf8"),
    readHistory: safeReadHistory,
    appendHistory: safeAppendHistory,
    out: s => process.stdout.write(s),
    err: s => process.stderr.write(s),
    ...overrides,
  };
}

if (import.meta.main) {
  try {
    await angles(process.argv.slice(2), createDiskIo());
  } catch (e) {
    const msg = e instanceof AnglesError
      ? e.message
      : "Check shelf access and arguments (run angles --help).";
    console.error(`Hold. ${msg}`);
    process.exitCode = 1;
  }
}
