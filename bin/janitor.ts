import { previewFocused } from "../src/agents/janitor/focused-wiki.ts";
import { proposeConcept, proposeTopics } from "../src/agents/janitor/wiki.ts";
// janitor: the shelf's curator agent (APP-54, spec part 10 addendum), on the Claude Agent SDK.
//   janitor propose [--dry-run]          read every kept item, propose a fresh board set once (waits for the owner's approval)
//   janitor file [--dry-run] [--loop]    file kept items that are in no current board; --loop repeats every 2 minutes
//   janitor leftovers                    the kept items judged to fit no current board, with the model's reasons
//   janitor edit [--dry-run]             draft an article for every original that has none (APP-131)
// It reaches the shelf only over MCP (HTTP) with its own key (shelf:read,shelf:curate). Auth for the model is the
// machine's Claude Code login. The key is read once at start and never printed: every line out is scrubbed of it.
import { mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { EDIT_HOOK_EVERY_MS, JanitorConfigError, LOOP_MS, loadConfig, WIKI_HOOK_EVERY_MS, type ShelfKey } from "../src/agents/janitor/config.ts";
import { errorCode } from "../src/agents/janitor/editor-pass.ts";
import type { NeonJsonFn } from "../src/agents/janitor/neon-boards.ts";
import { editHookPass, filePass, runEdit, runFile, runLeftovers, runPropose, runWikiAuto, wikiHookPass, type QueryFn } from "../src/agents/janitor/run.ts";
import { nextWaitMs } from "../src/agents/janitor/state.ts";
import { shelfClient } from "../src/agents/janitor/shelf.ts";

export const HELP = `janitor: sorts the Tabor shelf into boards.

  janitor propose [--dry-run]          propose a fresh board set from every kept item (the owner approves it once)
  janitor file [--dry-run] [--loop]    file kept items that are in no current board (--loop: every 2 minutes)
  janitor leftovers                    list the kept items judged to fit no current board, with reasons
  janitor edit [--dry-run]             draft a readable article for every research original that has none
  janitor wiki [--dry-run]             propose recurring topics for owner review, up to 40 sources per topic
  janitor wiki --concept NAME [--dry-run]   propose exact mentions in current findings and additions
  janitor wiki --auto [--dry-run]      link changed studies, additions and shared saves to subjects for owner review

  janitor wiki --focused --dry-run [--with-uses]  preview small groups locally. --with-uses checks up to 12 citation histories.

  file skips items already judged to fit no board (until they are 14 days old or a new set is approved), so a quiet
  loop doesn't call the model. --loop prints one JSON line per pass and backs off 1, 5, then 15 minutes on errors.

  edit runs the editor on Neon over the shelf's article queue and saves each draft against the revision it read.
  Originals judged not research are remembered by id and revision (TABOR_JANITOR_EDIT_STATE, default beside the
  leftovers file) and not offered again until they change. With TABOR_JANITOR_EDIT=1 and the neon provider,
  file --loop also drafts at most 2 articles about every 15 minutes (its own 2-minute timer is unchanged).

  wiki --auto reads approved subjects, kept referenced studies (up to 24 a pass) and shared links and ideas, and only
  looks again at what changed since its last pass (TABOR_JANITOR_WIKI_STATE, default beside the leftovers file): with
  nothing changed it calls neither the model nor shelf_wiki_suggest. Exact topics and subject names need no model; the
  model (no tools) suggests the rest, and every link is checked against what the janitor read before it is sent.
  With TABOR_JANITOR_WIKI=1, file --loop also runs one linking pass about every 15 minutes, printing counts only.

  --dry-run   the model plans with read tools only and prints what it would do; nothing is written
              (edit --dry-run reads the queue and counts what it would draft, without calling the model)
  --debug     print the Agent SDK's stderr (scrubbed of the key)

  Env: TABOR_SHELF_URL (required), TABOR_JANITOR_KEY_FILE (required; a shelf:read,shelf:curate key),
  TABOR_JANITOR_PROVIDER (claude or neon; default claude), TABOR_JANITOR_MODEL (default claude-sonnet-5-5, or
  gemini-4-neon-medium in neon mode), TABOR_JANITOR_MAX_TURNS (30), TABOR_JANITOR_MAX_ITEMS (500),
  TABOR_JANITOR_STATE (default ~/.local/share/tabor-shelf/janitor-state.json), TABOR_JANITOR_RECONSIDER_DAYS (14),
  TABOR_JANITOR_EDIT (1: the loop's article hook, neon only), TABOR_JANITOR_EDIT_STATE,
  TABOR_JANITOR_WIKI (1: the loop's wiki hook), TABOR_JANITOR_WIKI_STATE.
  Claude mode runs on this machine's Claude Code login; neon mode uses a bounded no-tools board planner.`;

export interface Io {
  env: Record<string, string | undefined>;
  readFile: (path: string) => string;
  fetch: typeof fetch;
  query: QueryFn;
  neonJson?: NeonJsonFn | undefined;
  out: (s: string) => void;
  err: (s: string) => void;
  sleep: (ms: number) => Promise<void>;
  cwd: string;
  /** The clock for the loop's edit hook (tests); Date.now by default. */
  now?: () => number;
}

export async function main(argv: string[], io: Io): Promise<number> {
  let key: ShelfKey | undefined;
  const scrub = (s: string) => (key ? key.scrub(s) : s);
  const out = (s: string) => io.out(`${scrub(s)}\n`);
  const err = (s: string) => io.err(`${scrub(s)}\n`);
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, strict: true, options: { concept: { type: "string" }, auto: { type: "boolean" }, focused: { type: "boolean" }, "with-uses": { type: "boolean" }, "dry-run": { type: "boolean" }, loop: { type: "boolean" }, debug: { type: "boolean" }, help: { type: "boolean", short: "h" } } });
  } catch (e) {
    err(`janitor: ${e instanceof Error ? e.message.split("\n")[0] : "bad arguments"} (janitor --help)`);
    return 2;
  }
  const [mode] = parsed.positionals;
  if (parsed.values.concept !== undefined && (mode !== "wiki" || parsed.values.focused || parsed.values.loop || !parsed.values.concept.trim())) { err("Use janitor wiki --concept NAME [--dry-run]"); return 2; }
  if (parsed.values.auto && (mode !== "wiki" || parsed.values.concept !== undefined || parsed.values.focused || parsed.values["with-uses"] || parsed.values.loop)) { err("Use janitor wiki --auto [--dry-run]"); return 2; }
  if (parsed.values.help || !mode) {
    out(HELP);
    return parsed.values.help ? 0 : 2;
  }
  if (mode !== "wiki" && mode !== "propose" && mode !== "file" && mode !== "leftovers" && mode !== "edit") {
    err(`janitor: unknown mode ${mode.slice(0, 40)} (janitor --help)`);
    return 2;
  }
  if ((parsed.values.focused || parsed.values["with-uses"]) && !(mode === "wiki" && parsed.values.focused && parsed.values["dry-run"])) {
    err("Use janitor wiki --focused --dry-run with optional --with-uses.");
    return 2;
  }
  if (parsed.values.loop && mode !== "file") {
    err("janitor: --loop is for file");
    return 2;
  }
  if (parsed.values["dry-run"] && mode === "leftovers") {
    err("janitor: leftovers only reads; --dry-run is for propose, file and edit");
    return 2;
  }
  try {
    const config = loadConfig(io.env, io.readFile);
    key = config.key;
    const deps = {
      config,
      call: shelfClient(config.shelfUrl, config.key, io.fetch),
      query: io.query,
      neonJson: io.neonJson,
      out,
      debug: parsed.values.debug ? (s: string) => io.err(s) : undefined,
      cwd: io.cwd,
    };
    const dryRun = !!parsed.values["dry-run"];
    if (parsed.values.focused) {
      out(JSON.stringify(await previewFocused(deps.call, config.maxItems, !!parsed.values["with-uses"])));
      return 0;
    }
    if (parsed.values.concept) { out(JSON.stringify(await proposeConcept(deps.call, parsed.values.concept, dryRun))); return 0; }
    if (mode === "wiki" && parsed.values.auto) return await runWikiAuto(deps, dryRun);
    if (mode === "wiki") { out(JSON.stringify(await proposeTopics(deps.call, config.maxItems, dryRun))); return 0; }
    if (mode === "propose") return await runPropose(deps, dryRun);
    if (mode === "leftovers") return await runLeftovers(deps);
    if (mode === "edit") return await runEdit(deps, dryRun);
    if (!parsed.values.loop) return await runFile(deps, dryRun);
    let errorsInARow = 0;
    const clock = io.now ?? Date.now;
    const editHook = config.editHook && config.provider === "neon";
    if (config.editHook && !editHook) err("janitor: TABOR_JANITOR_EDIT is for the neon provider; the edit hook is off");
    let lastEdit = -Infinity;
    let lastWiki = -Infinity;
    for (let pass = 1; ; pass++) {
      const at = new Date().toISOString();
      try {
        const s = await filePass(deps, dryRun);
        errorsInARow = 0;
        out(JSON.stringify({ pass, at, ...s }));
      } catch (e) {
        errorsInARow++;
        const wait = nextWaitMs(errorsInARow, LOOP_MS);
        out(JSON.stringify({ pass, at, error: true, retryInMinutes: wait / 60_000 }));
        err(`janitor: ${e instanceof Error ? e.message : "something went wrong"}; trying again in ${wait / 60_000} minute${wait === 60_000 ? "" : "s"}`);
      }
      // The edit hook keeps its own pace: at most one pass every 15 minutes, counted from its start whether it worked
      // or not, so a failing original or a down editor never makes the loop spin. Its errors never touch the
      // filing backoff, and it prints codes and counts only.
      if (editHook && clock() - lastEdit >= EDIT_HOOK_EVERY_MS) {
        lastEdit = clock();
        try {
          const s = await editHookPass(deps, dryRun);
          out(JSON.stringify({ pass, edit: true, generated: s.generated, saved: s.saved, unchanged: s.unchanged, notResearch: s.notResearch, failed: s.failed, ...(s.stopped ? { stopped: s.stopped } : {}) }));
        } catch (e) {
          out(JSON.stringify({ pass, edit: true, error: errorCode(e) }));
        }
      }
      // The wiki hook keeps the same kind of pace on its own 15-minute timer, isolated from filing and from the edit
      // hook: a quiet shelf costs no model call, and its line carries counts and a short error code only.
      if (config.wikiHook && clock() - lastWiki >= WIKI_HOOK_EVERY_MS) {
        lastWiki = clock();
        try {
          const s = await wikiHookPass(deps, dryRun);
          out(JSON.stringify({ pass, wiki: true, changed: s.changed, deterministicProposed: s.deterministicProposed, modelProposed: s.modelProposed, submitted: s.submitted, skippedInvalid: s.skippedInvalid, modelCalled: s.modelCalled, ...(s.incomplete ? { incomplete: true } : {}) }));
        } catch (e) {
          out(JSON.stringify({ pass, wiki: true, error: errorCode(e) }));
        }
      }
      await io.sleep(nextWaitMs(errorsInARow, LOOP_MS));
    }
  } catch (e) {
    err(`janitor: ${e instanceof JanitorConfigError || e instanceof Error ? e.message : "something went wrong"}`);
    return 1;
  }
}

if (import.meta.main) {
  // A neutral working directory: nothing from a checkout (CLAUDE.md, .mcp.json) is near the agent.
  const cwd = join(homedir(), ".cache", "tabor-janitor");
  mkdirSync(cwd, { recursive: true });
  process.exitCode = await main(process.argv.slice(2), {
    env: process.env,
    readFile: (p) => readFileSync(p, "utf8"),
    fetch: globalThis.fetch,
    query,
    out: (s) => process.stdout.write(s),
    err: (s) => process.stderr.write(s),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    cwd,
  });
}
