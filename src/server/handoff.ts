import { createHash } from "node:crypto";
import type { ShelfGetInput } from "../generated/types.ts";
import { ShelfError, type Actor, type Shelf } from "../store/index.ts";
import { workNotes } from "./articles.ts";
import { currentPage } from "./research.ts";

// A page version alone does not change when a contributor corrects a claim.
export function evidenceRevision(shelf: Shelf, actor: Actor, id: string, version: number) {
  return createHash("sha256").update(JSON.stringify([id, version, workNotes(shelf, actor, id)])).digest("hex");
}

export function verifyHandoff(shelf: Shelf, actor: Actor, id: string, pin: NonNullable<ShelfGetInput["handoff"]>) {
  const conflict = new ShelfError("conflict", "Review the current decision, walkthrough and additions before drafting.");
  if (shelf.accessLevel(actor) === "none") throw conflict;
  const page = (source: string, revision: string) => {
    const p = currentPage(shelf, actor, source);
    if (!p?.body?.practice || !shelf.isPageReference({ actor, id: source }) ||
        evidenceRevision(shelf, actor, source, p.version) !== revision) throw conflict;
    const r = p.body.practice;
    if (r.project !== pin.project || r.surface !== pin.surface || r.audience !== pin.audience ||
        r.build !== pin.build || r.schemaVersion !== pin.schemaVersion) throw conflict;
    return { record: r, version: p.version };
  };
  const w = page(id, pin.walkRevision);
  const walk = w.record;
  if (walk.format !== "walkthrough" || walk.result !== "passed" || walk.decision.id !== pin.decisionId ||
      walk.decision.selected !== pin.selected) throw conflict;
  const d = page(pin.decisionId, pin.decisionRevision);
  const decision = d.record;
  if (decision.format !== "case-study" || d.version !== walk.decision.version ||
      decision.selected !== pin.selected || !["shipped", "verified"].includes(decision.status) ||
      !decision.options.some(o => o.id === pin.selected && o.finding === walk.decision.finding)) throw conflict;
  return { draftOnly: true, walkVersion: w.version, decisionVersion: d.version, status: decision.status,
    decisionFinding: walk.decision.finding, stepFindings: walk.steps.map(s => s.finding) };
}
