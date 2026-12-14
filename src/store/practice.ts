import type { PracticeRecord, ResearchPageBody } from "../generated/types.ts";
import { findingKey, positions } from "./findings.ts";

export function practiceError(body: ResearchPageBody): string | null {
  const p = body.practice;
  if (!p) return null;
  const indices = positions(JSON.stringify(body));
  const valid = (i: number) => body.findings[i] && indices.get(findingKey(body, i)) === i;
  for (const row of p.format === "case-study" ? p.options : p.steps) {
    if (!valid(row.finding)) return "use a unique finding that exists";
    if (!body.figures?.[row.figure]) return "each option or step needs a figure from this study";
  }
  if (p.format === "case-study") {
    const ids = new Set(p.options.map(o => o.id));
    if (ids.size !== p.options.length) return "use a different ID for each option";
    if (p.status === "proposed" ? p.selected !== undefined : !p.selected || !ids.has(p.selected))
      return "select an existing option only after a decision";
    const released = p.status === "shipped" || p.status === "verified";
    if (released ? !p.build || p.implementation === undefined || !valid(p.implementation)
      : p.build !== undefined || p.implementation !== undefined) return "a shipped decision needs a build and implementation finding";
    if (p.status === "verified" ? p.outcome === undefined || !valid(p.outcome) : p.outcome !== undefined)
      return "only a verified decision has an outcome finding";
  }
  return null;
}

// Shared by the reading view, voice check and editor. Keep the original evidence in findings.
export function practiceLines(p: PracticeRecord): string[] {
  if (p.format === "case-study") return [
    p.problem, p.constraints,
    ...p.options.map(o => o.name + " (" + (p.selected === o.id ? p.status : p.selected ? "set aside" : "proposed") +
      ", figure " + (o.figure + 1) + ", finding " + (o.finding + 1) + "). " + o.reason),
    ...(p.build ? ["Build " + p.build + " · implementation in finding " + (p.implementation! + 1)] : []),
    ...(p.outcome !== undefined ? ["Outcome in finding " + (p.outcome + 1)] : []),
  ];
  return [p.goal, [p.build, p.device, p.viewport.width + " × " + p.viewport.height, p.result].join(" · "), p.start,
    ...p.steps.flatMap((s, i) => [`${i+1}. ${s.action} (figure ${s.figure+1}, finding ${s.finding+1})`,
      "Expected · " + s.expected, "Observed · " + s.observed]),
    ...p.exceptions, p.followUp, p.retest];
}
