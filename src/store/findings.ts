import { createHash } from "node:crypto";
import type { ResearchPageBody } from "../generated/types.ts";

/** A finding's identity across versions: its claim, evidence and source URL, never its position. */
export function findingKey(body: ResearchPageBody, index: number): string {
  const f = body.findings[index]!;
  const url = f.source !== undefined ? body.sources?.[f.source]?.url ?? null : null;
  return createHash("sha256").update(JSON.stringify([f.claim, f.evidence, url])).digest("hex").slice(0, 32);
}

/** Where each finding sits on a research page now, by finding key: its index, or null when two findings share the key
 *  (then neither copy can be told apart). Empty for anything but a research body. */
export function positions(doc: unknown): Map<string, number | null> {
  const at = new Map<string, number | null>();
  if (typeof doc !== "string") return at;
  const body = JSON.parse(doc) as ResearchPageBody;
  body.findings?.forEach((_, i) => {
    const k = findingKey(body, i);
    at.set(k, at.has(k) ? null : i);
  });
  return at;
}
