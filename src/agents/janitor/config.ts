// The janitor's settings, from env. The shelf key is read from its file once at start and held in a ShelfKey, which
// prints as "[key]" however it is turned into text (String, JSON, util.inspect), so a log line or error can't carry it.
import { settings } from "../settings.ts";
import type { AgentSettings } from "../../generated/types.ts";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { inspect } from "node:util";

export type JanitorProvider = "claude" | "neon";
export const DEFAULT_PROVIDER: JanitorProvider = "claude";
export const DEFAULT_MODEL = "claude-sonnet-5-5";
export const DEFAULT_NEON_MODEL = "gemini-4-neon-medium";
const NEON_MODEL = /^gemini-\d+(?:\.\d+)?-neon(?:-[a-z0-9]+)*$/;
const DEFAULT_MAX_TURNS = 30;
const DEFAULT_MAX_ITEMS = 500;
/** shelf_board_propose takes at most 2,000 item ids in all. */
const MAX_ITEMS_CEILING = 2000;
export const LOOP_MS = 2 * 60 * 1000;
const DEFAULT_RECONSIDER_DAYS = 14;
/** The `file --loop` edit hook (APP-131): at most this many article generations per hook pass... */
export const EDIT_HOOK_GENERATIONS = 2;
/** ...and a hook pass at most this often. The loop's own 2-minute timer is unchanged. */
export const EDIT_HOOK_EVERY_MS = 15 * 60 * 1000;
/** The `file --loop` wiki hook (APP-227): a linking pass at most this often, on its own timer like the edit hook. */
export const WIKI_HOOK_EVERY_MS = 15 * 60 * 1000;

export function isNeonModel(model: string): boolean {
  return NEON_MODEL.test(model);
}

export class JanitorConfigError extends Error {}

export class ShelfKey {
  readonly #value: string;
  constructor(value: string) {
    this.#value = value;
  }
  /** The only way to the key itself: for the Authorization header, nothing else. */
  reveal(): string {
    return this.#value;
  }
  toString(): string {
    return "[key]";
  }
  toJSON(): string {
    return "[key]";
  }
  [inspect.custom](): string {
    return "[key]";
  }
  /** Blanks the key out of any text before it is printed. */
  scrub(s: string): string {
    return this.#value ? s.split(this.#value).join("[key]") : s;
  }
}

export interface JanitorConfig {
  shelfUrl: string;
  preferences?: AgentSettings;
  provider: JanitorProvider;
  model: string;
  maxTurns: number;
  maxItems: number;
  key: ShelfKey;
  /** Where the janitor keeps its leftovers between passes (state.ts). */
  statePath: string;
  /** Days before an item judged "none fits" is offered to the model again. */
  reconsiderDays: number;
  /** TABOR_JANITOR_EDIT=1: `file --loop` (Neon only) also writes up to 2 articles about every 15 minutes (APP-131). */
  editHook: boolean;
  /** Where the editor keeps the originals it judged not research, by id and revision (editor-pass.ts). */
  editStatePath: string;
  /** TABOR_JANITOR_WIKI=1: `file --loop` also runs an automatic Wiki-linking pass about every 15 minutes (APP-227). */
  wikiHook: boolean;
  /** Where the Wiki linker keeps the fingerprints of the sources it processed (wiki-link.ts). */
  wikiStatePath: string;
}

/** TABOR_JANITOR_STATE, else ~/.local/share/tabor-shelf/janitor-state.json. */
function statePath(env: Record<string, string | undefined>): string {
  const set = env.TABOR_JANITOR_STATE?.trim();
  if (set) return set;
  return join(env.HOME?.trim() || homedir(), ".local", "share", "tabor-shelf", "janitor-state.json");
}

function wholeNumber(env: Record<string, string | undefined>, name: string, dflt: number, max: number): number {
  const raw = env[name]?.trim();
  if (!raw) return dflt;
  if (!/^\d+$/.test(raw) || Number(raw) < 1) throw new JanitorConfigError(`${name} must be a whole number above 0`);
  return Math.min(Number(raw), max);
}

/**
 * TABOR_SHELF_URL (required: the shelf's base address, base path included; there is no default, so the janitor never
 * reaches the live shelf by accident), TABOR_JANITOR_KEY_FILE (required: one line, a key minted shelf:read,shelf:curate),
 * TABOR_JANITOR_PROVIDER (claude or neon; default claude), TABOR_JANITOR_MODEL, TABOR_JANITOR_MAX_TURNS,
 * TABOR_JANITOR_MAX_ITEMS, TABOR_JANITOR_STATE (the leftovers file), TABOR_JANITOR_RECONSIDER_DAYS (14),
 * TABOR_JANITOR_EDIT (1 turns on the loop's edit hook), TABOR_JANITOR_EDIT_STATE (the editor's skip file),
 * TABOR_JANITOR_WIKI (1 turns on the loop's wiki hook) and TABOR_JANITOR_WIKI_STATE (the linker's fingerprints).
 */
/** TABOR_JANITOR_EDIT_STATE, else janitor-edit-state.json beside the leftovers file. */
function editStatePath(env: Record<string, string | undefined>, leftovers: string): string {
  return env.TABOR_JANITOR_EDIT_STATE?.trim() || join(dirname(leftovers), "janitor-edit-state.json");
}

/** TABOR_JANITOR_WIKI_STATE, else janitor-wiki-state.json beside the leftovers file. */
function wikiStatePath(env: Record<string, string | undefined>, leftovers: string): string {
  return env.TABOR_JANITOR_WIKI_STATE?.trim() || join(dirname(leftovers), "janitor-wiki-state.json");
}

export function loadConfig(env: Record<string, string | undefined>, readFile: (path: string) => string): JanitorConfig {
  const url = env.TABOR_SHELF_URL?.trim();
  if (!url) throw new JanitorConfigError("set TABOR_SHELF_URL to the shelf's base address (base path included)");
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new JanitorConfigError("TABOR_SHELF_URL isn't a URL");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new JanitorConfigError("TABOR_SHELF_URL must be http(s)");
  if (parsed.username || parsed.password) throw new JanitorConfigError("TABOR_SHELF_URL must not carry a login");
  const preferences = settings(env, readFile);
  const rawProvider = preferences.boards?.provider ?? (env.TABOR_JANITOR_PROVIDER?.trim().toLowerCase() || DEFAULT_PROVIDER);
  if (rawProvider !== "claude" && rawProvider !== "neon") {
    throw new JanitorConfigError('TABOR_JANITOR_PROVIDER must be "claude" or "neon"');
  }
  const provider: JanitorProvider = rawProvider;
  const rawModel = preferences.boards?.model ?? (preferences.boards?.provider ? undefined : env.TABOR_JANITOR_MODEL?.trim());
  const model = provider === "neon" ? (rawModel || DEFAULT_NEON_MODEL) : (rawModel || DEFAULT_MODEL);
  if (provider === "neon" && !isNeonModel(model)) {
    throw new JanitorConfigError(`TABOR_JANITOR_MODEL must be a Neon model (e.g. ${DEFAULT_NEON_MODEL}) when TABOR_JANITOR_PROVIDER=neon`);
  }
  const keyFile = env.TABOR_JANITOR_KEY_FILE?.trim();
  if (!keyFile) throw new JanitorConfigError("set TABOR_JANITOR_KEY_FILE to the file holding the janitor's shelf key");
  let raw: string;
  try {
    raw = readFile(keyFile);
  } catch {
    throw new JanitorConfigError(`can't read the key file ${keyFile} (expected one line holding the janitor's key)`);
  }
  const rawEdit = env.TABOR_JANITOR_EDIT?.trim() ?? "";
  if (rawEdit !== "" && rawEdit !== "0" && rawEdit !== "1") throw new JanitorConfigError("TABOR_JANITOR_EDIT must be 1 or 0");
  const rawWiki = env.TABOR_JANITOR_WIKI?.trim() ?? "";
  if (rawWiki !== "" && rawWiki !== "0" && rawWiki !== "1") throw new JanitorConfigError("TABOR_JANITOR_WIKI must be 1 or 0");
  const value = raw.trim();
  if (!value || /\s/.test(value)) throw new JanitorConfigError(`the key file ${keyFile} should hold one key on one line`);
  return {
    shelfUrl: url.replace(/\/+$/, ""),
    preferences, provider, model,
    maxTurns: wholeNumber(env, "TABOR_JANITOR_MAX_TURNS", DEFAULT_MAX_TURNS, 200),
    maxItems: wholeNumber(env, "TABOR_JANITOR_MAX_ITEMS", DEFAULT_MAX_ITEMS, MAX_ITEMS_CEILING),
    key: new ShelfKey(value),
    statePath: statePath(env),
    editHook: rawEdit === "1",
    editStatePath: editStatePath(env, statePath(env)),
    wikiHook: rawWiki === "1",
    wikiStatePath: wikiStatePath(env, statePath(env)),
    reconsiderDays: wholeNumber(env, "TABOR_JANITOR_RECONSIDER_DAYS", DEFAULT_RECONSIDER_DAYS, 3650),
  };
}
