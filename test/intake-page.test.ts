// APP-140: the Trail's change report for automated saves, home's line while one stands, and the owner's guarded Undo.
// The store's intakeChanges and undoIntake come from another ticket: here each test gives its own shelf instance a
// synthetic double of those two calls, so the page is checked against their contract alone. Synthetic data only.
import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./server-harness.ts";
import { ShelfError } from "../src/store/index.ts";
import type { IntakeChange } from "../src/server/page/views.ts";

const ORIGIN = "http://localhost";
const ago = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
const ulid = (n: number) => `01JTEST${String(n).padStart(19, "0")}`;

function setup(changes: IntakeChange[] | null, autoIntake = false) {
  const h = harness({ shelf: { autoIntake }, deps: { basePath: "/shelf" } });
  const undos: string[] = [];
  if (changes) {
    Object.assign(h.shelf, {
      intakeChanges: (actor: { handle: string }) => {
        if (actor.handle !== h.shelf.ownerHandle) throw new ShelfError("forbidden", "owner only");
        return changes;
      },
      undoIntake: (_actor: unknown, id: string) => {
        undos.push(id);
        const x = changes.find((c) => c.id === id);
        if (!x) throw new ShelfError("not-found", "no such change");
        if (x.undone || !x.canUndo) return { changed: false };
        x.undone = true;
        return { changed: true };
      },
    });
  }
  const { id: sid, session } = h.app.page.sessions.open(h.owner);
  const cookie = `tabor_session=${sid}`;
  const get = async (path: string) => {
    const r = await h.app.request(`/shelf${path}`, { headers: { cookie } });
    assert.equal(r.status, 200, path);
    return { text: await r.text() };
  };
  const form = (fields: Record<string, string>, headers: Record<string, string> = { origin: ORIGIN }) =>
    h.app.request("/shelf/intake/undo", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie, ...headers }, body: new URLSearchParams(fields).toString() });
  const json = (body: unknown, headers: Record<string, string> = {}) =>
    h.app.request("/shelf/intake/undo", { method: "POST", headers: { "content-type": "application/json", cookie, origin: ORIGIN, "x-csrf-token": session.csrf, ...headers }, body: JSON.stringify(body) });
  return { h, csrf: session.csrf, undos, get, form, json, close: () => { h.app.page.shutdown(); h.shelf.close(); } };
}

const sample = (): IntakeChange[] => [
  { id: ulid(1), itemId: ulid(101), kind: "research", title: "Synthetic study <b>one</b>", by: "researcher", at: ago(1), canUndo: false, undone: false, needsEvidence: true },
  { id: ulid(2), itemId: ulid(102), kind: "link", title: "Synthetic link two", by: "writer", at: ago(2), canUndo: true, undone: false },
  { id: ulid(3), itemId: ulid(103), kind: "idea", title: "Synthetic note three", by: "researcher", at: ago(3), canUndo: false, undone: false },
  { id: ulid(4), itemId: ulid(104), kind: "link", title: "Synthetic link four", by: "researcher", at: ago(4), canUndo: true, undone: true },
  { id: ulid(5), itemId: ulid(105), kind: "link", title: "Synthetic old link", by: "writer", at: ago(24 * 10), canUndo: true, undone: false },
];

const report = (text: string) => text.slice(text.indexOf(`<section class="intake"`), text.indexOf("</section>", text.indexOf(`<section class="intake"`)));

test("trail: automated saves grouped by author, with title link, time and what happened; prompts only where needed", async () => {
  const t = setup(sample());
  try {
    const p = await t.get("/?view=trail");
    const r = report(p.text);
    assert.match(r, /<h2 id="intake-h">Automated saves<\/h2>/);
    // Grouped: researcher first (its newest is newest), then writer; the 10-day-old save is outside the 7-day trail.
    assert.ok(r.indexOf(`<span class="agent">researcher</span>`) < r.indexOf(`<span class="agent">writer</span>`));
    assert.match(r, /<span class="agent">researcher<\/span> <span class="meta">3 items, 1 undone<\/span>/);
    assert.match(r, /<span class="agent">writer<\/span> <span class="meta">1 item<\/span>/);
    assert.doesNotMatch(r, /Synthetic old link/);
    // Title is a link to the item; the title is escaped.
    assert.match(r, new RegExp(`<a class="ct" href="/shelf/p/${ulid(101)}"[^>]*>Synthetic study &lt;b&gt;one&lt;/b&gt;</a>`));
    assert.match(r, /Awaiting a figure · <time datetime="[^"]+">/);
    assert.match(r, /Added a note · /);
    assert.match(r, /Added a link, then undone · /);
    // Missing evidence: says how to fix it and links the study.
    assert.match(r, /Ask researcher to add a captioned image.*republish/);
    assert.doesNotMatch(r, /no sources|can't be cited/);
    assert.equal(r.match(/action="\/shelf\/intake\/undo"/g)?.length, 1);
    assert.doesNotMatch(r, new RegExp(`name="id" value="${ulid(1)}"`));
    assert.match(r, new RegExp(`name="id" value="${ulid(2)}"`));
    assert.doesNotMatch(r, new RegExp(`name="id" value="${ulid(3)}"`));
    assert.doesNotMatch(r, new RegExp(`name="id" value="${ulid(4)}"`));
    assert.match(r, /<button type="submit" class="kit-button" data-style="secondary" data-size="compact" aria-label="Undo adding Synthetic link two">Undo<\/button>/);
    assert.match(r, new RegExp(`name="csrf" value="${t.csrf}"`));
    assert.doesNotMatch(r, /Keep/);
    // 30 days brings the old one in; Uses and Janitor leave the report out.
    assert.match(report((await t.get("/?view=trail&days=30")).text), /Synthetic old link/);
    assert.match((await t.get("/?view=trail&only=save")).text, /<section class="intake"/);
    assert.doesNotMatch((await t.get("/?view=trail&only=use")).text, /<section class="intake"/);
  } finally {
    t.close();
  }
});

test("home: a line to the report only while a save this week still stands", async () => {
  const changes = sample();
  const t = setup(changes);
  try {
    let home = (await t.get("/")).text;
    assert.match(home, /<a class="janitor" href="\/shelf\/\?view=trail#intake">/);
    assert.match(home, /2 automated saves in the last 7 days/);
    assert.match(home, /1 study needs a figure/);
    for (const x of changes) x.undone = true;
    home = (await t.get("/")).text;
    assert.doesNotMatch(home, /automated save/);
    assert.doesNotMatch((await t.get("/?view=trail")).text, /<button[^>]*>Undo<\/button><\/form><\/li>/);
  } finally {
    t.close();
  }
  for (const empty of [[], null]) {
    const u = setup(empty);
    try {
      assert.doesNotMatch((await u.get("/")).text, /automated save/);
      assert.doesNotMatch((await u.get("/?view=trail")).text, /<section class="intake"/);
    } finally {
      u.close();
    }
  }
});

test("undo: a guarded owner POST that says how it went, stale included", async () => {
  const t = setup(sample());
  try {
    const back = "/shelf/?view=trail";
    // Refusals: no session, wrong origin, missing CSRF, a bad id.
    const anon = await t.h.app.request("/shelf/intake/undo", { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify({ id: ulid(2) }) });
    assert.equal(anon.status, 401);
    assert.equal((await t.form({ csrf: t.csrf, id: ulid(2), back }, { origin: "https://evil.example" })).status, 403);
    assert.equal((await t.form({ id: ulid(2), back })).status, 403);
    assert.equal((await t.json({ id: "../x" })).status, 400);
    assert.deepEqual(t.undos, []);

    // A form undoes and comes back to the trail with a plain line.
    const ok = await t.form({ csrf: t.csrf, id: ulid(2), back });
    assert.equal(ok.status, 303);
    assert.equal(ok.headers.get("location"), `${back}&said=intake-undone#ic-${ulid(2)}`);
    assert.deepEqual(t.undos, [ulid(2)]);
    const after = await t.get(`/?view=trail&said=intake-undone`);
    assert.match(after.text, /<p class="said" role="status">Undone\. The original is still available\.<\/p>/);
    assert.match(report(after.text), /Synthetic link two<\/a><p class="meta">Added a link, then undone/);

    // The same again is stale: nothing changes, and the page says so.
    const again = await t.form({ csrf: t.csrf, id: ulid(2), back });
    assert.equal(again.headers.get("location"), `${back}&said=intake-stale`);
    assert.match((await t.get("/?view=trail&said=intake-stale")).text, /<p class="err" role="alert">This save has changed or was already undone\. Check the latest entry\.<\/p>/);
    // JSON: the store's answer; a change that's gone is stale, not an error.
    assert.deepEqual(await (await t.json({ id: ulid(5) })).json(), { id: ulid(5), changed: true });
    assert.deepEqual(await (await t.json({ id: ulid(99) })).json(), { id: ulid(99), changed: false });
    const logs = t.h.lines.filter((l) => l.op === "intake-undo");
    assert.ok(logs.length >= 4 && logs.every((l) => l.ok === true && !JSON.stringify(l).includes("Synthetic")));
  } finally {
    t.close();
  }
});

test("undo: held to the page's write limit", async () => {
  const t = setup(sample());
  try {
    let last = 0;
    for (let i = 0; i < 301; i++) last = (await t.json({ id: ulid(3) })).status;
    assert.equal(last, 429);
  } finally {
    t.close();
  }
});

test("undo: an unknown change leaves the shelf untouched and the form says stale", async () => {
  const t = setup(null);
  try {
    const r = await t.form({ csrf: t.csrf, id: ulid(2), back: "/shelf/?view=trail" });
    assert.equal(r.headers.get("location"), "/shelf/?view=trail&said=intake-stale");
  } finally {
    t.close();
  }
});

test("a writer saves through MCP, the owner can undo once in Trail, and the original survives", async () => {
  const t = setup(null, true);
  try {
    const text = "Keep the receipt with the delivery confirmation";
    const save = await t.h.call("researcher", "shelf_save", { text });
    assert.equal(save.isError, false);
    assert.equal(save.out.item.state, "kept");
    const trail = report((await t.get("/?view=trail")).text);
    assert.match(trail, /Added a note/);
    assert.ok(trail.includes(save.out.item.id));
    const id = /name="id" value="([0-9A-Z]{26})"/.exec(trail)?.[1];
    assert.ok(id, "the report must offer an undo for the new note");
    assert.deepEqual(await (await t.json({ id })).json(), { id, changed: true });
    assert.deepEqual(await (await t.json({ id })).json(), { id, changed: false });
    const item = t.h.shelf.get({ actor: t.h.owner, id: save.out.item.id });
    assert.equal(item?.state, "suggested");
    assert.equal(item?.text, text);
    const after = report((await t.get("/?view=trail")).text);
    assert.match(after, /Added a note, then undone/);
    assert.doesNotMatch(after, /intake\/undo/);
  } finally {
    t.close();
  }
});

test("pending study stays actionable beyond a week, without a zero-save headline", async () => {
  const t = setup([{ ...sample()[0]!, at: ago(24 * 12) }]);
  try {
    const home = (await t.get("/")).text;
    assert.match(home, /class="h">1 study needs a figure/);
    assert.doesNotMatch(home, /0 automated saves/);
    assert.match(report((await t.get("/?view=trail")).text), /Ask researcher to add a captioned image/);
  } finally {
    t.close();
  }
});

test("Trail names opaque links from the save note and shows only a local thumbnail once available", async () => {
  const t = setup(null, true);
  try {
    const url = "https://example.com/screens/14f6e94e-839a-4ef6-a34e-47bba21cf995";
    const save = await t.h.call("researcher", "shelf_save", { url, note: "why: Trim & preview" });
    const first = report((await t.get("/?view=trail")).text);
    assert.match(first, /Trim &amp; preview/);
    assert.doesNotMatch(first, /14f6e94e|ic-preview/);
    const getMany = t.h.shelf.getMany.bind(t.h.shelf);
    t.h.shelf.getMany = input => {
      const found = getMany(input);
      const item = found.get(save.out.item.id);
      if (item) Object.assign(item, { picture: { url: "/f/" + ulid(888) } });
      return found;
    };
    const after = report((await t.get("/?view=trail&only=save")).text);
    assert.ok(after.includes('src="/shelf/f/' + ulid(888) + '"'));
    assert.doesNotMatch(after, /src="https?:/);
    assert.match(after, /Undo adding Trim &amp; preview/);
  } finally {
    t.close();
  }
});
