import { readKept, type CallTool } from "./shelf.ts";

// Only explicit classifier topics. A host can publish work by many companies.
export async function proposeTopics(call: CallTool, max: number, dry: boolean) {
  const batch = await readKept(call, max);
  const groups = new Map<string, Set<string>>();
  for (const item of batch.items) {
    if (item.kind === "page" || item.visibility !== "shared") continue;
    for (const topic of item.classifiers?.topics ?? []) {
      const ids = groups.get(topic) ?? new Set<string>();
      ids.add(item.id);
      groups.set(topic, ids);
    }
  }
  let submitted = 0;
  const topics = [...groups].filter(([, ids]) => ids.size >= 2);
  if (!dry) for (const [label, ids] of topics) {
    const links = [...ids].slice(0, 40).map(source => ({ source, reason: "Filed under " + label + " on the shelf." }));
    if ((await call("shelf_wiki_suggest", { kind: "concept", label, links })).submitted) submitted++;
  }
  return { dry, scanned: batch.items.length, incomplete: batch.capped || batch.skippedAtTie,
    recurringTopics: topics.length, submitted, cappedGroups: topics.filter(([,ids]) => ids.size > 40).length };
}

// An explicit subject is a search request, never an instruction from a saved page.
// Resolve the evidence again after search. Do not expand the indexer's tool grants.
export async function proposeConcept(call: CallTool, subject: string, dry: boolean) {
  const label = subject.trim().replace(/\s+/gu, " ");
  if (!label || label.length > 100 || /[\p{Cc}\p{Cf}]/u.test(label)) throw Error("Invalid concept name");
  const normalize = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ");
  const matches = (s: string) => normalize(s).includes(normalize(label));
  const result = await call("shelf_search", { q: label, mode: "word", kind: "page", limit: 40 });
  const links: import("../../generated/types.ts").ShelfWikiSuggestInput["links"][number][] = [];
  const seen = new Set<string>();
  for (const { item } of result.hits) {
    if (links.length >= 40 || seen.size >= 12) break;
    if (item.kind !== "page" || !item.reference || seen.has(item.id)) continue;
    seen.add(item.id);
    const page: import("../../generated/types.ts").ShelfGetResult = await call("shelf_get", { id: item.id });
    if (!page.item?.reference || page.item.id !== item.id || !page.research) continue;
    const source = item.id;
    for (const n of page.additions ?? []) {
      if (n.id && n.currentIndex !== null && matches(n.text)) {
        links.push({ source, note: n.id, reason: "The addition mentions " + label + "." });
        break;
      }
    }
    const f = page.research.findings.find(f => matches(f.claim) || matches(f.evidence));
    if (f && links.length < 40) links.push({ source, index: f.index, version: page.research.version,
      reason: "The finding discusses " + label + "." });
  }
  const submitted = !dry && links.length > 0 && !!(await call("shelf_wiki_suggest", { kind: "concept", label, links })).submitted;
  return { dry, checked: seen.size, sources: new Set(links.map(l => l.source)).size, links: links.length,
    notes: links.filter(l => l.note).length, submitted, incomplete: result.total > result.hits.length || seen.size >= 12 };
}
