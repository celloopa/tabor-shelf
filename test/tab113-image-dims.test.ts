// APP-113: stored image dimensions for layout-stable cards (unit + HTTP, public-safe).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import sharp from "sharp";
import { createPage } from "../src/server/page/index.ts";
import { ItemFiles } from "../src/store/files.ts";
import { MIGRATIONS, migrate } from "../src/store/migrations.ts";
import { fakeEmbedder, makeShelf, pageClient } from "./helpers.ts";

const NOW = Date.parse("2026-12-01T12:00:00Z");

async function pngBytes(width: number, height: number): Promise<Uint8Array> {
  return new Uint8Array(await sharp({
    create: { width, height, channels: 3, background: { r: 64, g: 128, b: 192 } },
  }).png().toBuffer());
}

async function jpegBytes(width: number, height: number): Promise<Uint8Array> {
  return new Uint8Array(await sharp({
    create: { width, height, channels: 3, background: { r: 192, g: 96, b: 64 } },
  }).jpeg().toBuffer());
}

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

test("APP-113 migration v21 is strictly additive and idempotent on a v20 database", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)");
    for (const m of MIGRATIONS.filter((x) => x.version <= 20)) {
      db.exec(m.sql);
      db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)").run(m.version, m.name, "2026-11-01T00:00:00Z");
    }
    // Seed a legacy item and file before v21 runs.
    db.prepare(
      "INSERT INTO items (id, kind, state, text, visibility, created_at, updated_at) VALUES (?, 'idea', 'suggested', 'legacy note', 'shared', ?, ?)",
    ).run("01ARZ3NDEKTSV4RRFFQ69G5FAV", "2026-11-01T00:00:00Z", "2026-11-01T00:00:00Z");
    db.prepare(
      "INSERT INTO item_files (id, item_id, r2_key, mime, bytes, sha256, source_url, added_by, added_at) VALUES (?, ?, ?, 'image/png', 100, ?, NULL, 'owner', ?)",
    ).run("01ARZ3NDEKTSV4RRFFQ69G5FAW", "01ARZ3NDEKTSV4RRFFQ69G5FAV", "items/a/b.png", "a".repeat(64), "2026-11-01T00:00:00Z");

    const applied = migrate(db, () => new Date(NOW));
    assert.deepEqual(applied, [21]);
    assert.deepEqual(migrate(db, () => new Date(NOW)), []);

    const itemRow = db.prepare("SELECT image_width, image_height FROM items WHERE id = ?").get("01ARZ3NDEKTSV4RRFFQ69G5FAV") as {
      image_width: number | null; image_height: number | null;
    };
    assert.equal(itemRow.image_width, null);
    assert.equal(itemRow.image_height, null);

    const fileRow = db.prepare("SELECT width, height FROM item_files WHERE id = ?").get("01ARZ3NDEKTSV4RRFFQ69G5FAW") as {
      width: number | null; height: number | null;
    };
    assert.equal(fileRow.width, null);
    assert.equal(fileRow.height, null);
  } finally {
    db.close();
  }
});

test("APP-113 attaching PNG/JPEG and caching link pictures stores exact dimensions and renders width/height cleanly under CSP", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "tabor-tab113-dims-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const fx = makeShelf({ embedder: fakeEmbedder(), now: () => new Date(NOW) });
  t.after(() => fx.shelf.close());
  const files = new ItemFiles(fx.shelf, { localDir: join(dir, "files"), spoolDir: join(dir, "spool"), now: () => NOW });
  const writerKey = fx.shelf.mintKey({ name: "uploader", handle: "uploader", scopes: ["shelf:read", "shelf:write"] });
  const writer = fx.shelf.authenticate(writerKey)!;

  // 1. PNG attachment on a suggested note
  const pngItem = fx.shelf.save({ actor: writer, text: "PNG visual reference" }).item!;
  const pngFile = await files.attach(writer, pngItem.id, streamOf(await pngBytes(640, 480)));

  // 2. JPEG attachment on a suggested note
  const jpgItem = fx.shelf.save({ actor: writer, text: "JPEG portrait reference" }).item!;
  const jpgFile = await files.attach(writer, jpgItem.id, streamOf(await jpegBytes(320, 512)));

  // 3. Cached link preview picture via storePicture
  const linkItem = fx.shelf.save({ actor: writer, url: "https://example.com/picture-article" }).item!;
  fx.shelf.setEnrichment(linkItem.id, {
    state: "done",
    title: "Link with preview image",
    description: "Synthetic link description.",
    image: "https://example.com/preview.png",
    classifiers: { type: "article", topics: ["design"], source: "example.com", why: "Synthetic." },
  });
  const picId = await files.storePicture(linkItem.id, await pngBytes(800, 450), "image/png", "png", "https://example.com/preview.png");

  // 4. Legacy item with NULL dimensions in item_files
  const legacyItem = fx.shelf.save({ actor: writer, text: "Legacy image without dimensions" }).item!;
  const legacyFileId = "01ARZ3NDEKTSV4RRFFQ69G5FZZ";
  fx.shelf.db.prepare(
    "INSERT INTO item_files (id, item_id, r2_key, mime, bytes, sha256, source_url, added_by, added_at, width, height) VALUES (?, ?, ?, 'image/png', 120, ?, NULL, 'writer', ?, NULL, NULL)",
  ).run(legacyFileId, legacyItem.id, `items/${legacyItem.id}/${legacyFileId}.png`, "b".repeat(64), new Date(NOW).toISOString());

  // Verify DB persistence and store readback
  const dims = fx.shelf.fileDimensions([pngFile.id, jpgFile.id, picId, legacyFileId]);
  assert.deepEqual(dims.get(pngFile.id), { width: 640, height: 480 });
  assert.deepEqual(dims.get(jpgFile.id), { width: 320, height: 512 });
  assert.deepEqual(dims.get(picId), { width: 800, height: 450 });
  assert.equal(dims.has(legacyFileId), false);

  const itemDims = fx.shelf.itemImageDimensions([pngItem.id, jpgItem.id, linkItem.id, legacyItem.id]);
  assert.deepEqual(itemDims.get(pngItem.id), { width: 640, height: 480 });
  assert.deepEqual(itemDims.get(jpgItem.id), { width: 320, height: 512 });
  assert.deepEqual(itemDims.get(linkItem.id), { width: 800, height: 450 });
  assert.equal(itemDims.has(legacyItem.id), false);

  // Verify card HTML rendering & CSP compliance
  const page = createPage({ shelf: fx.shelf, now: () => NOW, timers: false, log: () => {} });
  t.after(() => page.shutdown());
  const client = pageClient(page, fx.keys.owner!);
  const s = await client.session();
  const res = await client.req("/?view=all&state=suggested", { cookie: s.cookie });
  assert.equal(res.status, 200);

  const csp = res.headers.get("content-security-policy") ?? "";
  assert.match(csp, /style-src 'self'/);
  assert.doesNotMatch(csp, /unsafe-inline/);

  const html = await res.text();
  assert.match(html, new RegExp(`<img src="/f/${pngFile.id}" width="640" height="480" alt=""`));
  assert.match(html, new RegExp(`<img src="/f/${jpgFile.id}" width="320" height="512" alt=""`));
  assert.match(html, new RegExp(`<img src="/f/${picId}" width="800" height="450" alt=""`));
  // Legacy item omits width/height cleanly
  assert.match(html, new RegExp(`<img src="/f/${legacyFileId}" alt=""`));
  assert.doesNotMatch(html, new RegExp(`<img src="/f/${legacyFileId}"[^>]*\\bwidth=`));
  // Zero inline style attributes on card images (CSP style-src 'self')
  assert.doesNotMatch(html, /<img\b[^>]*\bstyle=/);
});
