// Offline authoring checks only. Tabor verifies media ownership when saving.
import { readFileSync } from "node:fs";
import { studyError } from "../../../src/store/study-check.ts";
export { studyError };

if (import.meta.main) {
  try {
    if (process.argv.length !== 3) throw new Error();
    const page = JSON.parse(readFileSync(process.argv[2]!, "utf8"));
    const error = studyError(page);
    if (error) {
      console.error(error);
      process.exitCode = 1;
    } else {
      console.log(`Valid study structure. Findings=${page.body.findings.length}, figures=${page.body.figures?.length ?? 0}, ${Buffer.byteLength(JSON.stringify(page))} JSON bytes. No upload or save.`);
    }
  } catch {
    console.error("Expected one readable study JSON file.");
    process.exitCode = 1;
  }
}
