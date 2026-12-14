// Offline editor. Only controller-owned instructions and synthetic inputs go into the file.
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { guidance, parseSettings } from "../src/agents/settings.ts";
import { DEFAULT_MODEL, DEFAULT_NEON_MODEL } from "../src/agents/janitor/config.ts";
import { EDITOR_RULES } from "../src/agents/janitor/editor.ts";
import { SYSTEM_PROMPT, fileTask, proposeTask, neonFilePrompt, neonProposePrompt } from "../src/agents/janitor/prompt.ts";
import { MODEL, SYSTEM, buildPrompt } from "../src/enrich/describe.ts";
import { schemas } from "../src/generated/contract.ts";

export function settingsPage() {
  const example = { items: [], boards: [], proposals: [], total: 0, capped: false, dryRun: false };
  const controls = {
    guidance, models: { claude: DEFAULT_MODEL, neon: DEFAULT_NEON_MODEL, enrichment: MODEL },
    schema: schemas["agent-settings"],
    templates: {
      claude: [SYSTEM_PROMPT, proposeTask(example), fileTask(example)],
      neon: [neonProposePrompt(example), neonFilePrompt(example)],
      editor: [EDITOR_RULES],
      enrichment: [SYSTEM, buildPrompt({ id: "sample", source: "idea", kind: "idea", text: "Sample observation.", notes: [] })],
    },
  };
  return readFileSync(new URL("./agent-settings.html", import.meta.url), "utf8")
    .replace("/*CONFIG*/", () => JSON.stringify(controls).replaceAll("<", "\\u003c"));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [, , op, file] = process.argv;
  if (op === "check" && file) {
    let value;
    try { value = JSON.parse(readFileSync(file, "utf8")); }
    catch { throw Error("Cannot read settings JSON."); }
    parseSettings(value);
    console.log("Settings valid. No model calls or worker changes.");
  } else if (op === "open" && file) {
    writeFileSync(file, settingsPage(), { flag: "wx", mode: 0o600 });
    console.log("Saved the offline settings editor.");
  } else throw Error("Use agent-settings open NEW.html or check SETTINGS.json");
}
