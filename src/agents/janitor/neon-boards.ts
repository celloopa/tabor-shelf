// Bounded alternate board-plan controller for Neon (APP-126).
// Neon receives shelf data in the prompt and returns JSON only: it gets no tools, no shelf URL and no shelf key.
// The local controller validates the plan strictly and applies only the mode's approved scoped MCP call(s).
import { FILE_PLAN_SCHEMA, PROPOSE_PLAN_SCHEMA, validateFilePlan, validateProposePlan, type FilePlan, type ProposePlan } from "./plan.ts";
import { neonFilePrompt, neonProposePrompt } from "./prompt.ts";
import { digestItem, type CallTool } from "./shelf.ts";

export interface NeonJsonInput {
  prompt: string;
  schema: object;
  model: string;
}

export type NeonJsonFn = (input: NeonJsonInput) => Promise<unknown>;

const FILE_CHUNK = 100;

/** Loads the external Neon runner (`src/agents/janitor/neon.ts`) on demand so it is never bundled or required for tests. */
export async function loadNeonJson(moduleUrl = new URL("./neon.ts", import.meta.url).href): Promise<NeonJsonFn> {
  let mod: unknown;
  try {
    mod = await import(moduleUrl);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === "ERR_MODULE_NOT_FOUND" || code === "ENOENT") {
      throw new Error("neon provider unavailable: src/agents/janitor/neon.ts is not installed");
    }
    throw new Error(`failed to load neon provider module (${code ?? "import error"})`);
  }
  const fn = (mod as { neonJson?: unknown })?.neonJson;
  if (typeof fn !== "function") {
    throw new Error("neon provider module src/agents/janitor/neon.ts must export async function neonJson");
  }
  return fn as NeonJsonFn;
}

export const defaultNeonJson: NeonJsonFn = async (input) => {
  const fn = await loadNeonJson();
  return await fn(input);
};

export async function planNeonPropose(opts: {
  neonJson?: NeonJsonFn | undefined;
  guidance?: string;
  model: string;
  items: any[];
  boards: Array<{ name: string; intention: string; itemCount: number }>;
  proposals: unknown[];
  total: number;
  capped: boolean;
  leftovers: Array<{ id: string; reason: string }>;
}): Promise<ProposePlan> {
  const prompt = neonProposePrompt({
    items: opts.items.map(digestItem),
    boards: opts.boards,
    proposals: opts.proposals,
    total: opts.total,
    capped: opts.capped,
    leftovers: opts.leftovers,
  });
  const run = opts.neonJson ?? defaultNeonJson;
  const raw = await run({ prompt: (opts.guidance ? opts.guidance + "\n" : "") + prompt, schema: PROPOSE_PLAN_SCHEMA, model: opts.model });
  return validateProposePlan(raw, opts.items.map((it) => it.id));
}

export async function applyNeonPropose(call: CallTool, plan: ProposePlan): Promise<{ id: string; version: number }> {
  const note = plan.note.trim();
  const res = await call("shelf_board_propose", {
    boards: plan.boards,
    ...(note ? { note } : {}),
  });
  return { id: res.proposal.id as string, version: res.proposal.version as number };
}

export async function planNeonFile(opts: {
  neonJson?: NeonJsonFn | undefined;
  guidance?: string;
  model: string;
  items: any[];
  boards: Array<{ name: string; intention: string; itemCount: number }>;
}): Promise<FilePlan> {
  const prompt = neonFilePrompt({
    items: opts.items.map(digestItem),
    boards: opts.boards,
  });
  const run = opts.neonJson ?? defaultNeonJson;
  const raw = await run({ prompt: (opts.guidance ? opts.guidance + "\n" : "") + prompt, schema: FILE_PLAN_SCHEMA, model: opts.model });
  return validateFilePlan(raw, opts.items.map((it) => it.id), opts.boards.map((b) => b.name));
}

/** Deterministically applies a validated file plan via shelf_board_file in chunks of at most 100 items per call. */
export async function applyNeonFile(call: CallTool, plan: FilePlan): Promise<number> {
  let calls = 0;
  for (const entry of plan.filed) {
    for (let i = 0; i < entry.itemIds.length; i += FILE_CHUNK) {
      const chunk = entry.itemIds.slice(i, i + FILE_CHUNK);
      if (chunk.length === 0) continue;
      await call("shelf_board_file", { board: entry.board, itemIds: chunk });
      calls++;
    }
  }
  return calls;
}

export function neonFooter(model: string, calls: string[]): string {
  return `(${model}, provider neon, no model tools, controller calls: ${calls.length ? calls.join(", ") : "none"})`;
}
