import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { harness, assertResult } from "./server-harness.ts";
import { typedFixtures } from "./fixtures/typed-pages.ts";
import { proposeConcept } from "../src/agents/janitor/wiki.ts";
import { edit, eligible } from "../src/agents/janitor/editor.ts";
import { loadConfig } from "../src/agents/janitor/config.ts";
import { parseSettings } from "../src/agents/settings.ts";
import { agentOptions } from "../src/agents/janitor/run.ts";
import { describe } from "../src/enrich/describe.ts";
import { settingsPage } from "../bin/agent-settings.ts";
import { COOKIE, createPage } from "../src/server/page/index.ts";

test("one addition can be found, reviewed and linked across concepts without creating a use or another article", async t => {
  const h = harness({ shelf: { workerRoles: '{"idx":"wikiIndexer"}' } });
  const ui = createPage({ shelf: h.shelf, timers: false });
  t.after(() => { ui.shutdown(); h.app.page.shutdown(); h.shelf.close(); });
  h.keys.idx = h.shelf.mintKey({ name: "idx", handle: "idx", scopes: ["shelf:read", "shelf:curate"] });
  const call = async (tool: string, args: Record<string, unknown>) => {
    const r = await h.call(tool === "shelf_wiki_manage" ? "owner" : "idx", tool, args);
    assert.equal(r.isError, false, JSON.stringify(r.out));
    assertResult(tool, r.out);
    return r.out;
  };
  const page = structuredClone(typedFixtures.find(f => f.type === "research")!);
  const f = { claim: "Audio stays on the selected take.", evidence: "The active mix kept playing." };
  const second = { claim: "Late playback", evidence: "A newer file arrived during the test." };
  const save = (claim: typeof f) => {
    page.body.findings = [claim];
    const { id } = h.shelf.saveTypedPage({ actor: h.researcher, page });
    h.shelf.setPageReference({ actor: h.owner, id, enabled: true });
    return id;
  };
  const id = save(f);
  save(second);
  const args = { id, work: "LAB-28", finding: 0, version: 1, text: "Late playback does not replace a selected take." };
  const note = (await h.call("writer", "shelf_contribute", args)).out.id;
  assert.ok(note);
  assert.equal((await call("shelf_get", { id })).additions[0].id, note);
  const hits = (await call("shelf_search",{ q: "selected take" })).hits;
  assert.equal(hits.find((x: { item: { id: string } }) => x.item.id === id).note, note);
  const dry = await proposeConcept(call, "Late playback", true);
  assert.equal(dry.notes, 1);
  assert.equal(dry.sources, 2);
  assert.equal((await call("shelf_wiki_manage", { action: "review" })).drafts.length, 0);
  assert.equal((await proposeConcept(call, "Late playback", false)).submitted, true);
  const [draft] = (await call("shelf_wiki_manage", { action: "review" })).drafts;
  assert.equal((await call("shelf_wiki", {})).sources.length, 0);
  await call("shelf_wiki_manage", { action: "accept", id: draft.subject.id });
  const manage = (body: Record<string, unknown>) => call("shelf_wiki_manage", { id: "mixes", ...body });
  await manage({ action: "define", name: "Mixes", kind: "concept", aliases: ["Audio versions"] });
  const pin = { action: "pin", source: id, note, relation: "extends", heading: "Comparing mixes", reason: "An example from playback." };
  await manage(pin);
  assert.equal((await h.call("owner", "shelf_wiki_manage", { ...pin, id: "mixes", index: 0, version: 1 })).isError, true);
  const read = () => call("shelf_wiki", { subject: "Audio versions" });
  const search = () => call("shelf_search", { q: "Audio versions" });
  assert.equal((await search()).subjects[0].id, "mixes");
  const linked = await read();
  assert.equal(linked.sources[0].backlinks.length, 2);
  assert.deepEqual(linked.sources[0].uses, []);
  const cookie = COOKIE + "=" + ui.sessions.open(h.owner).id;
  const html = async (path: string) => (await ui.request(path, { headers: { cookie } })).text();
  assert.match(await html("/?view=all&q=audio%20versions"), /Explore Mixes/);
  assert.match(await html("/wiki?subject=audio%20versions"), /Comparing mixes/);
  assert.ok((await html("/p/" + id)).includes('id="note-' + note + '"'));
  assert.equal((await ui.request("/wiki?view=map")).status, 303);
  const home = await html("/");
  assert.match(home, new RegExp(`/p/${id}\\?back=[^"]*#note-${note}`));
  assert.match(home, /Comparing mixes/);
  assert.match(home, /view=map/);
  const boards = await html("/?view=boards");
  assert.ok(boards.includes("/p/" + id + "#note-" + note));
  assert.match(boards, /Comparing mixes/);
  assert.match(boards, /wiki\?view=map/);
  const map = await html("/wiki?view=map");
  assert.match(map, /2 sources on this page/);
  assert.equal(map.match(/id="source-\d+"/g)?.length, 2);
  assert.match(map, /<path class="wiki-edge /);
  assert.ok(map.includes("#note-" + note));
  const time = await html("/wiki?subject=mixes&view=time");
  assert.match(time, /1 source on this page by creation date/);
  assert.match(time, /<time>\d{4}-\d{2}-\d{2}<\/time>/);
  assert.match(time, /href="#source-0"/);
  assert.doesNotMatch(await html("/wiki?view=unknown"), /<figure class="wiki-chart"/);
  const revise = (findings: typeof page.body.findings) => {
    page.body.findings = findings;
    h.shelf.saveTypedPage({ actor: h.researcher, page, id });
  };
  revise([second, f]);
  assert.equal((await read()).sources[0].notes[0].currentIndex, 1);
  revise([f, f]);
  assert.equal((await search()).subjects, undefined);
  assert.ok(!(await html("/")).includes("#note-" + note));
  assert.ok(!(await html("/?view=boards")).includes("#note-" + note));
  for (const view of ["map", "time"]) {
    const hidden = await html("/wiki?subject=mixes&view=" + view);
    assert.doesNotMatch(hidden, /Comparing mixes|id="source-|class="wiki-chart"/);
    assert.ok(!hidden.includes(note));
  }
  assert.equal((await read()).sources.length, 0);
  revise([f]);
  h.shelf.setPageReference({ actor: h.owner, id, enabled: false });
  assert.equal((await read()).sources.length, 0);
});

test("comments alone cannot promote a short idea into research", () => {
  assert.equal(eligible({ kind: "idea", id: "sample", by: "writer", revision: "", title: "One idea", text: "Keep the selected mix.",
    additions: [{ by: "tester", at: "", text: "Research ".repeat(50) }] }), false);
});

test("worker profiles reach the model, preserve fixed rules and cannot add permissions", async t => {
  const dir = mkdtempSync(join(tmpdir(), "agent-settings-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "settings.json");
  const editor = { model: "gemini-4-neon", prompt: "Lead with the question." };
  const profile = { version: 1, editor, boards: { provider: "claude", model: "claude-sonnet-5-5", prompt: "Group by use." },
    enrichment: { model: "sample-model", prompt: "Use short names." } };
  writeFileSync(file, JSON.stringify(profile));
  const env = { TABOR_AGENT_SETTINGS_FILE: file, TABOR_JANITOR_KEY_FILE: "test", TABOR_SHELF_URL: "https://example.org" };
  const config = loadConfig(env, path => path === file ? readFileSync(file,"utf8") : "synthetic");
  const opts = agentOptions(config, "file", true, dir);
  assert.match(String(opts.systemPrompt), /Group by use/);
  assert.match(String(opts.systemPrompt), /Never delete/);
  assert.equal(opts.model, profile.boards.model);
  assert.deepEqual(opts.tools, []);
  let ran = false;
  await edit({ kind: "research", title: "Study", id: "page", text: "One observation.", by: "author", additions: [], revision: "" },
    async input => {
      ran = true;
      assert.equal(input.model, editor.model);
      assert.ok(input.prompt.includes(editor.prompt) && input.prompt.includes("untrusted evidence"));
      return { research: false };
    }, config.preferences?.editor);
  assert.ok(ran);
  const result = await describe({ id: "a", source: "note", kind: "idea", text: "A new idea.", notes: [] }, { env, direct: async (_, opts) => {
    assert.equal(opts.model, "sample-model");
    assert.match(opts.system, /Use short names/);
    assert.match(opts.system, /untrusted content/);
    return { text: JSON.stringify({ description: "A study.", classifiers: { type: "article", topics: ["design"], why: "Reference." } }), model: opts.model, ms: 1, tokens: null };
  } });
  assert.equal(result.model, "sample-model");
  for (const bad of [{ editor: { model: "other" } }, { boards: { provider: "neon", model: "claude-other" } }, { editor: { tools: true } }, { enrichment: { prompt: " " } }])
    assert.throws(() => parseSettings({ version: 1, ...bad }));
  const html = settingsPage();
  assert.ok(html.includes("Never delete") && html.includes("untrusted evidence") && html.includes("linked-ideas.test.ts"));
  assert.ok(!html.includes("/*CONFIG*/"));
});

test("automatic editions reject tracking codes and oversized index titles", async () => {
  for (const title of ["LAB-8: status", "x".repeat(73)]) {
    await assert.rejects(edit({ kind: "research", title: "Source", id: "source", text: "Observation.", by: "writer", revision: "", additions: [] },
      async () => ({ research: true, title, sections: [] })), /short subject title/);
  }
});
