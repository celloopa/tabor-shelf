// Self-contained opt-in smoke test for the tabor-content workflow.
// Uses synthetic fixtures and an in-memory shelf stub: zero network, zero live config or real records.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { angles, createDiskIo } from "../../../bin/angles.ts";
import { BANNER, run as runShelf } from "../../../bin/shelf.ts";

const KEY = "tsk_SyntheticSmokeKeyForLocalTestsOnly0123456789"; // Synthetic key fixture
const ITEM_SHARED = "01JZ0000000000000000000101";
const ITEM_RETRACTED = "01JZ0000000000000000000102";

function rpc(body: unknown): Response {
  return Response.json({
    jsonrpc: "2.0",
    id: 1,
    result: { content: [{ type: "text", text: JSON.stringify(body) }] },
  });
}

export async function runSmoke(): Promise<{ checks: number }> {
  const dir = mkdtempSync(join(tmpdir(), "tabor-content-smoke-"));
  const keyFile = join(dir, "writer.key");
  const history = join(dir, "offer-history.jsonl");
  writeFileSync(keyFile, `${KEY}\n`, { mode: 0o600 });

  const calls: Array<{ name: string; args: Record<string, unknown>; raw: string }> = [];
  const sharedItem = {
    id: ITEM_SHARED,
    kind: "link",
    state: "kept",
    visibility: "shared",
    url: "https://example.com/empty-states",
    title: "Design system empty states guide",
    description: "Document empty states before rebuilding shared components.",
    savers: [{ by: "owner", at: "2026-12-01T00:00:00.000Z", for: [], note: "clear examples" }],
    tags: [],
    enrichment: { state: "done" },
    classifiers: { type: "article", topics: ["design"], source: "example.com", why: "Practical empty state checklist." },
  };
  const retractedItem = {
    id: ITEM_RETRACTED,
    kind: "link",
    state: "kept",
    visibility: "shared",
    url: "https://example.com/retracted-note",
    title: "Design system empty states draft",
    description: "Empty states review note.",
    savers: [{ by: "owner", at: "2026-12-02T00:00:00.000Z", for: [], note: "draft" }],
    tags: [],
    enrichment: { state: "done" },
    classifiers: { type: "article", topics: ["design"], source: "example.com", why: "Retracted on fresh get." },
  };

  const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const raw = String(init?.body ?? "");
    const payload = JSON.parse(raw);
    const { name, arguments: args } = payload.params;
    calls.push({ name, args, raw });
    if (name === "shelf_search") return rpc({ mode: "word", hits: [{ item: sharedItem, score: 2 }, { item: retractedItem, score: 1 }] });
    if (name === "shelf_uses") return rpc({ id: args.id, uses: [], total: 0, life: { state: "unused", works: 0 } });
    if (name === "shelf_get") {
      if (args.id === ITEM_SHARED) return rpc({ item: sharedItem });
      if (args.id === ITEM_RETRACTED) return rpc({ item: { ...retractedItem, visibility: "private" } });
      return rpc({ id: args.id, notFound: true });
    }
    throw new Error(`Unexpected tool call: ${name}`);
  }) as typeof fetch;

  const fixedNow = () => new Date("2026-12-14T12:00:00.000Z");
  const baseEnv = {
    TABOR_SHELF_URL: "https://shelf.example.com/shelf",
    TABOR_SHELF_KEY_FILE: keyFile,
    TABOR_ANGLES_HISTORY: history,
  };

  async function execAngles(argv: string[]) {
    let out = "";
    let err = "";
    await angles(argv, createDiskIo({
      env: baseEnv,
      home: dir,
      fetch: mockFetch,
      now: fixedNow,
      out: s => { out += s; },
      err: s => { err += s; },
    }));
    return { out, err };
  }

  try {
    // 1. Missing history fails closed with zero shelf calls.
    await assert.rejects(
      () => execAngles(["check", "--q", "design system", "--point", "document empty states"]),
      /not found/,
    );
    assert.equal(calls.length, 0);

    // 2. Multiple agents record cross-platform offers into shared local history.
    const rec1 = await execAngles([
      "record",
      "--point", "teams recreate design system components without token guidance",
      "--platform", "linkedin",
      "--status", "declined",
      "--by", "editor",
      "--topic", "design system",
      "--work", "DRAFT-1",
      "--at", "2026-12-10T10:00:00.000Z",
    ]);
    assert.match(rec1.out, /Recorded local offer \(linkedin, declined, by editor\)/);

    const rec2 = await execAngles([
      "record",
      "--point", "audit spacing tokens before migrating card layouts",
      "--platform", "x",
      "--status", "offered",
      "--by", "researcher",
      "--topic", "design system",
      "--sources", ITEM_SHARED,
      "--at", "2026-12-12T10:00:00.000Z",
    ]);
    assert.match(rec2.out, /Recorded local offer \(x, offered, by researcher\)/);

    // Idempotent retry on same day does not duplicate.
    const dup = await execAngles([
      "record",
      "--point", "audit spacing tokens before migrating card layouts",
      "--platform", "x",
      "--status", "offered",
      "--by", "researcher",
      "--at", "2026-12-12T18:00:00.000Z",
    ]);
    assert.match(dup.out, /Already recorded/);
    assert.equal(statSync(history).mode & 0o777, 0o600);
    assert.equal(calls.length, 0);

    // 3. Bounded recent read shows both cross-platform offers newest first.
    const recent = await execAngles(["recent", "--days", "30", "--limit", "10", "--json"]);
    const recentJson = JSON.parse(recent.out);
    assert.equal(recentJson.shown, 2);
    assert.equal(recentJson.offers[0].platform, "x");
    assert.equal(recentJson.offers[1].platform, "linkedin");
    assert.equal(calls.length, 0);

    // 4. Inflected repeated claim is held locally with zero shelf calls.
    const held = await execAngles([
      "check",
      "--q", "design system",
      "--point", "recreating design system components missing token guidance",
    ]);
    assert.match(held.out, /^Hold for review\./);
    assert.match(held.out, /linkedin, declined/);
    assert.equal(calls.length, 0);

    // 5. Distinct claim on the same parent topic queries shelf with ONLY --q, excludes retracted item.
    const fresh = await execAngles([
      "check",
      "--q", "design system",
      "--point", "document empty states before rebuilding components",
    ]);
    assert.ok(fresh.out.includes(BANNER));
    assert.ok(fresh.out.includes(ITEM_SHARED));
    assert.ok(!fresh.out.includes(ITEM_RETRACTED));
    assert.deepEqual(calls.map(c => c.name), ["shelf_search", "shelf_uses", "shelf_get", "shelf_uses", "shelf_get"]);
    for (const c of calls) {
      assert.doesNotMatch(c.raw, /recreate|token guidance|DRAFT-1|linkedin|rebuilding/);
    }
    const jsonLine = fresh.out.trim().split("\n").at(-1)!;
    const verified = JSON.parse(jsonLine);
    assert.equal(verified.id, ITEM_SHARED);
    assert.equal(verified.recentOffers, 1);

    // 6. Existing shelf CLI works with the same credentials to inspect the verified original.
    let shelfOut = "";
    const status = await runShelf(["get", ITEM_SHARED], {
      env: baseEnv,
      home: dir,
      fetch: mockFetch,
      readFile: p => {
        if (p === keyFile) return `${KEY}\n`;
        throw new Error(`unexpected read ${p}`);
      },
      out: s => { shelfOut += s; },
      err: () => {},
    });
    assert.equal(status, 0);
    assert.ok(shelfOut.includes(ITEM_SHARED));

    return { checks: 6 };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try {
    const { checks } = await runSmoke();
    console.log(`PASS: tabor-content smoke test (${checks} checks, synthetic fixtures only, no network).`);
  } catch (e) {
    console.error(`FAIL: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}
