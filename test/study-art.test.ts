import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { png } from "./fixtures/images.ts";
import { art } from "../bin/study-art.ts";
import { studyEmbed } from "../src/store/page-doc.ts";

test("local HTML is offline and cannot use script to change the layout", async t => {
  const dir = mkdtempSync(join(tmpdir(), "art-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = join(dir, "source.html"), output = join(dir, "out.png");
  writeFileSync(input, "<h1>Count</h1><script>document.body.style.height='4000px'</script>");
  assert.deepEqual(await art(["--role", "cover", "--size", "390x260", input, output]),
    { role: "cover", createdWith: "local", file: output, width: 390, height: 260 });
  writeFileSync(input, '<img src="https://example.invalid/no.png">');
  await assert.rejects(art([input, output]), /missing inline/);
  assert.equal(studyEmbed("<p>one</p><style>table{}</style>"), null);
});

test("routes a prompt only to the selected adapter and never hands a provider the article", async t => {
  const dir = mkdtempSync(join(tmpdir(), "routes-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = join(dir, "prompt.txt");
  writeFileSync(input, "A synthetic test card");
  writeFileSync(input.replace(".txt", ".html"), "<h1>Private study</h1>");
  for (const via of ["codex", "gemini", "sample-provider"]) {
    const bin = join(dir, via);
    const name = "TABOR_ART_" + via.toUpperCase().replaceAll("-", "_");
    const old = process.env[name];
    try {
      delete process.env[name];
      const args = ["--via", via, input, bin + ".png"];
      await assert.rejects(art(args), /trusted absolute adapter/);
      writeFileSync(bin, `#!/usr/bin/env node
const data=JSON.parse(require("node:fs").readFileSync(0,"utf8"))
if (data.provider !== "${via}" || data.prompt !== "A synthetic test card" || Object.keys(data).length !== 4) process.exit(1)
process.stdout.write(Buffer.from("${Buffer.from(png(8,6)).toString("base64")}","base64"))`, { mode: 0o700 });
      process.env[name] = bin;
      assert.equal((await art(args)).createdWith, via);
      await assert.rejects(art([input.replace(".txt", ".html"), bin+".png", "--via", via]), /reviewed/);
    } finally {
      if (old === undefined) delete process.env[name];
      else process.env[name] = old;
    }
  }
});
