import type { ShelfItem } from "../../generated/types.ts";
import type { readWiki } from "../wiki.ts";
import { esc } from "./html.ts";

type BaseSlice = ReturnType<typeof readWiki>;
type WikiSource = BaseSlice["sources"][number];
type WikiLink = BaseSlice["pages"][number]["links"][number] & {
  suggested?: boolean;
  reviewKind?: "draft" | "link";
  reviewId?: string;
};
type WikiPage = Omit<BaseSlice["pages"][number], "links"> & {
  suggested?: boolean;
  reviewKind?: "draft";
  reviewId?: string;
  links: WikiLink[];
};

export interface WikiChartOptions {
  view: "map" | "time";
  pages: WikiPage[];
  sources: WikiSource[];
  itemsById: ReadonlyMap<string, ShelfItem>;
  focusId?: string | undefined;
  hasMore: boolean;
  subjectUrl: (id: string) => string;
  focusUrl: (id: string) => string;
  openUrl: (source: WikiSource, item: ShelfItem | undefined) => { href: string; label: string };
  reviewAction?: (opts: {
    action: "accept" | "approve" | "dismiss";
    id: string;
    label: string;
    style: "primary" | "secondary";
    context: string;
  }) => string;
}

interface SourceEntry {
  page: WikiPage;
  groupIndex: number;
  link: WikiLink;
  source: WikiSource;
}

interface SourceNode {
  index: number;
  id: string;
  title: string;
  date: string;
  createdAt: string;
  kind: ShelfItem["kind"];
  item: ShelfItem | undefined;
  entries: SourceEntry[];
  groupIndices: number[];
  primaryGroup: number;
  hasWorkNote: boolean;
  hasPinned: boolean;
  hasSuggested: boolean;
  allSuggested: boolean;
  isBridge: boolean;
}

type EdgeKind = "note" | "pinned" | "reviewed" | "suggested";

interface SubjectGroup {
  index: number;
  theme: number;
  page: WikiPage;
  isSuggested: boolean;
  members: number[];
  edgeKind: Map<number, EdgeKind>;
}

const SVG_W = 480;
const ROUND = (n: number) => Math.round(n * 10) / 10;

function clipChars(text: string, max: number): string {
  const chars = [...text.trim().replace(/\s+/g, " ")];
  if (chars.length <= max) return chars.join("");
  const slice = chars.slice(0, max - 1).join("");
  const cut = slice.lastIndexOf(" ");
  return (cut > Math.floor(max * 0.55) ? slice.slice(0, cut) : slice).trimEnd() + "…";
}

function wrapHubName(name: string): string[] {
  const clean = name.trim().replace(/\s+/g, " ");
  const chars = [...clean];
  if (chars.length <= 9) return [clean];
  const words = clean.split(" ");
  if (words.length >= 2) {
    let first = "";
    let restIdx = 0;
    for (let i = 0; i < words.length; i++) {
      const next = first ? `${first} ${words[i]}` : words[i]!;
      if ([...next].length <= 10 || i === 0) {
        first = next;
        restIdx = i + 1;
      } else break;
    }
    const second = words.slice(restIdx).join(" ");
    if (second) return [clipChars(first, 11), clipChars(second, 11)];
  }
  return [clipChars(clean, 11)];
}

function kindLabel(kind: ShelfItem["kind"]): string {
  return kind === "page" ? "Research page" : kind === "idea" ? "Note" : "Link";
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function buildModel(opts: WikiChartOptions): { items: SourceNode[]; groups: SubjectGroup[] } {
  const sourceByTarget = new Map(opts.sources.map(s => [s.target, s]));
  const distinctIds: string[] = [];
  const titleById = new Map<string, string>();
  const targetsById = new Map<string, Set<string>>();

  for (const s of opts.sources) {
    if (!titleById.has(s.id)) {
      distinctIds.push(s.id);
      titleById.set(s.id, s.title);
      targetsById.set(s.id, new Set());
    }
    targetsById.get(s.id)!.add(s.target);
  }

  const indexById = new Map(distinctIds.map((id, i) => [id, i]));
  const edgeRank: Record<EdgeKind, number> = { suggested: 0, reviewed: 1, pinned: 2, note: 3 };
  const groups: SubjectGroup[] = [];
  for (const page of opts.pages) {
    const members: number[] = [];
    const seen = new Set<number>();
    const edgeKind = new Map<number, EdgeKind>();
    for (const link of page.links) {
      const src = sourceByTarget.get(link.target);
      if (!src) continue;
      const idx = indexById.get(src.id);
      if (idx === undefined) continue;
      if (!seen.has(idx)) {
        seen.add(idx);
        members.push(idx);
      }
      const nextKind: EdgeKind = link.suggested ? "suggested" : src.note ? "note" : link.pinned ? "pinned" : "reviewed";
      const prev = edgeKind.get(idx);
      if (!prev || edgeRank[nextKind] > edgeRank[prev]) {
        edgeKind.set(idx, nextKind);
      }
    }
    if (members.length) {
      groups.push({
        index: groups.length,
        theme: groups.length % 6,
        page,
        isSuggested: Boolean(page.suggested),
        members,
        edgeKind,
      });
    }
  }

  const items: SourceNode[] = distinctIds.map((id, index) => {
    const item = opts.itemsById.get(id);
    const createdAt = item?.createdAt ?? "";
    const date = /^\d{4}-\d{2}-\d{2}/.test(createdAt) ? createdAt.slice(0, 10) : "Undated";
    const entries: SourceEntry[] = [];
    const groupSet = new Set<number>();

    for (const g of groups) {
      for (const link of g.page.links) {
        const src = sourceByTarget.get(link.target);
        if (!src || src.id !== id) continue;
        entries.push({ page: g.page, groupIndex: g.index, link, source: src });
        groupSet.add(g.index);
      }
    }
    entries.sort((a, b) =>
      Number(Boolean(b.source.note)) - Number(Boolean(a.source.note)) ||
      Number(b.link.pinned) - Number(a.link.pinned),
    );
    const groupIndices = [...groupSet].sort((a, b) => a - b);
    const primaryGroup = entries[0]?.groupIndex ?? groupIndices[0] ?? 0;
    const hasWorkNote = entries.some(e => Boolean(e.source.note));
    const hasPinned = entries.some(e => e.link.pinned && !e.link.suggested);
    const hasSuggested = entries.some(e => Boolean(e.link.suggested));
    const allSuggested = entries.length > 0 && entries.every(e => Boolean(e.link.suggested));
    const kind: ShelfItem["kind"] = item?.kind ?? (entries.some(e => Boolean(e.source.finding)) ? "page" : "link");

    return {
      index,
      id,
      title: titleById.get(id) || "Untitled source",
      date,
      createdAt,
      kind,
      item,
      entries,
      groupIndices,
      primaryGroup,
      hasWorkNote,
      hasPinned,
      hasSuggested,
      allSuggested,
      isBridge: groupIndices.length > 1,
    };
  });

  return { items, groups };
}

interface Point { x: number; y: number }

function layoutMap(groups: SubjectGroup[], items: SourceNode[]): {
  height: number;
  hubs: Array<Point & { r: number }>;
  nodes: Point[];
} {
  const gCount = groups.length;
  let height = 340;
  const hubs: Array<Point & { r: number }> = [];

  const hubRadius = (count: number) => ROUND(Math.min(43, 30 + Math.sqrt(count) * 4.5));

  if (gCount === 1) {
    height = 330;
    hubs.push({ x: SVG_W / 2, y: 165, r: hubRadius(groups[0]!.members.length) });
  } else if (gCount === 2) {
    height = 360;
    hubs.push({ x: 124, y: 180, r: hubRadius(groups[0]!.members.length) });
    hubs.push({ x: 356, y: 180, r: hubRadius(groups[1]!.members.length) });
  } else if (gCount === 3) {
    height = 460;
    hubs.push({ x: 124, y: 135, r: hubRadius(groups[0]!.members.length) });
    hubs.push({ x: 356, y: 135, r: hubRadius(groups[1]!.members.length) });
    hubs.push({ x: SVG_W / 2, y: 315, r: hubRadius(groups[2]!.members.length) });
  } else {
    const rows = Math.ceil(gCount / 2);
    const rowH = 225;
    height = rows * rowH + 45;
    for (let g = 0; g < gCount; g++) {
      const row = Math.floor(g / 2);
      const col = g % 2;
      const isLastSingle = g === gCount - 1 && gCount % 2 === 1;
      const x = isLastSingle ? SVG_W / 2 : col === 0 ? 124 : 356;
      const y = 128 + row * rowH;
      hubs.push({ x, y, r: hubRadius(groups[g]!.members.length) });
    }
  }

  // Group non-bridge sources per hub so they orbit outward cleanly.
  const singlesByHub = new Map<number, number[]>();
  const bridgesByPair = new Map<string, number[]>();
  for (const item of items) {
    if (item.isBridge) {
      const key = item.groupIndices.join(",");
      const list = bridgesByPair.get(key) ?? [];
      list.push(item.index);
      bridgesByPair.set(key, list);
    } else {
      const list = singlesByHub.get(item.primaryGroup) ?? [];
      list.push(item.index);
      singlesByHub.set(item.primaryGroup, list);
    }
  }

  const targets: Point[] = items.map(() => ({ x: SVG_W / 2, y: height / 2 }));
  const cxAll = SVG_W / 2;
  const cyAll = height / 2;

  for (const [g, list] of singlesByHub) {
    const hub = hubs[g]!;
    const outAngle = gCount === 1 ? -Math.PI / 2 : Math.atan2(hub.y - cyAll, hub.x - cxAll);
    const span = gCount === 1 ? Math.PI * 2 : Math.min(Math.PI * 1.45, Math.PI * 0.72 + list.length * 0.28);
    const baseR = gCount === 1 ? 105 : 88;
    for (let k = 0; k < list.length; k++) {
      const frac = list.length === 1 ? 0 : gCount === 1 ? k / list.length : k / (list.length - 1) - 0.5;
      const angle = gCount === 1 ? outAngle + frac * span : outAngle + frac * span;
      const ringR = baseR + (k % 2) * 18;
      targets[list[k]!] = {
        x: Math.max(54, Math.min(SVG_W - 54, hub.x + Math.cos(angle) * ringR)),
        y: Math.max(36, Math.min(height - 42, hub.y + Math.sin(angle) * ringR)),
      };
    }
  }

  for (const [, list] of bridgesByPair) {
    const first = items[list[0]!]!;
    const mx = first.groupIndices.reduce((acc, g) => acc + hubs[g]!.x, 0) / first.groupIndices.length;
    const my = first.groupIndices.reduce((acc, g) => acc + hubs[g]!.y, 0) / first.groupIndices.length;
    for (let k = 0; k < list.length; k++) {
      const offset = (k - (list.length - 1) / 2) * 56;
      targets[list[k]!] = {
        x: Math.max(60, Math.min(SVG_W - 60, mx + (k % 2 === 0 ? 0 : 12))),
        y: Math.max(36, Math.min(height - 42, my + offset)),
      };
    }
  }

  // Deterministic relaxation to prevent label overlap and hub overlap.
  const nodes: Point[] = targets.map(p => ({ ...p }));
  for (let step = 0; step < 48; step++) {
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i]!;
      // Gentle pull toward ideal orbital / centroid target.
      a.x += (targets[i]!.x - a.x) * 0.08;
      a.y += (targets[i]!.y - a.y) * 0.08;

      // Repel from every hub circle so no dot or label sits on a hub.
      for (const h of hubs) {
        const dx = a.x - h.x;
        const dy = a.y - h.y;
        const dist = Math.hypot(dx, dy) || 0.1;
        const minD = h.r + 46;
        if (dist < minD) {
          const push = (minD - dist) * 0.45;
          a.x += (dx / dist) * push;
          a.y += (dy / dist) * push;
        }
      }

      // Label-box repulsion between source nodes.
      for (let j = i + 1; j < nodes.length; j++) {
        const b = nodes[j]!;
        const dx = a.x - b.x;
        const dy = a.y - b.y;
        const minX = 104;
        const minY = 46;
        if (Math.abs(dx) < minX && Math.abs(dy) < minY) {
          const overlapX = minX - Math.abs(dx);
          const overlapY = minY - Math.abs(dy);
          if (overlapY <= overlapX) {
            const dir = dy === 0 ? (i % 2 === 0 ? -1 : 1) : Math.sign(dy);
            const push = overlapY * 0.35;
            a.y += dir * push;
            b.y -= dir * push;
          } else {
            const dir = dx === 0 ? (i % 2 === 0 ? -1 : 1) : Math.sign(dx);
            const push = overlapX * 0.35;
            a.x += dir * push;
            b.x -= dir * push;
          }
        }
      }

      a.x = Math.max(46, Math.min(SVG_W - 46, a.x));
      a.y = Math.max(40, Math.min(height - 40, a.y));
    }
  }

  return {
    height,
    hubs: hubs.map(h => ({ x: ROUND(h.x), y: ROUND(h.y), r: h.r })),
    nodes: nodes.map(p => ({ x: ROUND(p.x), y: ROUND(p.y) })),
  };
}

function renderMapSvg(groups: SubjectGroup[], items: SourceNode[], selected: number, opts: WikiChartOptions): string {
  const { height, hubs, nodes } = layoutMap(groups, items);

  const halos = groups.map((g, gi) => {
    const h = hubs[gi]!;
    return `<circle class="wiki-halo wiki-halo-outer wiki-t${g.theme}" cx="${h.x}" cy="${h.y}" r="${ROUND(h.r + 36)}"/>` +
      `<circle class="wiki-halo wiki-halo-inner wiki-t${g.theme}" cx="${h.x}" cy="${h.y}" r="${ROUND(h.r + 18)}"/>`;
  }).join("");

  const edges = groups.map((g, gi) => {
    const h = hubs[gi]!;
    return g.members.map(si => {
      const p = nodes[si]!;
      const kind = g.edgeKind.get(si) ?? "reviewed";
      const bend = (gi + si) % 2 === 0 ? 0.14 : -0.14;
      const cx = ROUND((h.x + p.x) / 2 + (p.y - h.y) * bend);
      const cy = ROUND((h.y + p.y) / 2 + (h.x - p.x) * bend);
      const state = si === selected ? " is-active" : items.length > 1 ? " is-dim" : "";
      return `<path class="wiki-edge wiki-edge-${kind} wiki-t${g.theme}${state}" data-source-id="${esc(items[si]!.id)}" d="M${h.x} ${h.y} Q${cx} ${cy} ${p.x} ${p.y}"/>`;
    }).join("");
  }).join("");

  const hubMarkup = groups.map((g, gi) => {
    const h = hubs[gi]!;
    const lines = wrapHubName(g.page.name);
    const aria = `${g.page.name} (${g.page.kind}${g.isSuggested ? ", suggested" : ""}, ${plural(g.members.length, "source", "sources")} on this page)`;
    const countY = lines.length === 2 ? ROUND(h.y + 21) : ROUND(h.y + 15);
    const textLines = lines.length === 2
      ? `<text class="wiki-hub-name" x="${h.x}" y="${ROUND(h.y - 8)}" text-anchor="middle">${esc(lines[0]!)}</text>` +
        `<text class="wiki-hub-name" x="${h.x}" y="${ROUND(h.y + 6)}" text-anchor="middle">${esc(lines[1]!)}</text>`
      : `<text class="wiki-hub-name" x="${h.x}" y="${ROUND(h.y + 1)}" text-anchor="middle">${esc(lines[0]!)}</text>`;
    const hubCls = g.isSuggested ? `wiki-hub wiki-t${g.theme} is-suggested` : `wiki-hub wiki-t${g.theme}`;
    return `<a class="${hubCls}" href="${esc(opts.subjectUrl(g.page.id))}" aria-label="${esc(aria)}"><title>${esc(aria)}</title>` +
      `<circle class="wiki-hub-circle" cx="${h.x}" cy="${h.y}" r="${h.r}"/>${textLines}` +
      `<text class="wiki-hub-count" x="${h.x}" y="${countY}" text-anchor="middle">${g.members.length}</text></a>`;
  }).join("");

  const nodeMarkup = items.map((item, i) => {
    const p = nodes[i]!;
    const theme = groups[item.primaryGroup]?.theme ?? 0;
    const isSel = i === selected;
    const dotR = isSel ? 9 : 6.5;
    const anchor = p.x < 88 ? "start" : p.x > SVG_W - 88 ? "end" : "middle";
    const tx = anchor === "start" ? ROUND(Math.max(12, p.x - 10)) : anchor === "end" ? ROUND(Math.min(SVG_W - 12, p.x + 10)) : p.x;
    const primaryHub = hubs[item.primaryGroup]!;
    const preferAbove = p.y > height - 56 || (!item.isBridge && p.y < primaryHub.y - 24 && p.y > 46);
    const ty = ROUND(preferAbove ? p.y - 14 : p.y + 22);
    const classes = [
      "wiki-node",
      `wiki-t${theme}`,
      isSel ? "is-selected" : "",
      item.hasWorkNote ? "is-note" : "",
      item.isBridge ? "is-bridge" : "",
      item.allSuggested ? "is-suggested" : "",
    ].filter(Boolean).join(" ");
    const subNames = item.groupIndices.map(gi => groups[gi]!.page.name).join(", ");
    const aria = `${item.title} (${subNames}${item.allSuggested ? ", suggested" : ""})`;
    return `<a class="${classes}" href="${esc(opts.focusUrl(item.id))}" data-source-id="${esc(item.id)}" data-source-index="${item.index}" aria-label="${esc(aria)}"${isSel ? ' aria-current="true"' : ""}><title>${esc(item.title)}</title>` +
      `<circle class="wiki-hit" cx="${p.x}" cy="${p.y}" r="22"/>` +
      (item.isBridge ? `<circle class="wiki-bridge-ring" cx="${p.x}" cy="${p.y}" r="${dotR + 3.5}"/>` : "") +
      `<circle class="wiki-sel-ring" cx="${p.x}" cy="${p.y}" r="15"/>` +
      `<circle class="wiki-node-dot" cx="${p.x}" cy="${p.y}" r="${dotR}"/>` +
      `<text class="wiki-node-label" x="${tx}" y="${ty}" text-anchor="${anchor}">${esc(clipChars(item.title, 18))}</text></a>`;
  }).join("");

  const svgLabel = `${plural(groups.length, "subject", "subjects")} and ${plural(items.length, "source", "sources")} on this page`;
  return `<div class="wiki-stage" id="wiki-visual"><svg class="wiki-map-svg" role="group" aria-label="${esc(svgLabel)}" viewBox="0 0 ${SVG_W} ${height}">` +
    `<defs><pattern id="wiki-grid" width="18" height="18" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="0.8" class="wiki-grid-dot"/></pattern></defs>` +
    `<rect class="wiki-grid-bg" width="100%" height="100%" fill="url(#wiki-grid)"/>` +
    `<g class="wiki-halos" aria-hidden="true">${halos}</g>` +
    `<g class="wiki-edges" aria-hidden="true">${edges}</g>` +
    `<g class="wiki-hubs">${hubMarkup}</g>` +
    `<g class="wiki-nodes">${nodeMarkup}</g></svg></div>`;
}

function renderTimeMatrix(groups: SubjectGroup[], items: SourceNode[], selected: number, opts: WikiChartOptions): string {
  const dated = [...new Set(items.map(i => i.date))].filter(d => d !== "Undated").sort();
  const dates = items.some(i => i.date === "Undated") ? [...dated, "Undated"] : dated;
  const showInlineLabels = dates.length <= 3;

  const headCells = dates.map(day =>
    `<th scope="col" class="wiki-day-col">${day === "Undated" ? `<span>Undated</span>` : `<time>${esc(day)}</time>`}</th>`,
  ).join("");

  const rows = groups.map(g => {
    const cells = dates.map(day => {
      const cellItems = g.members
        .map(si => items[si]!)
        .filter(item => item.date === day)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.index - b.index);
      const marks = cellItems.map(item => {
        const isSel = item.index === selected;
        const isSuggestedMark = g.edgeKind.get(item.index) === "suggested";
        const classes = [
          "wiki-tmark",
          `wiki-t${g.theme}`,
          isSel ? "is-selected" : "",
          item.hasWorkNote ? "is-note" : "",
          item.isBridge ? "is-bridge" : "",
          isSuggestedMark ? "is-suggested" : "",
          showInlineLabels ? "has-label" : "",
        ].filter(Boolean).join(" ");
        const aria = `${item.title} (${day}, ${g.page.name}${isSuggestedMark ? ", suggested" : ""})`;
        return `<a class="${classes}" href="${esc(opts.focusUrl(item.id))}" data-source-id="${esc(item.id)}" data-source-index="${item.index}" aria-label="${esc(aria)}" title="${esc(item.title)}"${isSel ? ' aria-current="true"' : ""}>` +
          `<span class="wiki-tdot" aria-hidden="true">${item.index + 1}</span>` +
          (showInlineLabels ? `<span class="wiki-tlabel">${esc(clipChars(item.title, 18))}</span>` : "") +
          `</a>`;
      }).join("");
      return `<td><div class="wiki-cell">${marks}</div></td>`;
    }).join("");
    return `<tr${g.isSuggested ? ' class="wiki-row-suggested"' : ""}><th scope="row" class="wiki-row-head"><a class="wiki-row-sub wiki-t${g.theme}${g.isSuggested ? " is-suggested" : ""}" href="${esc(opts.subjectUrl(g.page.id))}">` +
      `<span class="wiki-swatch" aria-hidden="true"></span><span class="wiki-row-name">${esc(g.page.name)}</span>` +
      `${g.isSuggested ? `<span class="wiki-badge wiki-badge-suggested">Suggested</span>` : ""}` +
      `<span class="num">${g.members.length}</span></a></th>${cells}</tr>`;
  }).join("");

  return `<div class="wiki-stage wiki-time-stage" id="wiki-visual"><div class="wiki-matrix-scroll" tabindex="0" role="region" aria-label="Sources by subject and creation date">` +
    `<table class="wiki-matrix"><thead><tr><th scope="col" class="wiki-corner">Subject</th>${headCells}</tr></thead>` +
    `<tbody>${rows}</tbody></table></div></div>`;
}

function renderLegend(view: "map" | "time", items: SourceNode[], groups: SubjectGroup[]): string {
  const hasNote = items.some(i => i.hasWorkNote);
  const hasBridge = items.some(i => i.isBridge);
  const hasPinned = groups.some(g => [...g.edgeKind.values()].includes("pinned"));
  const hasReviewed = groups.some(g => [...g.edgeKind.values()].includes("reviewed"));
  const hasSuggested = groups.some(g => g.isSuggested || [...g.edgeKind.values()].includes("suggested"));
  const hasApprovedMark = items.some(i => !i.allSuggested);
  const parts: string[] = [];
  if (view === "map") {
    if (hasNote) parts.push(`<span class="wiki-leg"><i class="wiki-leg-line wiki-leg-note" aria-hidden="true"></i>Work note</span>`);
    if (hasPinned) parts.push(`<span class="wiki-leg"><i class="wiki-leg-line wiki-leg-pinned" aria-hidden="true"></i>Pinned</span>`);
    if (hasReviewed || (!hasPinned && !hasSuggested)) parts.push(`<span class="wiki-leg"><i class="wiki-leg-line wiki-leg-reviewed" aria-hidden="true"></i>Approved</span>`);
    if (hasSuggested) parts.push(`<span class="wiki-leg"><i class="wiki-leg-line wiki-leg-suggested" aria-hidden="true"></i>Suggested</span>`);
  } else {
    if (hasApprovedMark) parts.push(`<span class="wiki-leg"><i class="wiki-leg-dot" aria-hidden="true"></i>Source mark</span>`);
    if (hasSuggested) parts.push(`<span class="wiki-leg"><i class="wiki-leg-dot wiki-leg-suggested-dot" aria-hidden="true"></i>Suggested</span>`);
    if (hasNote) parts.push(`<span class="wiki-leg"><i class="wiki-leg-dot wiki-leg-note-dot" aria-hidden="true"></i>Work note</span>`);
  }
  if (hasBridge) {
    parts.push(`<span class="wiki-leg"><i class="wiki-leg-dot wiki-leg-bridge-dot" aria-hidden="true"></i>Shared across subjects</span>`);
  }
  return `<div class="wiki-legend" aria-label="Chart key">${parts.join("")}</div>`;
}

function renderSubjectBars(groups: SubjectGroup[], items: SourceNode[], opts: WikiChartOptions): string {
  if (groups.length < 2) return "";
  const maxCount = Math.max(...groups.map(g => g.members.length), 1);
  const rows = groups.map(g => {
    const bucket = Math.max(1, Math.min(20, Math.round((g.members.length / maxCount) * 20)));
    return `<a class="wiki-bar wiki-t${g.theme}${g.isSuggested ? " is-suggested" : ""}" href="${esc(opts.subjectUrl(g.page.id))}">` +
      `<span class="wiki-bar-name">${esc(g.page.name)}</span>` +
      `<span class="wiki-bar-track" aria-hidden="true"><i data-w="${bucket}"></i></span>` +
      `<span class="num">${g.members.length}</span></a>`;
  }).join("");
  const sharedNote = items.some(i => i.isBridge)
    ? `<p class="wiki-honest">Shared sources count under each linked subject.</p>`
    : "";
  return `<div class="wiki-bars-wrap"><div class="wiki-bars" aria-label="Sources per subject on this page">${rows}</div>${sharedNote}</div>`;
}

function renderEvidencePanel(
  view: "map" | "time",
  groups: SubjectGroup[],
  items: SourceNode[],
  selected: number,
  opts: WikiChartOptions,
): string {
  const item = items[selected]!;
  const primary = groups[item.primaryGroup]!;

  const chrono = [...items].sort((a, b) => {
    if (a.date === "Undated" && b.date !== "Undated") return 1;
    if (b.date === "Undated" && a.date !== "Undated") return -1;
    return a.createdAt.localeCompare(b.createdAt) || a.index - b.index;
  });
  const chronoPos = chrono.findIndex(x => x.index === selected);
  const earlier = chronoPos > 0 ? chrono[chronoPos - 1] : undefined;
  const later = chronoPos >= 0 && chronoPos < chrono.length - 1 ? chrono[chronoPos + 1] : undefined;

  const subjectChips = item.groupIndices.map(gi => {
    const g = groups[gi]!;
    return `<a class="chip wiki-chip wiki-t${g.theme}${g.isSuggested ? " is-suggested" : ""}" href="${esc(opts.subjectUrl(g.page.id))}"><span class="wiki-swatch" aria-hidden="true"></span>${esc(g.page.name)}</a>`;
  }).join("");

  const badges: string[] = [];
  if (item.hasWorkNote) badges.push(`<span class="wiki-badge wiki-badge-note">Work note</span>`);
  if (item.allSuggested) {
    badges.push(`<span class="wiki-badge wiki-badge-suggested">Suggested</span>`);
  } else {
    badges.push(`<span class="wiki-badge">${item.hasPinned ? "Pinned" : "Approved"}</span>`);
    if (item.hasSuggested) badges.push(`<span class="wiki-badge wiki-badge-suggested">Suggested</span>`);
  }
  if (item.isBridge) badges.push(`<span class="wiki-badge">In ${item.groupIndices.length} subjects</span>`);

  const connections = item.entries.map(({ page, groupIndex, link, source }) => {
    const g = groups[groupIndex]!;
    const open = opts.openUrl(source, item.item);
    const provenance = link.suggested ? `Suggested by ${link.by}` : link.pinned ? `Pinned by ${link.by}` : `Reviewed (${link.by})`;
    const headingLine = link.heading && link.heading !== item.title
      ? `<p class="wiki-ev-heading">${esc(link.heading)}</p>`
      : "";
    const findingBlock = source.finding ? `<blockquote>${esc(source.finding.claim)}</blockquote>` : "";
    const notesBlock = source.notes.map(n =>
      `<p class="wiki-note"><b>${esc(n.by)}</b> · ${esc(n.text)}</p>`,
    ).join("");
    const reviewBtns = link.suggested && link.reviewId && opts.reviewAction
      ? opts.reviewAction({
          action: link.reviewKind === "draft" ? "accept" : "approve",
          id: link.reviewId,
          label: link.reviewKind === "draft" ? "Approve topic" : "Approve",
          style: "primary",
          context: page.name,
        }) +
        opts.reviewAction({
          action: "dismiss",
          id: link.reviewId,
          label: "Dismiss",
          style: "secondary",
          context: page.name,
        })
      : "";
    const scopeAttr = link.suggested && link.reviewId ? ` data-action-scope data-review-scope="${esc(link.reviewId)}"` : "";
    return `<div class="wiki-ev-link${link.suggested ? " is-suggested" : ""}"${scopeAttr}><div class="wiki-ev-meta">` +
      `<a class="wiki-ev-sub wiki-t${g.theme}${g.isSuggested ? " is-suggested" : ""}" href="${esc(opts.subjectUrl(page.id))}"><span class="wiki-swatch" aria-hidden="true"></span>${esc(page.name)}</a>` +
      (link.suggested ? `<span class="wiki-badge wiki-badge-suggested">Suggested</span>` : "") +
      (link.relation ? `<span class="wiki-rel">${esc(link.relation)}</span>` : "") +
      `<span class="meta">${esc(provenance)}</span></div>` +
      `${headingLine}<p class="wiki-ev-reason">${esc(link.reason)}</p>${findingBlock}${notesBlock}` +
      `<div class="wiki-ev-acts">${reviewBtns}<a class="kit-button wiki-open-btn" data-style="secondary" data-size="compact" href="${esc(open.href)}">${esc(open.label)}</a></div></div>`;
  }).join("");

  const siblingGroup = [primary, ...item.groupIndices.map(gi => groups[gi]!).filter(g => g !== primary)]
    .find(g => g.members.some(si => si !== selected));
  const siblings = siblingGroup ? siblingGroup.members.filter(si => si !== selected).slice(0, 6) : [];
  const moreBlock = siblingGroup && siblings.length
    ? `<div class="wiki-ev-more"><p class="meta">More in ${esc(siblingGroup.page.name)}</p><div class="chips-row">${
      siblings.map(si => `<a class="chip" data-focus-id="${esc(items[si]!.id)}" href="${esc(opts.focusUrl(items[si]!.id))}">${esc(clipChars(items[si]!.title, 26))}</a>`).join("")
    }</div></div>`
    : "";

  const stepBlock = view === "time" && (earlier || later)
    ? `<div class="wiki-ev-step">${
      earlier ? `<a class="quiet-link" data-focus-id="${esc(earlier.id)}" href="${esc(opts.focusUrl(earlier.id))}">Earlier: ${esc(clipChars(earlier.title, 18))}</a>` : `<span></span>`
    }${
      later ? `<a class="quiet-link" data-focus-id="${esc(later.id)}" href="${esc(opts.focusUrl(later.id))}">Later: ${esc(clipChars(later.title, 18))}</a>` : ""
    }</div>`
    : "";

  const dateMarkup = item.date === "Undated" ? `<span>Undated</span>` : `<time>${esc(item.date)}</time>`;

  return `<aside class="wiki-evidence" id="wiki-evidence" tabindex="-1" aria-label="Selected source evidence">` +
    `<p class="wiki-ev-kicker"><span class="num">Source ${item.index + 1} of ${items.length}</span> · ${dateMarkup} · ${esc(kindLabel(item.kind))}</p>` +
    `<h2 class="wiki-ev-title">${esc(item.title)}</h2>` +
    `<div class="chips-row wiki-ev-tags">${subjectChips}${badges.join("")}</div>` +
    `<div class="wiki-ev-links">${connections}</div>` +
    `${stepBlock}` +
    `<div class="wiki-ev-foot"><a class="quiet-link" href="#source-${item.index}">Jump to entry below</a>` +
    `<a class="quiet-link wiki-to-chart" href="#wiki-visual">Back to chart</a></div>` +
    `${moreBlock}</aside>`;
}

// A shared source is one mark even if several findings or notes appear in the feed.
export function wikiChart(opts: WikiChartOptions): { html: string; selectedId: string } {
  const { items, groups } = buildModel(opts);
  if (!items.length || !groups.length) return { html: "", selectedId: "" };

  const focusedIdx = opts.focusId ? items.findIndex(i => i.id === opts.focusId) : -1;
  const selected = focusedIdx >= 0 ? focusedIdx : 0;
  const hasAnySuggested = groups.some(g => g.isSuggested || [...g.edgeKind.values()].includes("suggested"));
  const count = `${plural(items.length, "source", "sources")} on this page`;
  const moreNote = opts.hasMore ? " Showing this window of up to 20 targets; more follow below." : "";
  const caption = opts.view === "time"
    ? `${count} by creation date (UTC). Each column marks the day an item reached the shelf.${moreNote}`
    : hasAnySuggested
      ? `${count} across ${plural(groups.length, "subject", "subjects")}. Suggested topics and links stay private until approved.${moreNote}`
      : `${count} across ${plural(groups.length, "subject", "subjects")}. Every line is a reviewed link.${moreNote}`;

  const visual = opts.view === "time"
    ? renderTimeMatrix(groups, items, selected, opts)
    : renderMapSvg(groups, items, selected, opts);
  const legend = renderLegend(opts.view, items, groups);
  const bars = renderSubjectBars(groups, items, opts);
  const evidence = renderEvidencePanel(opts.view, groups, items, selected, opts);
  const templates = items.length > 1
    ? items.map((item, idx) => `<template data-wiki-ev="${esc(item.id)}" data-wiki-idx="${idx}">${renderEvidencePanel(opts.view, groups, items, idx, opts)}</template>`).join("")
    : "";

  return {
    selectedId: items[selected]!.id,
    html: `<figure class="wiki-chart wiki-chart-${opts.view}" data-selected-id="${esc(items[selected]!.id)}"><figcaption>${esc(caption)}</figcaption>` +
      `<div class="wiki-atlas"><div class="wiki-visual-col">${visual}${legend}${bars}</div>${evidence}</div>${templates}</figure>`,
  };
}
