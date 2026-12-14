import { thirdParty } from "../../tools/third-party.ts";
import type { ShelfItem, ShelfUsesResult } from "../../generated/types.ts";
import { readKept, type CallTool } from "./shelf.ts";

type Source = Pick<ShelfItem, "id" | "kind" | "visibility" | "state" | "title" | "classifiers">;
type Basis = "product" | "series" | "term" | "project";
type Candidate = { basis: Basis; label: string; links: { source: string; reason: string }[] };
const MAX_GROUP = 8;
const USE_BUDGET = 12;
const normalize = (word: string) => word.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
const generic = new Set("design product review research results example examples tutorial introduction guide screens screen patterns interface workflow reference references changes update updates features alongside inside before following between without through beside selected working another overview".split(" "));
const eligible = (s: Source) => s.state === "kept" && s.visibility === "shared" && (s.kind === "link" || s.kind === "idea");

// Preview labels are untrusted data. Never infer a company, project or alias from a host or a body mention.
export function focusedGroups(items: readonly Source[], evidence = new Map<string, ShelfUsesResult>()) {
  type Entry = { source: string; reason: string; detail: string; product: string; topics: string[] };
  const groups = new Map<string, { basis: Basis; label: string; entries: Map<string, Entry> }>();
  const seen = new Set<string>();
  for (const item of items) {
    if (!eligible(item) || seen.has(item.id)) continue;
    seen.add(item.id);
    const usage = evidence.get(item.id);
    if (usage && (usage.id !== item.id || usage.notFound || usage.life?.override?.state === "one-off")) continue;
    const topics = item.classifiers?.topics ?? [];
    const add = (basis: Basis, label: string, detail: string, reason: string, product = "") => {
      const key = basis + ":" + normalize(label);
      const group = groups.get(key) ?? { basis, label, entries: new Map<string, Entry>() };
      group.entries.set(item.id, { source: item.id, reason, detail: normalize(detail), product: normalize(product), topics });
      groups.set(key, group);
    };
    for (const use of usage?.uses ?? []) {
      const ticket = use.work.ticket;
      if (use.page?.stale || !ticket || !/^[A-Z][A-Z0-9]{0,15}-[1-9][0-9]{0,8}$/.test(ticket)) continue;
      const project = ticket.split("-")[0]!;
      if (use.project === project) add("project", project, item.id, "Cited by " + ticket);
    }
    if (!item.title || /[\p{Cc}\p{Cf}]/u.test(item.title)) continue;
    const title = item.title.normalize("NFKC").trim().replace(/\s+/gu, " ");
    const match = /^([\p{L}\p{N}][\p{L}\p{N} .&+'’-]{1,59}?)( · |: | — )(.+)$/u.exec(title);
    if (!match) continue;
    const prefix = match[1]!, separator = match[2]!, detail = match[3]!;
    if (generic.has(normalize(prefix)) || !/\p{L}/u.test(prefix)) continue;
    if (separator !== " · ") {
      if (prefix.includes(" ")) add("series", prefix, detail, "Repeated title before a colon or dash.");
      continue;
    }
    add("product", prefix, detail, "Repeated product label before the middle dot.");
    // Cross-product comparison requires a shared classification and a repeated, distinctive word.
    for (const word of new Set(normalize(detail).match(/[\p{L}]{7,30}/gu))) {
      if (!generic.has(word)) add("term", word, detail, "Same term in titles from different products.", prefix);
    }
  }

  const candidates: Candidate[] = [];
  let withheld = 0;
  for (const { basis, label, entries } of groups.values()) {
    if (entries.size < 2) continue;
    const rows = [...entries.values()];
    const sharedTopic = rows[0]!.topics.some(topic => rows.every(r => r.topics.includes(topic)));
    if (entries.size > MAX_GROUP || new Set(rows.map(r => r.detail)).size < 2 ||
        (basis !== "project" && !sharedTopic) ||
        (basis === "term" && new Set(rows.map(r => r.product)).size < 2)) {
      withheld++;
      continue;
    }
    candidates.push({ basis, label, links: rows.map(({ source, reason }) => ({ source, reason })) });
  }
  // A project code, product and series can share a spelling. Don't silently choose one.
  const labels = new Set<string>();
  const collisions = new Set<string>();
  for (const { label } of candidates) {
    const key = normalize(label);
    if (labels.has(key)) collisions.add(key);
    labels.add(key);
  }
  const proposals = candidates.filter(c => !collisions.has(normalize(c.label)));
  return { proposals, withheld: withheld + candidates.length - proposals.length };
}

export async function previewFocused(call: CallTool, max: number, withUses: boolean) {
  const batch = await readKept(call, max);
  const items: Source[] = batch.items.filter(eligible);
  const evidence = new Map<string, ShelfUsesResult>();
  if (withUses) {
    for (const { id } of items.slice(0, USE_BUDGET)) evidence.set(id, await call("shelf_uses", { id }));
  }
  return {
    thirdParty: thirdParty(["proposals.label"]),
    dry: true, submitted: 0, scanned: batch.items.length, eligible: items.length,
    incomplete: batch.capped || batch.skippedAtTie, citationReads: evidence.size,
    uncheckedForProjects: items.length - evidence.size,
    ...focusedGroups(items, evidence),
  };
}
