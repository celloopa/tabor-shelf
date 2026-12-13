// A typed research page read as data (APP-118): its findings with their evidence and sources, the unknowns, figure
// captions and the page's version, for shelf_get and for citing one finding exactly. Read only through the store's
// page filter (Shelf.getPage), so a page-only key reads its own pages, a summary-only key none, a revoked key nothing.
// Never a prototype bundle; never in a list, a summary, search or context.
import { createHash } from "node:crypto";
import type { ResearchPageBody, ShelfResearch } from "../generated/types.ts";
import { ShelfError, type Actor, type Shelf } from "../store/index.ts";

export interface CurrentPage {
  version: number;
  /** The research body at this version, or null when the page is not (or no longer) a research page. */
  body: ResearchPageBody | null;
}

/** The page at its current version, or null when this key can't read a page by that id. */
export function currentPage(shelf: Shelf, actor: Actor, id: string): CurrentPage | null {
  const page = shelf.getPage({ actor, id });
  if (!page) return null;
  return { version: page.version, body: page.type === "research" && page.doc?.type === "research" ? page.doc.body : null };
}

/** A finding's identity across versions: its claim, evidence and source URL, never its position. */
export function findingKey(body: ResearchPageBody, index: number): string {
  const f = body.findings[index]!;
  const url = f.source !== undefined ? body.sources?.[f.source]?.url ?? null : null;
  return createHash("sha256").update(JSON.stringify([f.claim, f.evidence, url])).digest("hex").slice(0, 32);
}

/** shelf_get's research block, or null for anything but a readable research page. With finding, only that finding and
 *  its source; an index past the last finding is refused. */
export function readResearch(shelf: Shelf, actor: Actor, id: string, finding?: number): ShelfResearch | null {
  const page = currentPage(shelf, actor, id);
  if (!page?.body) return null;
  const b = page.body;
  if (finding !== undefined && (!Number.isInteger(finding) || finding < 0 || finding >= b.findings.length)) {
    throw new ShelfError("invalid", `finding: this page has findings 0 to ${b.findings.length - 1}`);
  }
  const one = (index: number) => ({ index, ...b.findings[index]! });
  const findings = finding === undefined ? b.findings.map((_, i) => one(i)) : [one(finding)];
  const source = finding === undefined ? undefined : b.findings[finding]!.source;
  const sources = finding === undefined
    ? (b.sources ?? []).map((s, index) => ({ index, ...s }))
    : source === undefined ? [] : [{ index: source, ...b.sources![source]! }];
  return {
    version: page.version,
    findingCount: b.findings.length,
    findings: findings as ShelfResearch["findings"],
    unknowns: b.unknowns,
    sources,
    figures: (b.figures ?? []).map((f) => ({ image: f.image, caption: f.caption })),
  };
}
