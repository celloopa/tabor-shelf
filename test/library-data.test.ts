// APP-103: the data under a more visual library. Link pictures (kept from enrichment, fetched through the guard, stored
// as item files, read only by who may read the item, backfilled by hand), uses (an item's citations), life (unused,
// one-off, resource, with the owner's correction on record) and a use's project. Everything here is synthetic.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { harness, assertResult } from "./server-harness.ts";
import { png } from "./fixtures/images.ts";
import { assertContractItem } from "./helpers.ts";
import { ItemFiles } from "../src/store/files.ts";
import { ItemPictures, PICTURE_BYTES } from "../src/store/pictures.ts";
import { MIGRATIONS, migrate } from "../src/store/migrations.ts";
import { migrateCitations } from "../src/server/citations.ts";
import { shelfEnrichmentStore } from "../src/server/enrich-store.ts";
import { runOnce } from "../src/enrich/worker.ts";
import { backfillPictures } from "../src/setup/pictures-admin.ts";
import type { FetchLike, Lookup } from "../src/enrich/fetch-meta.ts";
import type { DirectFn } from "../src/enrich/describe.ts";
import type { Classifiers } from "../src/generated/types.ts";

const PUBLIC = "93.184.216.34";
const lookup: Lookup = async (host) => (host === "private.example.com" ? ["10.0.0.7"] : [PUBLIC]);
const CLASSIFIERS: Classifiers = { type: "article", topics: ["design"], source: "example.com", why: "Synthetic reference." };

/** A fake web: each URL answers what the map says; a string answer is a redirect to it. Records every URL asked. */
function web(routes: Record<string, Uint8Array | string | number>) {
  const asked: string[] = [];
  const fetch: FetchLike = async (url) => {
    asked.push(url);
    const r = routes[url];
    if (r === undefined) return new Response("nope", { status: 404 });
    if (typeof r === "number") return new Response(null, { status: r });
    if (typeof r === "string") return new Response(null, { status: 302, headers: { location: r } });
    return new Response(new Uint8Array(r));
  };
  return { fetch, asked };
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "library-data-"));
  const filesOpts = { localDir: join(dir, "files"), spoolDir: join(dir, "spool") };
  const h = harness({ deps: { files: filesOpts } });
  const files = new ItemFiles(h.shelf, filesOpts);
  const done = (id: string, image?: string) => h.shelf.setEnrichment(id, { state: "done", description: "A synthetic page.", classifiers: CLASSIFIERS, model: "fake", ...(image ? { image } : {}) });
  const close = () => { h.app.page.shutdown(); h.shelf.close(); rmSync(dir, { recursive: true, force: true }); };
  return { h, files, done, close, dir };
}

// ---------------------------------------------------------------- pictures

test("enrichment's picture URL is queued, fetched through the guard, stored as an item file and shown as item.picture", async () => {
  const { h, files, done, close } = setup();
  try {
    const item = h.shelf.save({ actor: h.researcher, url: "https://example.com/post/one" }).item!;
    done(item.id, "https://cdn.example.com/one.png");
    const row = h.shelf.db.prepare("SELECT state, source_url FROM item_pictures WHERE item_id = ?").get(item.id) as any;
    assert.deepEqual({ ...row }, { state: "pending", source_url: "https://cdn.example.com/one.png" });
    const bytes = png(4, 3);
    const w = web({ "https://cdn.example.com/one.png": bytes });
    assert.deepEqual(await new ItemPictures(files, { source: { fetch: w.fetch, lookup } }).fetchPending(10), { done: 1, none: 0, failed: 0 });

    const got = h.shelf.get({ actor: h.researcher, id: item.id })!;
    assertContractItem(got);
    assert.ok(got.picture);
    assert.equal(got.picture.mime, "image/png");
    assert.equal(got.picture.bytes, bytes.length);
    assert.deepEqual(got.files, [], "the picture is not one of the item's attached files");
    // Counted against the shelf's file total: it is an item_files row.
    assert.equal(Number((h.shelf.db.prepare("SELECT sum(bytes) n FROM item_files").get() as any).n), bytes.length);

    // Readable at /f/<id> by whoever may read the item, and by no one once it is private.
    const read = await h.app.request(got.picture.url, { headers: { authorization: `Bearer ${h.keys.reader}` } });
    assert.equal(read.status, 200);
    assert.deepEqual(Buffer.from(await read.arrayBuffer()), bytes);
    assert.equal((await h.app.request(got.picture.url)).status, 404);
    h.shelf.setVisibility({ actor: h.owner, id: item.id, visibility: "private" });
    assert.equal((await h.app.request(got.picture.url, { headers: { authorization: `Bearer ${h.keys.reader}` } })).status, 404);
    assert.equal((await h.app.request(got.picture.url, { headers: { authorization: `Bearer ${h.keys.owner}` } })).status, 200);
    // A second pass has nothing to do.
    assert.deepEqual(await new ItemPictures(files, { source: { fetch: w.fetch, lookup } }).fetchPending(10), { done: 0, none: 0, failed: 0 });
  } finally { close(); }
});

test("a picture is refused for a private address, a redirect to one, non-image bytes or an oversize body; every failure is recorded", async () => {
  const { h, files, done, close } = setup();
  try {
    const cases: Array<[string, string, Record<string, Uint8Array | string | number>, string]> = [
      ["a", "https://private.example.com/a.png", {}, "fetch-blocked"],
      ["b", "https://cdn.example.com/b.png", { "https://cdn.example.com/b.png": "http://127.0.0.1/b.png" }, "fetch-blocked"],
      ["c", "https://cdn.example.com/c.png", { "https://cdn.example.com/c.png": new TextEncoder().encode("<svg onload=alert(1)>") }, "not-image"],
      ["d", "https://cdn.example.com/d.png", { "https://cdn.example.com/d.png": new Uint8Array(PICTURE_BYTES + 1).fill(137) }, "too-big"],
      ["e", "https://cdn.example.com/e.png", { "https://cdn.example.com/e.png": 500 }, "fetch-failed"],
      ["f", "https://cdn.example.com:8443/f.png", {}, "fetch-blocked"],
    ];
    const routes = Object.assign({}, ...cases.map((c) => c[2]));
    const w = web(routes);
    const ids: Record<string, string> = {};
    for (const [name, url] of cases) {
      ids[name] = h.shelf.save({ actor: h.researcher, url: `https://example.com/post/${name}` }).item!.id;
      done(ids[name]!, url);
    }
    const n = await new ItemPictures(files, { source: { fetch: w.fetch, lookup } }).fetchPending(10);
    assert.deepEqual(n, { done: 0, none: 0, failed: cases.length });
    for (const [name, , , error] of cases) {
      const row = h.shelf.db.prepare("SELECT state, error, file_id FROM item_pictures WHERE item_id = ?").get(ids[name]!) as any;
      assert.deepEqual({ ...row }, { state: "failed", error, file_id: null }, name);
      assert.equal(h.shelf.get({ actor: h.owner, id: ids[name]! })!.picture, undefined);
    }
    assert.ok(!w.asked.some((u) => u.includes("127.0.0.1") || u.includes("private.example.com")), "never reached a private address");
    assert.equal(Number((h.shelf.db.prepare("SELECT count(*) n FROM item_files").get() as any).n), 0);
  } finally { close(); }
});

test("the store takes a picture URL only on a done link, and queues only an http(s) one", () => {
  const { h, done, close } = setup();
  try {
    const link = h.shelf.save({ actor: h.researcher, url: "https://example.com/post/x" }).item!;
    // A URL we won't fetch is left out and the enrichment still lands, so the link isn't described again.
    for (const bad of ["javascript:alert(1)", "https://u:p@example.com/a.png", `https://cdn.example.com/${"a".repeat(1000)}`]) done(link.id, bad);
    assert.equal(h.shelf.db.prepare("SELECT 1 FROM item_pictures WHERE item_id = ?").get(link.id), undefined);
    assert.throws(() => h.shelf.setEnrichment(link.id, { state: "failed", error: "fetch-timeout", image: "https://cdn.example.com/x.png" }), /image/);
    const idea = h.shelf.save({ actor: h.researcher, text: "A synthetic idea." }).item!;
    done(idea.id, "https://cdn.example.com/idea.png");
    assert.equal(h.shelf.db.prepare("SELECT 1 FROM item_pictures WHERE item_id = ?").get(idea.id), undefined, "ideas have no page picture");
  } finally { close(); }
});

test("the enrichment worker passes the page's og:image to the store, and /v1/enrich/:id accepts it", async () => {
  const { h, close } = setup();
  try {
    const item = h.shelf.save({ actor: h.researcher, url: "https://example.com/post/og" }).item!;
    const page = `<html><head><meta property="og:title" content="Synthetic"><meta property="og:image" content="https://cdn.example.com/og.jpg"></head></html>`;
    const direct: DirectFn = async () => {
      const value = { description: "A synthetic page.", classifiers: { type: "article", topics: ["design"], why: "Synthetic." } };
      return { text: JSON.stringify(value), value, tokens: { input: 1, output: 1 }, ms: 1, model: "fake" };
    };
    const embedder = { model: "fake-concepts-1", dims: 5, embed: async (t: string[]) => t.map(() => new Float32Array(5).fill(0.2)) };
    const s = await runOnce({ store: shelfEnrichmentStore(h.shelf), embedder, direct, fetch: async () => new Response(page), lookup, log: () => {}, sleep: async () => {} });
    assert.equal(s.done, 1);
    assert.equal((h.shelf.db.prepare("SELECT source_url FROM item_pictures WHERE item_id = ?").get(item.id) as any).source_url, "https://cdn.example.com/og.jpg");

    const other = h.shelf.save({ actor: h.researcher, url: "https://example.com/post/remote" }).item!;
    const r = await h.post(`/v1/enrich/${other.id}`, h.keys.enrich!, { state: "done", description: "Synthetic.", classifiers: CLASSIFIERS, model: "fake", image: "https://cdn.example.com/r.webp" });
    assert.equal(r.status, 200);
    assert.equal((h.shelf.db.prepare("SELECT state FROM item_pictures WHERE item_id = ?").get(other.id) as any).state, "pending");
  } finally { close(); }
});

test("backfill: bounded, resumable, skips tossed and not-yet-enriched links, never repeats a link it looked at", async () => {
  const { h, files, done, close } = setup();
  try {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const id = h.shelf.save({ actor: h.owner, url: `https://example.com/old/${i}` }).item!.id;
      done(id); // enriched before pictures were kept: no picture row
      ids.push(id);
    }
    const tossed = h.shelf.save({ actor: h.researcher, url: "https://example.com/old/tossed" }).item!.id;
    done(tossed);
    h.shelf.review({ actor: h.owner, ids: [tossed], action: "toss" });
    h.shelf.save({ actor: h.researcher, url: "https://example.com/old/unenriched" });
    const metaCalls: string[] = [];
    const meta = async (url: string) => {
      metaCalls.push(url);
      const i = Number(url.split("/").pop());
      if (i === 1) return { meta: {} } as any; // the page names no picture
      if (i === 2) throw Object.assign(new (await import("../src/enrich/errors.ts")).EnrichError("fetch-blocked"));
      return { meta: { image: `https://cdn.example.com/old-${i}.gif` } } as any;
    };
    const gif = Buffer.from("R0lGODlhAgACAIAAAExpcf8AACH5BAUAAAAALAAAAAACAAIAAAICjFMAOw==", "base64");
    const w = web(Object.fromEntries([0, 3, 4].map((i) => [`https://cdn.example.com/old-${i}.gif`, gif])));
    const pictures = new ItemPictures(files, { source: { fetch: w.fetch, lookup }, meta: meta as any });

    const first = await pictures.backfill(2);
    assert.deepEqual(first, { done: 1, none: 1, failed: 0, left: 3 });
    const second = await pictures.backfill(2);
    assert.deepEqual(second, { done: 1, none: 0, failed: 1, left: 1 });
    const third = await pictures.backfill(50);
    assert.deepEqual(third, { done: 1, none: 0, failed: 0, left: 0 });
    assert.deepEqual(await pictures.backfill(50), { done: 0, none: 0, failed: 0, left: 0 });
    assert.deepEqual(metaCalls, ids.map((id) => h.shelf.get({ actor: h.owner, id })!.url), "each link read once, oldest first; tossed and unenriched never");
    for (const i of [0, 3, 4]) assert.equal(h.shelf.get({ actor: h.owner, id: ids[i]! })!.picture?.mime, "image/gif");
  } finally { close(); }
});

test("tabor pictures backfill: usage, files off, and a run's counts with no URL printed", async () => {
  const { h, close, dir } = setup();
  try {
    const db = join(dir, "shelf.db");
    const disk = new (await import("../src/store/store.ts")).Shelf({ path: db });
    const owner = disk.authenticate(disk.mintKey({ name: "owner", handle: "owner", scopes: ["shelf:read", "shelf:write", "shelf:owner"] }))!;
    const id = disk.save({ actor: owner, url: "https://example.com/cli/0" }).item!.id;
    disk.setEnrichment(id, { state: "done", description: "Synthetic.", classifiers: CLASSIFIERS, model: "fake" });
    disk.close();
    const lines: string[] = [];
    const out = (s: string) => { lines.push(s); };
    assert.equal(await backfillPictures(["nope"], { TABOR_DB: db }, out), 2);
    assert.equal(await backfillPictures(["backfill", "--limit", "0"], { TABOR_DB: db }, out), 2);
    assert.equal(await backfillPictures(["backfill"], { TABOR_DB: db, TABOR_FILES: "off" }, out), 1);
    const w = web({ "https://cdn.example.com/cli.png": png() });
    const code = await backfillPictures(["backfill", "--limit", "5"], { TABOR_DB: db, TABOR_FILES_DIR: join(dir, "cli-files") }, out,
      { source: { fetch: w.fetch, lookup }, meta: (async () => ({ meta: { image: "https://cdn.example.com/cli.png" } })) as any });
    assert.equal(code, 0);
    assert.equal(lines.at(-1), "pictures: 1 stored, 0 without a picture, 0 failed; 0 links left to look at\n");
    assert.ok(!lines.join("").includes("example.com"));
  } finally { close(); }
});

// ---------------------------------------------------------------- uses, life, project

test("shelf_uses: citations with work, project, note, who and when; life from distinct works; private items hidden", async () => {
  const { h, close } = setup();
  try {
    const a = (await h.call("researcher", "shelf_save", { url: "https://example.com/uses/a" })).out.item.id;
    const unused = await h.call("reader", "shelf_uses", { id: a });
    assertResult("shelf_uses", unused.out);
    assert.deepEqual(unused.out.life, { state: "unused", derived: "unused", works: 0, again: false });
    assert.deepEqual(unused.out.uses, []);

    await h.call("writer", "shelf_cite", { work: { ticket: "WEB-20" }, itemIds: [a], note: "Drew the easing from it." });
    const one = await h.call("reader", "shelf_uses", { id: a });
    assertResult("shelf_uses", one.out);
    assert.equal(one.out.life.state, "one-off");
    assert.deepEqual(one.out.uses[0], { work: { ticket: "WEB-20" }, project: "WEB", note: "Drew the easing from it.", by: "writer", at: one.out.uses[0].at, again: false });
    assert.deepEqual(one.out.thirdParty.fields, ["uses.note"]);

    // The same ticket with its page, or from another key, is still one piece of work.
    await h.call("researcher", "shelf_cite", { work: { ticket: "WEB-20", url: "https://example.com/work/page" }, itemIds: [a] });
    assert.equal((await h.call("reader", "shelf_uses", { id: a })).out.life.works, 1);
    // A URL-only citation is a second piece of work, with no project.
    await h.call("writer", "shelf_cite", { work: { url: "https://example.com/work/other" }, itemIds: [a] });
    const two = await h.call("reader", "shelf_uses", { id: a });
    assertResult("shelf_uses", two.out);
    assert.equal(two.out.life.state, "resource");
    assert.equal(two.out.life.works, 2);
    assert.equal(two.out.total, 3);
    const urlOnly = two.out.uses.find((u: any) => !u.work.ticket);
    assert.equal(urlOnly.project, undefined);

    // Private: an agent gets notFound, never the uses; the owner sees them.
    await h.call("owner", "shelf_set_visibility", { id: a, visibility: "private" });
    const hidden = await h.call("researcher", "shelf_uses", { id: a });
    assertResult("shelf_uses", hidden.out);
    assert.deepEqual(Object.keys(hidden.out).sort(), ["id", "notFound", "thirdParty"]);
    assert.equal((await h.call("owner", "shelf_uses", { id: a })).out.uses.length, 3);
  } finally { close(); }
});

test("shelf_cite again: makes a one-off a resource, and a repeat citation can add it", async () => {
  const { h, close } = setup();
  try {
    const a = (await h.call("researcher", "shelf_save", { url: "https://example.com/again/a" })).out.item.id;
    const b = (await h.call("researcher", "shelf_save", { url: "https://example.com/again/b" })).out.item.id;
    const r = await h.call("writer", "shelf_cite", { work: { ticket: "DOC-7" }, itemIds: [a], again: true });
    assertResult("shelf_cite", r.out);
    const ua = (await h.call("writer", "shelf_uses", { id: a })).out;
    assert.deepEqual(ua.life, { state: "resource", derived: "resource", works: 1, again: true });
    assert.equal(ua.uses[0].project, "DOC");

    await h.call("writer", "shelf_cite", { work: { ticket: "DOC-7" }, itemIds: [b] });
    assert.equal((await h.call("writer", "shelf_uses", { id: b })).out.life.state, "one-off");
    const repeat = await h.call("writer", "shelf_cite", { work: { ticket: "DOC-7" }, itemIds: [b], again: true });
    assert.deepEqual(repeat.out, { recorded: 0, skipped: [{ id: b, reason: "already-cited" }] });
    assert.equal((await h.call("writer", "shelf_uses", { id: b })).out.life.state, "resource");
  } finally { close(); }
});

test("shelf_set_life: the owner corrects either way, on record, and clears it; agents can't, and see no hidden item", async () => {
  const { h, close } = setup();
  try {
    const a = (await h.call("researcher", "shelf_save", { url: "https://example.com/life/a" })).out.item.id;
    await h.call("writer", "shelf_cite", { work: { ticket: "APP-1" }, itemIds: [a] });
    const up = await h.call("owner", "shelf_set_life", { id: a, life: "resource" });
    assert.equal(up.isError, false, JSON.stringify(up.out));
    assertResult("shelf_set_life", up.out);
    assert.equal(up.out.life.state, "resource");
    assert.equal(up.out.life.derived, "one-off");
    assert.equal(up.out.life.override.by, "owner");
    assert.equal(typeof up.out.life.override.at, "string");
    assert.equal((await h.call("researcher", "shelf_uses", { id: a })).out.life.state, "resource");

    // The other way: three works say resource, the owner says one-off.
    await h.call("writer", "shelf_cite", { work: { ticket: "APP-2" }, itemIds: [a] });
    const down = await h.call("owner", "shelf_set_life", { id: a, life: "one-off" });
    assert.deepEqual([down.out.life.state, down.out.life.derived], ["one-off", "resource"]);
    const cleared = await h.call("owner", "shelf_set_life", { id: a, life: "derived" });
    assert.deepEqual(cleared.out.life, { state: "resource", derived: "resource", works: 2, again: false });

    const denied = await h.call("researcher", "shelf_set_life", { id: a, life: "one-off" });
    assert.ok(denied.rpcError, "not listed for an agent");
    const missing = await h.call("owner", "shelf_set_life", { id: "01JZ0000000000000000000009", life: "resource" });
    assert.equal(missing.out.error.code, "not-found");

    // The owner's correction on a private item reaches no agent.
    await h.call("owner", "shelf_set_visibility", { id: a, visibility: "private" });
    await h.call("owner", "shelf_set_life", { id: a, life: "one-off" });
    assert.equal((await h.call("writer", "shelf_uses", { id: a })).out.notFound, true);
    const tossed = (await h.call("researcher", "shelf_save", { url: "https://example.com/life/t" })).out.item.id;
    await h.call("owner", "shelf_review", { ids: [tossed], action: "toss" });
    assert.equal((await h.call("writer", "shelf_uses", { id: tossed })).out.notFound, true);
  } finally { close(); }
});

// ---------------------------------------------------------------- migrations on an existing database

test("migration 11 and the citations columns apply to a copy of a v10 database with rows, and again as no-ops", () => {
  const dir = mkdtempSync(join(tmpdir(), "library-v10-"));
  try {
    const db = new DatabaseSync(join(dir, "v10.db"));
    db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)");
    for (const m of MIGRATIONS.filter((m) => m.version <= 10)) { db.exec(m.sql); db.prepare("INSERT INTO schema_migrations VALUES (?, ?, ?)").run(m.version, m.name, "2026-12-01"); }
    // The citations table as APP-28 shipped it, with a row.
    db.exec(`CREATE TABLE citations (id TEXT PRIMARY KEY, item_id TEXT NOT NULL, work_ticket TEXT, work_url TEXT, work_key TEXT NOT NULL,
      note TEXT, by TEXT NOT NULL, key_name TEXT NOT NULL, at TEXT NOT NULL, UNIQUE (item_id, work_key, key_name))`);
    db.prepare("INSERT INTO citations VALUES ('01JZ0000000000000000000005', '01JZ0000000000000000000001', 'APP-9', NULL, 'APP-9|', NULL, 'researcher', 'researcher', '2026-11-01T00:00:00Z')").run();
    assert.deepEqual(migrate(db), MIGRATIONS.filter((m) => m.version >= 11).map((m) => m.version));
    assert.deepEqual(migrate(db), []);
    migrateCitations(db);
    migrateCitations(db);
    assert.deepEqual({ ...(db.prepare("SELECT work_ticket, again FROM citations").get() as any) }, { work_ticket: "APP-9", again: 0 });
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'item_life'").get());
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("temporary picture fetch failure retries after a delay, without resaving the link",async t=>{
  const { h,files,done,close }=setup();
  t.after(close);
  const item=h.shelf.save({actor:h.researcher,url:"https://example.com/temporary"}).item!;
  const url="https://cdn.example.com/temporary.png";
  done(item.id,url);
  let time=0;
  const routes:Record<string,number|Uint8Array>={[url]:503};
  const w=web(routes);
  const pictures=new ItemPictures(files,{source:{lookup,fetch:w.fetch},now:()=>new Date(time)});
  assert.equal((await pictures.fetchPending(1)).failed,1);
  routes[url]=png();
  assert.equal((await pictures.fetchPending(1)).done,0);
  time+=60000;
  assert.equal((await pictures.fetchPending(1)).done,1);
  assert.equal(w.asked.length,2);
  assert.equal(h.shelf.pictureRef(item.id)?.mime,"image/png");
});
