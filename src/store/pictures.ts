// Link preview pictures (APP-103). Enrichment finds a link's picture URL in its page's metadata (fetch-meta's `image`)
// and the store queues it (item_pictures, pending). Here the picture itself is fetched through the same guard as
// every enrichment fetch (public http(s) on 80/443, no login, no private or internal address, checked again on each of
// at most 3 redirects), capped at PICTURE_BYTES, kept only when its first bytes are PNG, JPEG, WebP or GIF, and stored
// as an item file (src/store/files.ts), so /f/<id> serves it to whoever may read the item and it counts against the
// shelf's file total. The bytes are other people's content: stored and served, never read for meaning.
//
// fetchPending runs on new links (the server's picture pass). backfill looks back at links enriched before this
// existed: an explicit command (`tabor pictures backfill`), bounded by --limit, resumable because every item it looks
// at gets a row, and never run on deploy. Transient fetches retry twice. Bad media and blocked URLs stay failed. A
// failure of the shelf's storage leaves it pending. Logs carry no URL.
import { EnrichError } from "../enrich/errors.ts";
import { fetchMeta, guardedStream, type FetchDeps } from "../enrich/fetch-meta.ts";
import type { ItemFiles } from "./files.ts";
import { decodesImage, imageMime } from "./media.ts";
import { ShelfError } from "./store.ts";

export const PICTURE_BYTES = 5_000_000;
const PICTURE_TIMEOUT_MS = 15_000;
const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };

export interface PictureDeps { source?: FetchDeps | undefined; meta?: typeof fetchMeta | undefined; now?: (() => Date) | undefined }
export interface PictureCounts { done: number; none: number; failed: number }

/** The body of a guarded response, up to cap bytes; null when it runs past the cap. */
async function capped(body: ReadableStream<Uint8Array> | null, cap: number): Promise<Uint8Array | null> {
  if (!body) return new Uint8Array();
  const reader = body.getReader(), parts: Uint8Array[] = [];
  let n = 0;
  try {
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      n += r.value.length;
      if (n > cap) return null;
      parts.push(r.value);
    }
  } finally { void reader.cancel().catch(() => {}); }
  return Buffer.concat(parts);
}

export class ItemPictures {
  readonly files: ItemFiles;
  private readonly deps: PictureDeps;
  constructor(files: ItemFiles, deps: PictureDeps = {}) { this.files = files; this.deps = deps; }
  private get db() { return this.files.shelf.db; }
  private iso(): string { return (this.deps.now?.() ?? new Date()).toISOString(); }
  private fail(item: string, error: string): void {
    const now = this.deps.now?.() ?? new Date();
    this.db.prepare(`UPDATE item_pictures SET state='failed', error=?, at=?, failures=failures+1,
      retry_at=? + (failures+1)*60000 WHERE item_id=? AND state='pending'`).run(error, now.toISOString(), now.getTime(), item);
  }

  /** Fetches and stores one pending picture; answers its final state. Never throws for the picture's own failure. */
  private async fetchOne(item: string, url: string): Promise<"done" | "failed"> {
    let bytes: Uint8Array | null;
    try {
      const r = await guardedStream(url, { ...this.deps.source, timeoutMs: this.deps.source?.timeoutMs ?? PICTURE_TIMEOUT_MS });
      bytes = await capped(r.body, PICTURE_BYTES);
    } catch (e) {
      this.fail(item, e instanceof EnrichError && e.code === "fetch-blocked" ? "fetch-blocked" : "fetch-failed");
      return "failed";
    }
    if (!bytes) { this.fail(item, "too-big"); return "failed"; }
    const mime = imageMime(bytes.subarray(0, 12));
    if (!mime || !await decodesImage(bytes, mime)) { this.fail(item, "not-image"); return "failed"; }
    try {
      await this.files.storePicture(item, bytes, mime, EXT[mime]!, url);
      return "done";
    } catch (e) {
      if (e instanceof ShelfError && e.code === "conflict") return "done";
      // The shelf's own storage failed, not the picture: it stays pending for a later pass.
      return "failed";
    }
  }

  /** Pictures enrichment queued, oldest first, up to limit; tossed items wait. */
  async fetchPending(limit: number): Promise<PictureCounts> {
    this.files.enabled();
    this.db.prepare(`UPDATE item_pictures SET state='pending', error=NULL WHERE state='failed'
      AND source_url IS NOT NULL AND error='fetch-failed' AND failures BETWEEN 1 AND 2 AND retry_at<=?`)
      .run((this.deps.now?.() ?? new Date()).getTime());
    const rows = this.db.prepare(`SELECT p.item_id, p.source_url FROM item_pictures p JOIN items i ON i.id = p.item_id
      WHERE p.state = 'pending' AND i.state <> 'tossed' ORDER BY p.at, p.item_id LIMIT ?`).all(limit) as Array<{ item_id: string; source_url: string }>;
    const out: PictureCounts = { done: 0, none: 0, failed: 0 };
    for (const r of rows) out[await this.fetchOne(r.item_id, r.source_url)]++;
    return out;
  }

  /** Links enriched before pictures were kept, oldest first, up to limit: each one's page is read again for its
   * picture URL, then the picture is fetched. Every link looked at gets a row, so the next run starts after it. */
  async backfill(limit: number): Promise<PictureCounts & { left: number }> {
    this.files.enabled();
    const out = { ...(await this.fetchPending(limit)), left: 0 };
    const rest = limit - out.done - out.failed;
    const rows = rest <= 0 ? [] : this.db.prepare(`SELECT id, url FROM items WHERE kind = 'link' AND state <> 'tossed'
      AND enrichment_state = 'done' AND id NOT IN (SELECT item_id FROM item_pictures) ORDER BY seq LIMIT ?`).all(rest) as Array<{ id: string; url: string }>;
    for (const r of rows) {
      let image: string | undefined, error: string | undefined;
      try { image = (await (this.deps.meta ?? fetchMeta)(r.url, this.deps.source ?? {})).meta.image; }
      catch (e) { error = e instanceof EnrichError ? e.code : "fetch-failed"; }
      const ins = this.db.prepare("INSERT INTO item_pictures (item_id, state, source_url, error, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (item_id) DO NOTHING");
      if (error) { ins.run(r.id, "failed", null, error, this.iso()); out.failed++; continue; }
      if (!image) { ins.run(r.id, "none", null, null, this.iso()); out.none++; continue; }
      if (Number(ins.run(r.id, "pending", image, null, this.iso()).changes) === 0) continue;
      out[await this.fetchOne(r.id, image)]++;
    }
    out.left = Number((this.db.prepare(`SELECT count(*) AS n FROM items WHERE kind = 'link' AND state <> 'tossed'
      AND enrichment_state = 'done' AND id NOT IN (SELECT item_id FROM item_pictures WHERE state <> 'pending')`).get() as { n: number }).n);
    return out;
  }
}
