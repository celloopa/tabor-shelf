import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  angles,
  createDiskIo,
  DEFAULT_HISTORY_REL,
  historyPath,
  MAX_HISTORY_BYTES,
  MAX_SCAN_ENTRIES,
  words,
  type AnglesIo,
} from "../bin/angles.ts";
import { BANNER } from "../bin/shelf.ts";
import { harness } from "./server-harness.ts";

const KEY = "tsk_SyntheticAnglesKeyForTestsOnly0123456789abcd"; // Synthetic key fixture
const ITEM1 = "01JZ0000000000000000000201";
const ITEM2 = "01JZ0000000000000000000202";
const ITEM3 = "01JZ0000000000000000000203";
const ITEM4 = "01JZ0000000000000000000204";

function rpc(body: unknown): Response {
  return Response.json({
    jsonrpc: "2.0",
    id: 1,
    result: { content: [{ type: "text", text: JSON.stringify(body) }] },
  });
}

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), "tabor-angles-test-"));
}

function makeDiskHarness(
  dir: string,
  opts: {
    now?: Date;
    env?: Record<string, string | undefined>;
    fetch?: typeof fetch;
  } = {},
) {
  const keyFile = join(dir, "writer.key");
  if (!existsSync(keyFile)) writeFileSync(keyFile, `${KEY}\n`, { mode: 0o600 });
  const env = {
    TABOR_SHELF_URL: "https://shelf.example.com/shelf",
    TABOR_SHELF_KEY_FILE: keyFile,
    ...opts.env,
  };
  const now = opts.now ?? new Date("2026-12-14T12:00:00.000Z");
  return async function exec(argv: string[], overrideFetch?: typeof fetch) {
    let out = "";
    let err = "";
    const io: AnglesIo = createDiskIo({
      env,
      home: dir,
      now: () => now,
      fetch: overrideFetch ?? opts.fetch ?? (async () => { throw new Error("unexpected network call"); }),
      out: s => { out += s; },
      err: s => { err += s; },
    });
    await angles(argv, io);
    return { out, err };
  };
}

function synthItem(id: string, title: string, over: Record<string, unknown> = {}) {
  return {
    id,
    kind: "link",
    state: "kept",
    visibility: "shared",
    url: `https://example.com/${id.toLowerCase()}`,
    title,
    description: `${title} reference note.`,
    savers: [{ by: "owner", at: "2026-12-01T00:00:00.000Z", for: [], note: "useful reference" }],
    tags: [],
    enrichment: { state: "done" },
    classifiers: { type: "article", topics: ["design"], source: "example.com", why: "Synthetic fixture." },
    ...over,
  };
}

test("record, recent and check share one private local history across agents without manual recaps", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  assert.equal(historyPath(undefined, {}, dir), join(dir, DEFAULT_HISTORY_REL));
  assert.equal(historyPath(undefined, { TABOR_ANGLES_HISTORY: "/custom/h.jsonl" }, dir), "/custom/h.jsonl");
  assert.equal(historyPath("/flag/h.jsonl", { TABOR_ANGLES_HISTORY: "/custom/h.jsonl" }, dir), "/flag/h.jsonl");

  const exec = makeDiskHarness(dir);

  // Default shared path (no --history flag) works end-to-end.
  const r1 = await exec([
    "record",
    "--point", "teams recreate design components without empty state guidance",
    "--platform", "linkedin",
    "--status", "declined",
    "--by", "editor",
    "--topic", "design system",
    "--work", "DRAFT-11",
    "--sources", ITEM1,
    "--at", "2026-12-10T09:00:00.000Z",
  ]);
  assert.match(r1.out, /Recorded local offer \(linkedin, declined, by editor\)/);

  const defaultFile = join(dir, DEFAULT_HISTORY_REL);
  assert.equal(statSync(defaultFile).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, ".local/share/tabor-shelf")).mode & 0o777, 0o700);

  // Same-day exact retry is idempotent.
  const dup = await exec([
    "record",
    "--point", "teams recreate design components without empty state guidance",
    "--platform", "linkedin",
    "--status", "declined",
    "--by", "editor",
    "--work", "DRAFT-11",
    "--at", "2026-12-10T18:00:00.000Z",
  ]);
  assert.match(dup.out, /Already recorded/);

  // Different status on same day (e.g. drafted -> published) stays distinct and is recorded.
  const r2 = await exec([
    "record",
    "--point", "keyboard focus rings break on dense mobile drawers",
    "--platform", "x",
    "--status", "drafted",
    "--by", "writer",
    "--topic", "accessibility",
    "--work", "DRAFT-12",
    "--at", "2026-12-12T10:00:00.000Z",
  ]);
  assert.match(r2.out, /Recorded local offer \(x, drafted, by writer\)/);

  const r3 = await exec([
    "record",
    "--point", "keyboard focus rings break on dense mobile drawers",
    "--platform", "x",
    "--status", "published",
    "--by", "writer",
    "--work", "DRAFT-12",
    "--at", "2026-12-12T15:00:00.000Z",
  ]);
  assert.match(r3.out, /Recorded local offer \(x, published, by writer\)/);

  // Bounded recent read with filters, newest first.
  const all = JSON.parse((await exec(["recent", "--days", "30", "--limit", "10", "--json"])).out);
  assert.equal(all.totalInWindow, 3);
  assert.equal(all.shown, 3);
  assert.equal(all.offers[0].status, "published");
  assert.equal(all.offers[1].status, "drafted");
  assert.equal(all.offers[2].platform, "linkedin");

  const declined = JSON.parse((await exec(["recent", "--status", "declined", "--by", "editor", "--json"])).out);
  assert.equal(declined.shown, 1);
  assert.equal(declined.offers[0].work, "DRAFT-11");

  const limited = JSON.parse((await exec(["recent", "--limit", "1", "--json"])).out);
  assert.equal(limited.shown, 1);
  assert.equal(limited.totalInWindow, 3);
});

test("repeated-claim handling catches inflections and containment without false-holding distinct claims on the same topic", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const history = join(dir, "history.jsonl");
  const calls: Array<{ name: string; raw: string }> = [];

  const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const raw = String(init?.body ?? "");
    const { params } = JSON.parse(raw);
    calls.push({ name: params.name, raw });
    const s1 = synthItem(ITEM1, "Design system token naming guide");
    const s2 = synthItem(ITEM2, "Design system contrast ratios guide");
    if (params.name === "shelf_search") return rpc({ mode: "word", hits: [{ item: s1, score: 2 }, { item: s2, score: 1 }] });
    if (params.name === "shelf_uses") return rpc({ id: params.arguments.id, uses: [], total: 0 });
    if (params.name === "shelf_get") return rpc({ item: params.arguments.id === ITEM1 ? s1 : s2 });
    throw new Error(`unexpected ${params.name}`);
  }) as typeof fetch;

  const exec = makeDiskHarness(dir, { env: { TABOR_ANGLES_HISTORY: history }, fetch: mockFetch });

  // Stemming sanity check.
  assert.ok(words("recreating").has([...words("recreated")][0]!));
  assert.ok(words("reusing").has([...words("reuses")][0]!));

  // Record an in-window offer and an expired offer (older than 30 days).
  await exec([
    "record",
    "--point", "teams recreate design system components without empty state guidance",
    "--platform", "x",
    "--status", "offered",
    "--by", "researcher",
    "--topic", "design system",
    "--at", "2026-12-11T10:00:00.000Z",
  ]);
  await exec([
    "record",
    "--point", "design system contrast ratios fail dark cards",
    "--platform", "linkedin",
    "--status", "published",
    "--by", "writer",
    "--topic", "design system",
    "--at", "2026-10-01T10:00:00.000Z",
  ]);

  // 1. Inflected repeat is held with zero shelf calls.
  const inflected = JSON.parse((await exec([
    "check",
    "--q", "design system",
    "--point", "recreating design system components missing empty states guidance",
    "--json",
  ])).out);
  assert.equal(inflected.decision, "hold");
  assert.equal(inflected.reason, "repeat");
  assert.equal(inflected.shelfQueried, false);
  assert.equal(inflected.matches[0].platform, "x");
  assert.equal(calls.length, 0);

  // 2. Prior core claim wrapped inside a longer candidate sentence is still held.
  await exec([
    "record",
    "--point", "reuse existing design components",
    "--platform", "threads",
    "--status", "declined",
    "--by", "editor",
    "--at", "2026-12-12T10:00:00.000Z",
  ]);
  const wrapped = JSON.parse((await exec([
    "check",
    "--q", "design system",
    "--point", "product teams consistently reuse existing design components instead of building custom variants",
    "--json",
  ])).out);
  assert.equal(wrapped.decision, "hold");
  assert.equal(wrapped.shelfQueried, false);
  assert.equal(calls.length, 0);

  // 3. Distinct claim sharing ONLY the parent topic ("design system") is NOT false-held.
  const distinct = JSON.parse((await exec([
    "check",
    "--q", "design system",
    "--point", "design system token naming drifts across mobile kits",
    "--json",
  ])).out);
  assert.equal(distinct.decision, "ok");
  assert.equal(distinct.shelfQueried, true);
  assert.equal(distinct.sources[0].id, ITEM1);
  // Privacy check: neither point nor local history reached the shelf.
  for (const c of calls) {
    assert.doesNotMatch(c.raw, /recreate|token naming|mobile kits|threads|DRAFT-/);
  }

  // 4. Expired offer (>30 days old) does NOT block a fresh check.
  calls.length = 0;
  const expiredOk = JSON.parse((await exec([
    "check",
    "--q", "design system",
    "--point", "design system contrast ratios fail dark cards",
    "--days", "30",
    "--json",
  ])).out);
  assert.equal(expiredOk.decision, "ok");
  assert.equal(expiredOk.sources[0].id, ITEM2);

  // 5. Moderate partial overlap emits a non-blocking review caution without holding verified sources.
  await exec([
    "record",
    "--point", "empty state checklist guides first signup step",
    "--platform", "newsletter",
    "--status", "offered",
    "--by", "writer",
    "--topic", "onboarding",
    "--at", "2026-12-13T10:00:00.000Z",
  ]);
  const cautionExec = makeDiskHarness(dir, {
    env: { TABOR_ANGLES_HISTORY: history },
    fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
      const { params } = JSON.parse(String(init?.body ?? ""));
      const s = synthItem(ITEM3, "Onboarding empty state checklist friction guide");
      if (params.name === "shelf_search") return rpc({ mode: "word", hits: [{ item: s, score: 2 }] });
      if (params.name === "shelf_uses") return rpc({ id: ITEM3, uses: [], total: 0 });
      if (params.name === "shelf_get") return rpc({ item: s });
      throw new Error(`unexpected ${params.name}`);
    }) as typeof fetch,
  });
  const cautionText = (await cautionExec([
    "check",
    "--q", "onboarding",
    "--point", "empty state checklist reduces support friction",
  ])).out;
  assert.ok(cautionText.includes(BANNER));
  assert.match(cautionText, /Review note: partial overlap with newsletter, offered/);
  assert.ok(cautionText.includes(ITEM3));
});

test("fail-closed safety: rejects missing history, symlinks, malformed records, secrets and handles concurrent writes", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const exec = makeDiskHarness(dir);

  // Missing history fails closed by default.
  const missing = join(dir, "does-not-exist.jsonl");
  await assert.rejects(
    () => exec(["check", "--q", "design system", "--point", "document empty states", "--history", missing]),
    /not found/,
  );

  // Explicit --allow-empty opts into fresh bootstrap (still calls shelf).
  const bootstrap = await exec(
    ["check", "--q", "design system", "--point", "document empty states", "--history", missing, "--allow-empty"],
    (async () => rpc({ mode: "word", hits: [] })) as typeof fetch,
  );
  assert.match(bootstrap.out, /Hold\. No matching shared sources verified\./);

  // Symlink history path is refused on read and write.
  const realFile = join(dir, "real.jsonl");
  writeFileSync(realFile, "reuse existing design components\n", { mode: 0o600 });
  const linkFile = join(dir, "link.jsonl");
  symlinkSync(realFile, linkFile);
  await assert.rejects(
    () => exec(["check", "--q", "design system", "--point", "document empty states", "--history", linkFile]),
    /regular file|symlink/,
  );
  await assert.rejects(
    () => exec(["record", "--point", "document empty states cleanly", "--platform", "x", "--history", linkFile]),
    /regular file|symlink/,
  );

  // Corrupt JSONL fails closed.
  const corrupt = join(dir, "corrupt.jsonl");
  writeFileSync(corrupt, "{not valid json\n", { mode: 0o600 });
  await assert.rejects(
    () => exec(["check", "--q", "design system", "--point", "document empty states", "--history", corrupt]),
    /not valid JSON/,
  );
  await assert.rejects(
    () => exec(["recent", "--history", corrupt]),
    /not valid JSON/,
  );

  // Secret-like tokens are refused by record and never leaked into errors or history.
  const cleanFile = join(dir, "clean.jsonl");
  await assert.rejects(
    () => exec(["record", "--point", `never save ${KEY} in notes`, "--platform", "x", "--history", cleanFile]),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /key or token/);
      assert.ok(!err.message.includes(KEY));
      return true;
    },
  );
  assert.equal(existsSync(cleanFile), false);

  // Stale lockfile (>30s old) is safely recovered.
  const lockedFile = join(dir, "locked.jsonl");
  const lockPath = `${lockedFile}.lock`;
  writeFileSync(lockPath, "99999\n", { mode: 0o600 });
  const old = new Date(Date.now() - 60_000);
  utimesSync(lockPath, old, old);
  const recovered = await exec([
    "record",
    "--point", "recover cleanly from stale lockfile",
    "--platform", "x",
    "--history", lockedFile,
  ]);
  assert.match(recovered.out, /Recorded local offer/);
  assert.equal(existsSync(lockPath), false);

  // Concurrent multi-process record calls preserve every valid JSONL record safely.
  const concurrentFile = join(dir, "concurrent.jsonl");
  const anglesBin = resolve(import.meta.dirname, "../bin/angles.ts");
  await Promise.all(
    Array.from({ length: 5 }, (_, i) => new Promise<void>((resolvePromise, reject) => {
      const child = spawn(
        process.execPath,
        [
          "--experimental-strip-types", "--no-warnings", anglesBin,
          "record",
          "--point", `concurrent offer claim number alpha${i} beta${i}`,
          "--platform", "x",
          "--by", `agent-${i}`,
          "--history", concurrentFile,
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      let stderr = "";
      child.stderr.on("data", chunk => { stderr += String(chunk); });
      child.on("exit", code => code === 0 ? resolvePromise() : reject(new Error(`child ${i} exited ${code}: ${stderr}`)));
    })),
  );
  const lines = readFileSync(concurrentFile, "utf8").trim().split("\n");
  assert.equal(lines.length, 5);
  for (const line of lines) assert.equal(JSON.parse(line).v, 1);
});

test("bounded reads cap tail bytes, scan entries, shelf search hits and verified sources", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Build a file larger than MAX_HISTORY_BYTES with > MAX_SCAN_ENTRIES records.
  const bigFile = join(dir, "big.jsonl");
  const rows: string[] = [];
  const totalRows = MAX_SCAN_ENTRIES + 1200;
  for (let i = 0; i < totalRows; i++) {
    rows.push(JSON.stringify({
      v: 1,
      at: "2026-12-13T12:00:00.000Z",
      by: "writer",
      platform: "x",
      status: "offered",
      point: `synthetic offer entry number ${i} covering topic padding ${"x".repeat(120)}`,
    }));
  }
  writeFileSync(bigFile, rows.join("\n") + "\n", { mode: 0o600 });
  assert.ok(statSync(bigFile).size > MAX_HISTORY_BYTES);

  const exec = makeDiskHarness(dir, { env: { TABOR_ANGLES_HISTORY: bigFile } });
  const recent = JSON.parse((await exec(["recent", "--limit", "5", "--json"])).out);
  assert.equal(recent.truncated, true);
  assert.equal(recent.shown, 5);
  assert.ok(recent.totalInWindow <= MAX_SCAN_ENTRIES);
  assert.match(recent.offers[0].point, new RegExp(`number ${totalRows - 1} `));

  // Verify shelf reads are bounded to 15 search hits and at most 3 verified candidates (uses+get each).
  const shelfCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const items = [ITEM1, ITEM2, ITEM3, ITEM4].map((id, idx) =>
    synthItem(id, `Design system empty states pattern ${idx}`),
  );
  const boundedExec = makeDiskHarness(dir, {
    env: { TABOR_ANGLES_HISTORY: bigFile },
    fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
      const { params } = JSON.parse(String(init?.body ?? ""));
      shelfCalls.push({ name: params.name, args: params.arguments });
      if (params.name === "shelf_search") return rpc({ mode: "word", hits: items.map((it, idx) => ({ item: it, score: 10 - idx })) });
      if (params.name === "shelf_uses") return rpc({ id: params.arguments.id, uses: [], total: params.arguments.id === ITEM1 ? 3 : 0 });
      if (params.name === "shelf_get") return rpc({ item: items.find(i => i.id === params.arguments.id) });
      throw new Error(`unexpected ${params.name}`);
    }) as typeof fetch,
  });

  const checked = JSON.parse((await boundedExec([
    "check",
    "--q", "design system",
    "--point", "document empty states pattern",
    "--json",
  ])).out);
  assert.equal(checked.decision, "ok");
  assert.equal(checked.sources.length, 3);
  assert.equal(shelfCalls[0]!.name, "shelf_search");
  assert.equal(shelfCalls[0]!.args.limit, 15);
  // 1 search + 3 * (uses + get) = 7 shelf calls maximum.
  assert.equal(shelfCalls.length, 7);
  // Fewer prior citations sort first (ITEM2 and ITEM3 have 0, ITEM1 has 3).
  assert.equal(checked.sources[2].id, ITEM1);
});

test("against the real shelf server: keeps shared kept items and excludes private or suggested items", async () => {
  const h = harness();
  try {
    const dir = makeTempDir();
    try {
      const writerKey = h.shelf.mintKey({ name: "writer-test", handle: "writer", scopes: ["shelf:read", "shelf:write"] });
      const writer = h.shelf.authenticate(writerKey)!;
      const keyFile = join(dir, "writer.key");
      writeFileSync(keyFile, `${writerKey}\n`, { mode: 0o600 });
      const history = join(dir, "offers.jsonl");

      const shared = h.shelf.save({
        actor: h.owner,
        text: "Design system empty states checklist prevents teams from rebuilding shared components.",
      });
      assert.ok(shared.item);

      const priv = h.shelf.save({
        actor: h.owner,
        text: "Design system empty states checklist private internal scratch.",
      });
      assert.ok(priv.item);
      h.shelf.setVisibility({ actor: h.owner, id: priv.item.id, visibility: "private" });

      const suggested = h.shelf.save({
        actor: writer,
        text: "Design system empty states checklist unkept suggestion.",
      });
      assert.ok(suggested.item);
      assert.equal(suggested.item.state, "suggested");

      const exec = makeDiskHarness(dir, {
        env: {
          TABOR_SHELF_URL: "http://shelf.example.test",
          TABOR_SHELF_KEY_FILE: keyFile,
          TABOR_ANGLES_HISTORY: history,
        },
        fetch: (async (url: string | URL | Request, init?: RequestInit) =>
          h.app.request(new URL(String(url)).pathname, init)) as unknown as typeof fetch,
      });

      // Record an unrelated prior offer so history is initialized.
      await exec([
        "record",
        "--point", "audit button spacing tokens across forms",
        "--platform", "x",
        "--status", "offered",
        "--by", "writer",
      ]);

      const res = JSON.parse((await exec([
        "check",
        "--q", "design system",
        "--point", "document empty states checklist",
        "--json",
      ])).out);
      assert.equal(res.decision, "ok");
      assert.equal(res.banner, BANNER);
      const ids = res.sources.map((s: { id: string }) => s.id);
      assert.deepEqual(ids, [shared.item.id]);
      const answer = "Design system empty states checklist for unfilled forms.";
      const { id } = h.shelf.saveTypedPage({ actor: h.researcher, page: {
        type: "research", title: "Design system empty states", answer, provider: "other",
        body: { findings: [{ claim: answer, evidence: "A phone test." }], unknowns: "Desktop", sources: [] },
      } });
      for (const enabled of [true, false]) {
        h.shelf.setPageReference({ actor: h.owner, id, enabled });
        const check = JSON.parse((await exec(["check", "--q", "design system", "--point", "document empty states checklist", "--json"])).out);
        assert.equal(check.sources.some((s: { id: string }) => s.id === id), enabled);
      }
      assert.ok(!ids.includes(priv.item.id));
      assert.ok(!ids.includes(suggested.item.id));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    h.app.page.shutdown();
    h.shelf.close();
  }
});

test("portable tabor-content skill smoke test passes when present", () => {
  const smoke = resolve(import.meta.dirname, "../skills/tabor-content/scripts/smoke.ts");
  if (!existsSync(smoke)) return;
  const res = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", smoke], { encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.match(res.stdout, /^PASS:/);
});
