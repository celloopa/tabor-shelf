import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { schemas } from "../generated/contract.ts";
import type { AgentSettings } from "../generated/types.ts";

const validate = new Ajv2020({ strict: false }).compile<AgentSettings>(schemas["agent-settings"]!);

export const guidance = {
  boards: "Organize material by the questions and projects it can help with. Keep board names broad and reusable. A board is a browsing aid, never evidence of use.",
  editor: "Lead with the reusable idea in plain language. Put the project, session, version and test conditions in the body. Keep a short correction or example with the finding it changes. Explain disagreements and credit the contributor.",
  enrichment: "Use a short title that names the subject. Include concrete terms someone might search for. Distinguish the saved claim from what the evidence shows.",
};

export function parseSettings(value: unknown): AgentSettings {
  if (!validate(value)) throw Error("Invalid Tabor agent settings. Check the version, role, model and prompt.");
  const b = value.boards;
  if (b?.model && (!b.provider || (b.provider === "neon" ? !/^gemini-\d+(?:\.\d+)?-neon(?:-[a-z0-9]+)*$/.test(b.model) : !b.model.startsWith("claude-"))))
    throw Error("Choose a board model matching its provider.");
  return value;
}

export function settings(env: Record<string, string | undefined>, read = (file: string) => readFileSync(file, "utf8")): AgentSettings {
  const path = env.TABOR_AGENT_SETTINGS_FILE;
  if (!path) return { version: 1 };
  let value;
  try { value = JSON.parse(read(path)); }
  catch { throw Error("Cannot read Tabor agent settings JSON."); }
  return parseSettings(value);
}
