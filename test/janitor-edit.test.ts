// The janitor's article pass (APP-131): `janitor edit [--dry-run]` and the opt-in `file --loop` hook.
// No network, no model and no live shelf: a fake shelf answers MCP over an injected fetch, and an injected editor
// stands in for Neon. All data is synthetic.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { main, type Io } from "../bin/janitor.ts";
import { EDIT_HOOK_EVERY_MS, JanitorConfigError, LOOP_MS, loadConfig, ShelfKey } from "../src/agents/janitor/config.ts";
import { editPass, emptyEditState, errorCode, loadEditState, QUEUE_PAGE, toSource } from "../src/agents/janitor/editor-pass.ts";
import type { NeonJsonFn } from "../src/agents/janitor/neon-boards.ts";
import type { QueryFn } from "../src/agents/janitor/run.ts";
import { shelfClient } from "../src/agents/janitor/shelf.ts";

const KEY = "tsk_SyntheticEditJanitorKeyForTestsOnly0123456789"; // synthetic key fixture
const BASE = "http://shelf.test/shelf";
const DIR = mkdtempSync(join(tmpdir(), "janitor-edit-test-"));
const KEY_FILE = join(DIR, "janitor.key");
writeFileSync(KEY_FILE, `${KEY}\n`);
let n = 0;
const fresh = () => join(DIR, `s${++n}`);
const id = (k: number) => `01JZ${String(k).padStart(22, "0")}`;
const rev = (s: string) => createHash("sha256").update(s).digest("hex");
const noClaude: QueryFn = (() => {
  throw new Error("Claude Agent SDK must never be called by the editor");
}) as unknown as QueryFn;

/** Words no line out, state file or error may carry. */
const SECRET_WORDS = "PRIVATE-SAVED-WORDS-7731";

interface Src { id: string; kind: "research" | "report" | "idea"; revision: string; title: string; text: string; by: string; additions: Array<{ by: string; at: string; text: string }> }

const study = (k: number, extra = ""): Src => ({
  id: id(k), kind: "research", revision: rev(`study-${k}${extra}`), title: `Study ${k} ${SECRET_WORDS}`,
  text: `Findings from a synthetic survey ${k}. ${SECRET_WORDS} `.repeat(12) + "https://example.com/a https://example.org/b", by: "owner", additions: [],
});
const chore = (k: number): Src => ({ id: id(k), kind: "idea", revision: rev(`chore-${k}`), title: "buy milk", text: `buy milk ${SECRET_WORDS}`, by: "owner", additions: [] });

/** A fake shelf: the article queue (pending originals in id order) and the save, over JSON-RPC like the real one. */
function fakeShelf(sources: Src[], opts: { saveError?: (id: string) => string | undefined; sameNext?: boolean } = {}) {
  const pending = new Map(sources.map((s) => [s.id, s]));
  const calls: Array<{ tool: string; args: any }> = [];
  const saved: any[] = [];
  const answer = (rpcId: number, body: unknown, isError = false) =>
    new Response(JSON.stringify({ jsonrpc: "2.0", id: rpcId, result: { content: [{ type: "text", text: JSON.stringify(body) }], ...(isError ? { isError: true } : {}) } }), { headers: { "content-type": "application/json" } });
  const fetchFn = (async (url: string, init: RequestInit) => {
    assert.equal(url, `${BASE}/mcp`);
    assert.equal((init.headers as Record<string, string>).authorization, `Bearer ${KEY}`);
    const msg = JSON.parse(String(init.body));
    const { name: tool, arguments: args } = msg.params;
    calls.push({ tool, args });
    if (tool === "shelf_boards") return answer(msg.id, { boards: [] });
    if (tool === "shelf_article_queue") {
      assert.ok(Number.isInteger(args.limit) && args.limit >= 1 && args.limit <= 10, "limit stays 1..10");
      const all = [...pending.values()].sort((a, b) => a.id.localeCompare(b.id)).filter((s) => !args.after || s.id > args.after);
      const items = all.slice(0, args.limit);
      const next = opts.sameNext ? args.after ?? items.at(-1)?.id : all.length > args.limit ? items.at(-1)!.id : undefined;
      return answer(msg.id, { items, ...(next ? { next } : {}), thirdParty: ["title", "text", "additions"] });
    }
    if (tool === "shelf_article_save") {
      const code = opts.saveError?.(args.id);
      if (code) return answer(msg.id, { error: { code, message: `${code}: ${SECRET_WORDS} raw server words` } }, true);
      const s = pending.get(args.id);
      if (!s || s.revision !== args.revision) return answer(msg.id, { error: { code: "conflict", message: `stale ${SECRET_WORDS}` } }, true);
      pending.delete(args.id);
      saved.push(args);
      return answer(msg.id, { id: args.id, changed: true });
    }
    throw new Error(`unexpected tool ${tool}`);
  }) as unknown as typeof fetch;
  return { fetchFn, calls, saved, pending, count: (tool: string) => calls.filter((c) => c.tool === tool).length };
}

const draftOut = (research = true) => ({
  research, title: research ? "What the synthetic survey found" : "", summary: research ? "Most respondents preferred the short form." : "",
  sections: research ? [{ heading: "The answer", body: "Short forms won in this synthetic sample.", refs: [1] }] : [], changes: "",
});

/** An editor that records the original ids it saw (by the prompt's JSON) and answers per id. */
function editor(answerFor: (srcId: string) => "research" | "not" | "throw" = () => "research") {
  const seen: string[] = [];
  const fn: NeonJsonFn = async (input) => {
    assert.equal(input.model, "gemini-4-neon-medium");
    assert.ok((input.schema as any).properties.research, "the editor's own schema");
    const hit = /Study (\d+)/.exec(input.prompt);
    const srcId = hit ? id(Number(hit[1])) : "?";
    seen.push(srcId);
    const a = answerFor(srcId);
    if (a === "throw") throw new Error(`model said ${SECRET_WORDS}`);
    return draftOut(a === "research");
  };
  return { fn, seen };
}

function makeIo(env: Record<string, string | undefined>, fetchFn: typeof fetch, neonJson: NeonJsonFn, sleep: Io["sleep"] = async () => {}, now?: () => number) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = { env, readFile: (p) => readFileSync(p, "utf8"), fetch: fetchFn, query: noClaude, neonJson, out: (s) => out.push(s), err: (s) => err.push(s), sleep, cwd: "/tmp", ...(now ? { now } : {}) };
  return { io, out: () => out.join(""), err: () => err.join("") };
}

const envFor = (dir: string, extra: Record<string, string> = {}) => ({
  TABOR_SHELF_URL: BASE, TABOR_JANITOR_KEY_FILE: KEY_FILE, TABOR_JANITOR_STATE: join(dir, "janitor-state.json"), ...extra,
});
const noLeak = (...texts: string[]) => { for (const t of texts) { assert.ok(!t.includes(SECRET_WORDS), "no saved words, drafts or raw errors out"); assert.ok(!t.includes(KEY), "no key"); } };

// ---------------------------------------------------------------- config

test("config: TABOR_JANITOR_EDIT is off by default, 1 turns the hook on, anything else is refused; the edit state sits beside the leftovers", () => {
  const dir = fresh();
  const read = (p: string) => readFileSync(p, "utf8");
  const off = loadConfig(envFor(dir), read);
  assert.equal(off.editHook, false);
  assert.equal(off.editStatePath, join(dir, "janitor-edit-state.json"));
  assert.equal(loadConfig(envFor(dir, { TABOR_JANITOR_EDIT: "1" }), read).editHook, true);
  assert.equal(loadConfig(envFor(dir, { TABOR_JANITOR_EDIT: "0" }), read).editHook, false);
  assert.equal(loadConfig(envFor(dir, { TABOR_JANITOR_EDIT_STATE: "/x/e.json" }), read).editStatePath, "/x/e.json");
  assert.throws(() => loadConfig(envFor(dir, { TABOR_JANITOR_EDIT: "yes" }), read), JanitorConfigError);
  assert.equal(EDIT_HOOK_EVERY_MS, 15 * 60_000);
});

// ---------------------------------------------------------------- janitor edit

test("edit: drafts and saves research against its revision, remembers non-studies by id and revision only, prints no words", async () => {
  const dir = fresh();
  const sources = [study(1), chore(2), study(3), study(4)];
  const shelf = fakeShelf(sources);
  const ed = editor((sid) => (sid === id(3) ? "not" : "research"));
  const r = makeIo(envFor(dir), shelf.fetchFn, ed.fn);
  assert.equal(await main(["edit"], r.io), 0, r.err());
  assert.deepEqual(ed.seen, [id(1), id(3), id(4)], "the chore never reaches the model (eligible() first)");
  assert.deepEqual(shelf.saved.map((s) => [s.id, s.revision]), [[id(1), sources[0]!.revision], [id(4), sources[3]!.revision]]);
  assert.equal(shelf.saved[0].title, "What the synthetic survey found");
  assert.match(shelf.saved[0].markdown, /^## The answer\n\nShort forms won/);
  assert.match(r.out(), /4 originals read; drafted 3, saved 2, unchanged 0, not research 2, already judged 0, failed 0, invalid 0/);
  const raw = readFileSync(join(dir, "janitor-edit-state.json"), "utf8");
  const state = JSON.parse(raw);
  assert.deepEqual(state.skipped, { [id(2)]: sources[1]!.revision, [id(3)]: sources[2]!.revision });
  assert.deepEqual(state.failed, {});
  noLeak(r.out(), r.err(), raw);
  assert.ok(!/survey|milk|Study/.test(raw), "ids and revisions only");

  // Again: the non-studies stay in the queue but are passed over without a model call.
  const again = makeIo(envFor(dir), shelf.fetchFn, ed.fn);
  assert.equal(await main(["edit"], again.io), 0, again.err());
  assert.equal(ed.seen.length, 3);
  assert.match(again.out(), /2 originals read; drafted 0, .* already judged 2/);

  // A changed original (new revision) is judged again.
  shelf.pending.set(id(3), { ...sources[2]!, revision: rev("study-3-changed") });
  const changed = makeIo(envFor(dir), shelf.fetchFn, editor().fn);
  assert.equal(await main(["edit"], changed.io), 0);
  assert.equal(shelf.saved.at(-1).id, id(3));
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "janitor-edit-state.json"), "utf8")).skipped, { [id(2)]: sources[1]!.revision });
});

test("edit --dry-run: reads the queue, calls neither the model nor the save, writes no state", async () => {
  const dir = fresh();
  const shelf = fakeShelf([study(1), chore(2), study(3)]);
  const ed = editor();
  const r = makeIo(envFor(dir), shelf.fetchFn, ed.fn);
  assert.equal(await main(["edit", "--dry-run"], r.io), 0, r.err());
  assert.equal(ed.seen.length, 0);
  assert.equal(shelf.count("shelf_article_save"), 0);
  assert.equal(existsSync(join(dir, "janitor-edit-state.json")), false);
  assert.match(r.out(), /3 originals read; would draft 2, .*not research 1.*\(dry run: nothing written\)/);
  noLeak(r.out(), r.err());
});

test("edit: a failed draft or refused save moves on, prints a code only, and is remembered by id and revision", async () => {
  const dir = fresh();
  const shelf = fakeShelf([study(1), study(2), study(3)], { saveError: (sid) => (sid === id(2) ? "invalid" : undefined) });
  const ed = editor((sid) => (sid === id(1) ? "throw" : "research"));
  const r = makeIo(envFor(dir), shelf.fetchFn, ed.fn);
  assert.equal(await main(["edit"], r.io), 1);
  assert.deepEqual(shelf.saved.map((s) => s.id), [id(3)], "the failures don't stop the rest");
  assert.match(r.out(), new RegExp(`${id(1)}  draft failed`));
  assert.match(r.out(), new RegExp(`${id(2)}  not saved \\(invalid\\)`));
  noLeak(r.out(), r.err(), readFileSync(join(dir, "janitor-edit-state.json"), "utf8"));
  const state = JSON.parse(readFileSync(join(dir, "janitor-edit-state.json"), "utf8"));
  assert.deepEqual(Object.keys(state.failed).sort(), [id(1), id(2)]);
});

test("edit: a shelf that refuses the key stops the pass with a code, not a message", async () => {
  const dir = fresh();
  const shelf = fakeShelf([study(1), study(2)], { saveError: () => "unauthorized" });
  const ed = editor();
  const r = makeIo(envFor(dir), shelf.fetchFn, ed.fn);
  assert.equal(await main(["edit"], r.io), 1);
  assert.equal(ed.seen.length, 1, "stops after the first refused save");
  assert.match(r.out(), /not saved \(unauthorized\); stopping this pass/);
  noLeak(r.out(), r.err());
});

test("edit: --loop is refused", async () => {
  const r = makeIo(envFor(fresh()), fakeShelf([]).fetchFn, editor().fn);
  assert.equal(await main(["edit", "--loop"], r.io), 2);
  assert.match(r.err(), /--loop is for file/);
});

// ---------------------------------------------------------------- the pass's bounds

test("editPass: queue pages stay within 1..10, a next that doesn't move ends the read, and maxPages caps it", async () => {
  const dir = fresh();
  const many = Array.from({ length: 35 }, (_, i) => chore(i + 1));
  const shelf = fakeShelf(many, { sameNext: true });
  const out: string[] = [];
  const s = await editPass({ call: callOver(shelf.fetchFn), generate: editor().fn, statePath: join(dir, "e.json"), dryRun: false, maxGenerations: 2, maxPages: 50, useCursor: true, retryFailed: false, out: (l) => out.push(l) });
  assert.ok(shelf.count("shelf_article_queue") <= 2, "no busy loop on a stuck next");
  assert.ok(s.scanned <= 2 * QUEUE_PAGE);

  const capped = fakeShelf(many);
  const s2 = await editPass({ call: callOver(capped.fetchFn), generate: editor().fn, statePath: join(dir, "e2.json"), dryRun: false, maxGenerations: 2, maxPages: 2, useCursor: true, retryFailed: false, out: () => {} });
  assert.equal(capped.count("shelf_article_queue"), 2);
  assert.equal(s2.scanned, 20);
  assert.equal(s2.reachedEnd, false);
  assert.equal(loadEditState(join(dir, "e2.json")).state.cursor, id(20), "the next pass carries on after the last one read");
});

test("toSource and errorCode: only checked fields pass, only a short code is printed", () => {
  const good = study(1);
  assert.deepEqual(toSource({ ...good, thirdParty: ["x"], extra: 1 }), good);
  assert.equal(toSource({ ...good, revision: "nope" }), null);
  assert.equal(toSource({ ...good, id: "bad" }), null);
  assert.equal(toSource({ ...good, kind: "link" }), null);
  assert.equal(toSource({ ...good, additions: [{ by: "x" }] }), null);
  assert.equal(errorCode(Object.assign(new Error(SECRET_WORDS), { code: "conflict" })), "conflict");
  assert.equal(errorCode(new Error(SECRET_WORDS)), "error");
  assert.equal(errorCode({ code: `bad ${SECRET_WORDS}` }), "error");
  assert.deepEqual(loadEditState(join(fresh(), "missing.json")).state, emptyEditState());
  assert.match(loadEditState("x", () => "{not json").warning!, /isn't valid/);
});

// ---------------------------------------------------------------- the file --loop hook

/** Runs `file --loop` for `passes` passes on a fake clock that moves with each sleep. */
async function loop(env: Record<string, string>, shelf: ReturnType<typeof fakeShelf>, ed: ReturnType<typeof editor>, passes: number) {
  let t = 1_000_000;
  const waits: number[] = [];
  let pass = 0;
  const stop = new Error("stop-loop");
  const r = makeIo(env, shelf.fetchFn, ed.fn, async (ms) => {
    waits.push(ms);
    t += ms;
    if (++pass === passes) throw stop;
  }, () => t);
  assert.equal(await main(["file", "--loop"], r.io), 1);
  const lines = r.out().split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
  return { r, waits, edits: lines.filter((l) => l.edit) };
}

test("file --loop hook: off unless TABOR_JANITOR_EDIT=1 with the neon provider; never touches the queue otherwise", async () => {
  const shelf = fakeShelf([study(1)]);
  await loop(envFor(fresh(), { TABOR_JANITOR_PROVIDER: "neon" }), shelf, editor(), 3);
  assert.equal(shelf.count("shelf_article_queue"), 0);
  const claude = await loop(envFor(fresh(), { TABOR_JANITOR_EDIT: "1" }), shelf, editor(), 3);
  assert.equal(shelf.count("shelf_article_queue"), 0);
  assert.match(claude.r.err(), /TABOR_JANITOR_EDIT is for the neon provider/);
});

test("file --loop hook: at most 2 drafts every 15 minutes on an unchanged 2-minute timer", async () => {
  const shelf = fakeShelf(Array.from({ length: 12 }, (_, i) => study(i + 1)));
  const ed = editor();
  // 20 passes x 2 minutes = 40 minutes: hook passes at 0, 16 and 32 minutes.
  const { r, waits, edits } = await loop(envFor(fresh(), { TABOR_JANITOR_PROVIDER: "neon", TABOR_JANITOR_EDIT: "1" }), shelf, ed, 20);
  assert.ok(waits.every((w) => w === LOOP_MS), "the loop's timer is unchanged");
  assert.deepEqual(edits.map((e) => e.pass), [1, 9, 17]);
  assert.ok(edits.every((e) => e.generated <= 2));
  assert.equal(ed.seen.length, 6);
  assert.equal(shelf.saved.length, 6);
  noLeak(r.out(), r.err());
});

test("file --loop hook: failing originals neither spin the loop nor starve the ones behind them", async () => {
  const shelf = fakeShelf(Array.from({ length: 6 }, (_, i) => study(i + 1)));
  const ed = editor((sid) => (sid === id(1) || sid === id(2) ? "throw" : "research"));
  const dir = fresh();
  const { r, waits, edits } = await loop(envFor(dir, { TABOR_JANITOR_PROVIDER: "neon", TABOR_JANITOR_EDIT: "1" }), shelf, ed, 24);
  assert.ok(waits.every((w) => w === LOOP_MS), "an edit failure never changes the filing timer or backoff");
  assert.equal(edits.length, 3);
  assert.equal(edits[0].failed, 2);
  // Within a day the two failures are passed over: the rest are drafted, and the failures aren't retried.
  assert.deepEqual(shelf.saved.map((s) => s.id), [id(3), id(4), id(5), id(6)]);
  assert.equal(ed.seen.filter((s) => s === id(1)).length, 1);
  noLeak(r.out(), r.err(), readFileSync(join(dir, "janitor-edit-state.json"), "utf8"));
});

test("file --loop hook: an editor error is a JSON code line and the loop goes on", async () => {
  const shelf = fakeShelf([study(1)], { saveError: () => "rate-limited" });
  const { edits, waits } = await loop(envFor(fresh(), { TABOR_JANITOR_PROVIDER: "neon", TABOR_JANITOR_EDIT: "1" }), shelf, editor(), 3);
  assert.equal(edits.length, 1);
  assert.equal(edits[0].stopped, "rate-limited");
  assert.deepEqual(waits, [LOOP_MS, LOOP_MS, LOOP_MS]);
});

// A CallTool over a fake fetch, the same client the bin builds.
function callOver(fetchFn: typeof fetch) {
  return shelfClient(BASE, new ShelfKey(KEY), fetchFn);
}
