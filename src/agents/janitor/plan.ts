// The model's final answer, as structured output: the set it proposed (or would propose) and the items it filed (or
// would file). The run checks it against the shelf's own limits and prints a short summary; a dry run prints only this.
import { Ajv2020, type ValidateFunction } from "ajv/dist/2020.js";
import { clean } from "./shelf.ts";

const ULID = { type: "string", pattern: "^[0-9A-HJKMNP-TV-Z]{26}$" };
const left = { type: "array", items: { type: "object", additionalProperties: false, required: ["id", "reason"], properties: { id: ULID, reason: { type: "string", maxLength: 200 } } } };

export const PROPOSE_PLAN_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["boards", "unplaced", "note"],
  properties: {
    boards: {
      type: "array",
      minItems: 1,
      maxItems: 20,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "intention", "itemIds"],
        properties: { name: { type: "string", maxLength: 60 }, intention: { type: "string", maxLength: 300 }, itemIds: { type: "array", items: ULID } },
      },
    },
    unplaced: left,
    note: { type: "string", maxLength: 1000 },
  },
} as const;

export const FILE_PLAN_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["filed", "left"],
  properties: {
    filed: {
      type: "array",
      items: { type: "object", additionalProperties: false, required: ["board", "itemIds"], properties: { board: { type: "string" }, itemIds: { type: "array", items: ULID } } },
    },
    left,
  },
} as const;

export interface ProposePlan {
  boards: Array<{ name: string; intention: string; itemIds: string[] }>;
  unplaced: Array<{ id: string; reason: string }>;
  note: string;
}
export interface FilePlan {
  filed: Array<{ board: string; itemIds: string[] }>;
  left: Array<{ id: string; reason: string }>;
}

export class PlanValidationError extends Error {}

const ajv = new Ajv2020({ strict: false, allErrors: false });
const validateProposeSchema = ajv.compile(PROPOSE_PLAN_SCHEMA);
const validateFileSchema = ajv.compile(FILE_PLAN_SCHEMA);
const MAX_PROPOSE_PLACEMENTS = 2000;

function schemaFailure(v: ValidateFunction): string {
  const err = v.errors?.[0];
  return `schema mismatch at ${err?.instancePath || "/"} (${err?.keyword ?? "invalid"})`;
}

/** Strict validation for bounded no-tools plans: exact schema, known input IDs, no duplicates, cap 2 boards/item, all items accounted for. */
export function validateProposePlan(raw: unknown, inputItemIds: Iterable<string>): ProposePlan {
  if (!validateProposeSchema(raw)) throw new PlanValidationError(`invalid propose plan: ${schemaFailure(validateProposeSchema)}`);
  const plan = raw as ProposePlan;
  const known = new Set(inputItemIds);
  const boardNames = new Set<string>();
  const placedCount = new Map<string, number>();
  let badNames = 0, dupBoardNames = 0, badIntentions = 0, dupBoardItems = 0, unknownPlaced = 0, totalPlacements = 0;
  for (const b of plan.boards) {
    const name = b.name.trim();
    if (!name || b.name.length > 60 || /[\r\n]/.test(b.name)) badNames++;
    const key = name.toLowerCase();
    if (boardNames.has(key)) dupBoardNames++;
    else boardNames.add(key);
    if (!b.intention.trim() || b.intention.length > 300) badIntentions++;
    const seen = new Set<string>();
    for (const id of b.itemIds) {
      if (seen.has(id)) { dupBoardItems++; continue; }
      seen.add(id);
      if (!known.has(id)) { unknownPlaced++; continue; }
      placedCount.set(id, (placedCount.get(id) ?? 0) + 1);
      totalPlacements++;
    }
  }
  const overCap = [...placedCount.values()].filter((c) => c > 2).length;
  const unplacedIds = new Set<string>();
  let dupUnplaced = 0, unknownUnplaced = 0, overlap = 0, blankReason = 0;
  for (const u of plan.unplaced) {
    if (unplacedIds.has(u.id)) dupUnplaced++;
    else unplacedIds.add(u.id);
    if (!known.has(u.id)) unknownUnplaced++;
    if (placedCount.has(u.id)) overlap++;
    if (!u.reason.trim()) blankReason++;
  }
  const unaccounted = [...known].filter((id) => !placedCount.has(id) && !unplacedIds.has(id)).length;
  const errors: string[] = [];
  if (badNames) errors.push(`${badNames} invalid board name(s)`);
  if (dupBoardNames) errors.push(`${dupBoardNames} duplicate board name(s)`);
  if (badIntentions) errors.push(`${badIntentions} invalid board intention(s)`);
  if (dupBoardItems) errors.push(`${dupBoardItems} duplicate item id(s) inside a board`);
  if (unknownPlaced) errors.push(`${unknownPlaced} foreign item id(s) in boards`);
  if (overCap) errors.push(`${overCap} item(s) in more than 2 boards`);
  if (totalPlacements > MAX_PROPOSE_PLACEMENTS) errors.push(`more than ${MAX_PROPOSE_PLACEMENTS} total item placements`);
  if (dupUnplaced) errors.push(`${dupUnplaced} duplicate item id(s) in unplaced`);
  if (unknownUnplaced) errors.push(`${unknownUnplaced} foreign item id(s) in unplaced`);
  if (overlap) errors.push(`${overlap} item(s) listed in both boards and unplaced`);
  if (blankReason) errors.push(`${blankReason} unplaced item(s) missing a reason`);
  if (unaccounted) errors.push(`${unaccounted} unaccounted input item(s)`);
  if (errors.length) throw new PlanValidationError(`invalid propose plan: ${errors.join("; ")}`);
  return {
    boards: plan.boards.map((b) => ({ name: b.name.trim(), intention: b.intention.trim(), itemIds: [...b.itemIds] })),
    unplaced: plan.unplaced.map((u) => ({ id: u.id, reason: u.reason.trim() })),
    note: plan.note.trim(),
  };
}

/** Strict validation for bounded no-tools file plans: exact schema, valid current boards, known batch IDs, cap 2 boards/item, all batch items accounted for. */
export function validateFilePlan(raw: unknown, inputItemIds: Iterable<string>, currentBoardNames: Iterable<string>): FilePlan {
  if (!validateFileSchema(raw)) throw new PlanValidationError(`invalid file plan: ${schemaFailure(validateFileSchema)}`);
  const plan = raw as FilePlan;
  const known = new Set(inputItemIds);
  const boardMap = new Map<string, string>();
  for (const name of currentBoardNames) boardMap.set(name.trim().toLowerCase(), name);
  const seenBoards = new Set<string>();
  const placedCount = new Map<string, number>();
  const normalizedFiled: Array<{ board: string; itemIds: string[] }> = [];
  let unknownBoards = 0, dupBoards = 0, dupBoardItems = 0, unknownFiled = 0;
  for (const f of plan.filed) {
    const canonical = boardMap.get(f.board.trim().toLowerCase());
    if (!canonical) { unknownBoards++; continue; }
    const key = canonical.trim().toLowerCase();
    if (seenBoards.has(key)) dupBoards++;
    else seenBoards.add(key);
    const seen = new Set<string>();
    for (const id of f.itemIds) {
      if (seen.has(id)) { dupBoardItems++; continue; }
      seen.add(id);
      if (!known.has(id)) { unknownFiled++; continue; }
      placedCount.set(id, (placedCount.get(id) ?? 0) + 1);
    }
    normalizedFiled.push({ board: canonical, itemIds: [...f.itemIds] });
  }
  const overCap = [...placedCount.values()].filter((c) => c > 2).length;
  const leftIds = new Set<string>();
  let dupLeft = 0, unknownLeft = 0, overlap = 0, blankReason = 0;
  for (const l of plan.left) {
    if (leftIds.has(l.id)) dupLeft++;
    else leftIds.add(l.id);
    if (!known.has(l.id)) unknownLeft++;
    if (placedCount.has(l.id)) overlap++;
    if (!l.reason.trim()) blankReason++;
  }
  const unaccounted = [...known].filter((id) => !placedCount.has(id) && !leftIds.has(id)).length;
  const errors: string[] = [];
  if (unknownBoards) errors.push(`${unknownBoards} unknown board name(s)`);
  if (dupBoards) errors.push(`${dupBoards} duplicate board entry(s)`);
  if (dupBoardItems) errors.push(`${dupBoardItems} duplicate item id(s) inside a board`);
  if (unknownFiled) errors.push(`${unknownFiled} foreign item id(s) in filed`);
  if (overCap) errors.push(`${overCap} item(s) in more than 2 boards`);
  if (dupLeft) errors.push(`${dupLeft} duplicate item id(s) in left`);
  if (unknownLeft) errors.push(`${unknownLeft} foreign item id(s) in left`);
  if (overlap) errors.push(`${overlap} item(s) listed in both filed and left`);
  if (blankReason) errors.push(`${blankReason} left item(s) missing a reason`);
  if (unaccounted) errors.push(`${unaccounted} unaccounted batch item(s)`);
  if (errors.length) throw new PlanValidationError(`invalid file plan: ${errors.join("; ")}`);
  return {
    filed: normalizedFiled,
    left: plan.left.map((l) => ({ id: l.id, reason: l.reason.trim() })),
  };
}

/** Where a proposed set breaks the janitor's own rules (5 to 12 boards, at most 2 boards an item, every item accounted for). */
export function checkProposePlan(plan: ProposePlan, itemIds: string[]): string[] {
  const problems: string[] = [];
  const n = plan.boards.length;
  if (n < 5 || n > 12) problems.push(`${n} boards (the janitor aims for 5 to 12)`);
  const names = new Map<string, number>();
  for (const b of plan.boards) {
    const k = b.name.trim().toLowerCase();
    names.set(k, (names.get(k) ?? 0) + 1);
    if (!b.name.trim() || b.name.length > 60 || /\n/.test(b.name)) problems.push(`board name "${clean(b.name, 70)}" isn't 1 to 60 characters on one line`);
    if (!b.intention.trim() || b.intention.length > 300) problems.push(`board "${clean(b.name, 60)}": intention isn't 1 to 300 characters`);
  }
  for (const [k, c] of names) if (c > 1) problems.push(`board name "${clean(k, 60)}" is used ${c} times`);
  const known = new Set(itemIds);
  const placed = new Map<string, number>();
  for (const b of plan.boards) for (const id of new Set(b.itemIds)) placed.set(id, (placed.get(id) ?? 0) + 1);
  const unknown = [...placed.keys()].filter((id) => !known.has(id));
  if (unknown.length) problems.push(`${unknown.length} item ids not among the kept items read`);
  const over = [...placed].filter(([, c]) => c > 2).length;
  if (over) problems.push(`${over} items in more than 2 boards`);
  const unplaced = new Set(plan.unplaced.map((u) => u.id));
  const missing = itemIds.filter((id) => !placed.has(id) && !unplaced.has(id)).length;
  if (missing) problems.push(`${missing} items neither placed nor left with a reason`);
  return problems;
}

export function proposeSummary(plan: ProposePlan, opts: { dryRun: boolean; itemsRead: number; proposal?: { id: string; version: number } | undefined; problems: string[] }): string[] {
  const head = opts.dryRun
    ? `Dry run: would propose ${plan.boards.length} boards from ${opts.itemsRead} kept items (nothing sent).`
    : opts.proposal
      ? `Proposed version ${opts.proposal.version} (${opts.proposal.id}): ${plan.boards.length} boards from ${opts.itemsRead} kept items, waiting for the owner's approval.`
      : `The model returned ${plan.boards.length} boards, but no new pending proposal is on the shelf.`;
  const width = Math.max(0, ...plan.boards.map((b) => clean(b.name, 60).length));
  const lines = [head, ""];
  for (const b of plan.boards) lines.push(`  ${clean(b.name, 60).padEnd(width)}  ${String(new Set(b.itemIds).size).padStart(4)}  ${clean(b.intention, 120)}`);
  lines.push("", `Unplaced: ${plan.unplaced.length}`);
  for (const u of plan.unplaced.slice(0, 10)) lines.push(`  ${u.id}  ${clean(u.reason, 120)}`);
  if (plan.unplaced.length > 10) lines.push(`  … and ${plan.unplaced.length - 10} more`);
  if (plan.note) lines.push("", `Note: ${clean(plan.note, 600)}`);
  if (opts.problems.length) lines.push("", "Checks:", ...opts.problems.map((p) => `  ${p}`));
  return lines;
}

export function fileSummary(plan: FilePlan, opts: { dryRun: boolean; unfiledBefore: number; unfiledAfter?: number | undefined }): string[] {
  const n = new Set(plan.filed.flatMap((f) => f.itemIds)).size;
  const head = opts.dryRun
    ? `Dry run: would file ${n} of ${opts.unfiledBefore} unfiled kept items (nothing sent).`
    : `Filed ${n} of ${opts.unfiledBefore} unfiled kept items${opts.unfiledAfter !== undefined ? `; ${opts.unfiledAfter} still unfiled` : ""}.`;
  const lines = [head];
  for (const f of plan.filed) lines.push(`  ${clean(f.board, 60)}: ${f.itemIds.length}`);
  if (plan.left.length) {
    lines.push(`Left: ${plan.left.length}`);
    for (const l of plan.left.slice(0, 10)) lines.push(`  ${l.id}  ${clean(l.reason, 120)}`);
    if (plan.left.length > 10) lines.push(`  … and ${plan.left.length - 10} more`);
  }
  return lines;
}
