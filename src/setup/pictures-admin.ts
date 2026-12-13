// `tabor pictures backfill [--limit N] [--db path]` (APP-103): fetches the preview pictures of links enriched before the
// shelf kept them, on the shelf's own db and file storage. Bounded (50 links by default, at most 1,000 a run),
// resumable (each link looked at is recorded, so the next run carries on), and only ever run by hand: never on deploy.
// Prints counts only, never a URL.
import { parseArgs } from "node:util";
import { ItemFiles } from "../store/files.ts";
import { ItemPictures, type PictureDeps } from "../store/pictures.ts";
import { Shelf } from "../store/store.ts";
import { dbPath, storageOptions } from "./config.ts";

const USAGE = "usage: tabor pictures backfill [--limit N] [--db path]";

export async function backfillPictures(argv: string[], env: NodeJS.ProcessEnv = process.env, out: (s: string) => void = (s) => { process.stdout.write(s); }, deps: PictureDeps = {}): Promise<number> {
  let values: { limit?: string | undefined; db?: string | undefined }, positionals: string[];
  try { ({ values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { limit: { type: "string" }, db: { type: "string" } } })); }
  catch { out(`${USAGE}\n`); return 2; }
  const limit = Number(values.limit ?? 50);
  if (positionals[0] !== "backfill" || positionals.length !== 1 || !Number.isInteger(limit) || limit < 1 || limit > 1000) { out(`${USAGE}\n`); return 2; }
  const db = values.db ?? dbPath(env);
  const shelf = new Shelf({ path: db });
  try {
    const files = new ItemFiles(shelf, storageOptions(env, db));
    if (!files.driver) { out("tabor: files are off, so pictures can't be stored\n"); return 1; }
    const n = await new ItemPictures(files, deps).backfill(limit);
    out(`pictures: ${n.done} stored, ${n.none} without a picture, ${n.failed} failed; ${n.left} links left to look at\n`);
    return 0;
  } finally { shelf.close(); }
}
