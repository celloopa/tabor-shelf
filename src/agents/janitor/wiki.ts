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
