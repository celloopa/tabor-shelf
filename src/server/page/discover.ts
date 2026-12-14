import type { ShelfItem } from "../../generated/types.ts";
import type { Wiki } from "../wiki.ts";
import type { UseRow } from "../citations.ts";
import type { BoardSummary } from "./library.ts";

// Score intent, not raw activity volume. Suggestions never count as evidence of interest.
export function discovery(owner: string, groups: ReturnType<Wiki["highlights"]>, boards: BoardSummary[],
  uses: UseRow[], now: number) {
  const cutoff = now - 30 * 86400000;
  const used = new Set(uses.filter(u => Date.parse(u.at) >= cutoff).map(u => u.itemId));
  const signals = (item: ShelfItem) => ({
    request: item.tags.some(t => t.by === owner && Date.parse(t.at) >= cutoff),
    citation: used.has(item.id),
    save: item.savers.some(s => s.by === owner && Date.parse(s.at) >= cutoff) ||
      (item.review?.by === owner && Date.parse(item.review.at) >= cutoff) ||
      (item.reference?.by === owner && Date.parse(item.reference.at) >= cutoff),
  });
  const candidates = [...groups, ...boards.flatMap(({ board, covers }) =>
    covers.filter(item => item.state === "kept" && item.visibility === "shared").map(item => ({
      topic: board.name, board: board.id, item, heading: "", fragment: "", detail: "", subject: "",
    })))];
  const topics = new Map<string, ReturnType<typeof signals>>();
  for (const row of candidates) {
    const key = row.subject ? "subject:" + row.subject : "board:" + row.board;
    const prev = topics.get(key);
    const signal = signals(row.item);
    topics.set(key, { request: signal.request || !!prev?.request, citation: signal.citation || !!prev?.citation,
      save: signal.save || !!prev?.save });
  }
  const ranked = candidates.map(row => {
    const signal = topics.get(row.subject ? "subject:" + row.subject : "board:" + row.board)!;
    const score = Number(signal.request) * 4 + Number(signal.citation) * 2 + Number(signal.save);
    const why = signal.request ? "You asked an agent to work on this topic." : signal.citation ? "Recent work cited a source on this topic." :
      signal.save ? "You saved a reference on this topic." : "You approved a link on this topic.";
    return { ...row, score, why };
  }).filter(row => row.score || row.subject);
  ranked.sort((a,b) => b.score - a.score || Number(!!b.subject) - Number(!!a.subject) ||
    b.item.createdAt.localeCompare(a.item.createdAt) || a.item.id.localeCompare(b.item.id));
  const seen = new Set<string>(), names = new Set<string>();
  return ranked.filter(row => {
    const name = row.topic.trim().toLowerCase();
    const source = row.item.urlKey || row.item.id;
    if (seen.has(source) || names.has(name)) return false;
    seen.add(source);
    names.add(name);
    return true;
  }).slice(0, 3);
}
