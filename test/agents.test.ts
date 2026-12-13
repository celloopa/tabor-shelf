// The Agents view and handoffs (spec part 17, APP-106): migration 13, the store's pick up, take back and handoff list,
// shelf_get's quiet pickup and the shelf_pick_up tool, the page's hand, take back and "I've read it" routes with their
// refusals and the delayed mention, the Team, Handoffs and agent pages, and visibility: an agent's view never shows what
// that agent can't read. All data is synthetic (example.com URLs, made-up handles and notes).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { cancelQueued, knownHandles, leftQueued, listRows, migrateMentions, queueMentions } from "../src/mentions/index.ts";
import { recordCitations } from "../src/server/citations.ts";
import { createPage } from "../src/server/page/index.ts";
import { UNDO_MS } from "../src/server/page/pending.ts";
import { migrate, MIGRATIONS } from "../src/store/migrations.ts";
import { ShelfError } from "../src/store/store.ts";
import { fakeEmbedder, makeShelf, pageClient } from "./helpers.ts";
import { assertResult, harness } from "./server-harness.ts";

const code = (c: string) => (e: unknown) => e instanceof ShelfError && e.code === c;
const T0 = Date.parse("2026-12-10T18:00:00Z"); // a Thursday, 10:00 Pacific

function setup() {
  const clock = { t: T0 };
  const fx = makeShelf({ embedder: fakeEmbedder(), now: () => new Date(clock.t) });
  fx.keys.janitor = fx.shelf.mintKey({ name: "janitor", handle: "janitor", scopes: ["shelf:read", "shelf:curate"] });
  migrateMentions(fx.shelf.db);
  const known = knownHandles("owner,researcher,writer");
  const app = createPage({
    shelf: fx.shelf, now: () => clock.t, timers: false, log: () => {},
    mentions: { queue: (i) => queueMentions(fx.shelf.db, { ...i, known }), kick: () => {}, cancel: (p) => cancelQueued(fx.shelf.db, p, clock.t), told: (p) => leftQueued(fx.shelf.db, p) > 0 },
  });
  const pc = pageClient(app, fx.keys.owner!);
  const save = (who: "owner" | "researcher" | "writer", url: string, extra: Record<string, unknown> = {}) => fx.shelf.save({ actor: fx[who], url, ...extra }).item!.id;
  const json = (s: { cookie: string; csrf: string }, path: string, body: unknown, headers: Record<string, string> = {}) =>
    pc.req(path, { method: "POST", cookie: s.cookie, headers: { "content-type": "application/json", origin: pc.origin, "x-csrf-token": s.csrf, ...headers }, body: JSON.stringify(body) });
  const page = async (s: { cookie: string }, path: string) => (await pc.req(path, { cookie: s.cookie })).text();
  /** The shelf meets agents by their work: a save each, so a hand to them is to an agent it knows. */
  const meet = (...who: Array<"researcher" | "writer">) => { for (const w of who) save(w, `https://example.com/seen/${w}`); };
  return { ...fx, clock, app, pc, save, json, page, meet };
}

// ---------------------------------------------------------------- migration 13

test("migration 13 applies to a copy of a v12 database with rows, then is a no-op; via is checked", () => {
  const dir = mkdtempSync(join(tmpdir(), "agents-v12-"));
  try {
    const db = new DatabaseSync(join(dir, "v12.db"));
    db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)");
    for (const m of MIGRATIONS.filter((m) => m.version <= 12)) { db.exec(m.sql); db.prepare("INSERT INTO schema_migrations VALUES (?, ?, ?)").run(m.version, m.name, "2026-12-01"); }
    db.prepare("INSERT INTO items (id, kind, url, url_key, state, visibility, created_at, updated_at) VALUES ('01JZ0000000000000000000001', 'link', 'https://example.com/a', 'example.com/a', 'kept', 'shared', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')").run();
    assert.deepEqual(migrate(db), MIGRATIONS.filter((m) => m.version > 12).map((m) => m.version));
    assert.deepEqual(migrate(db), []);
    db.prepare("INSERT INTO handoff_pickups (item_id, handle, at, via) VALUES ('01JZ0000000000000000000001', 'researcher', '2026-12-02T00:00:00Z', 'get')").run();
    assert.throws(() => db.prepare("INSERT INTO handoff_pickups (item_id, handle, at, via) VALUES ('01JZ0000000000000000000001', 'researcher', '2026-12-03T00:00:00Z', 'peek')").run(), /CHECK/);
    db.exec("PRAGMA foreign_keys = ON; DELETE FROM items");
    assert.equal((db.prepare("SELECT count(*) AS n FROM handoff_pickups").get() as { n: number }).n, 0, "a deleted item takes its pickups with it");
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------- the store

test("pickUp: only a waiting handoff is picked up, once; nothing handed answers false; a private item is null", () => {
  const h = setup();
  const id = h.save("researcher", "https://example.com/hand/one");
  assert.deepEqual(h.shelf.pickUp({ actor: h.writer, id, via: "mark" }), { id, pickedUp: false, recorded: false });
  h.shelf.tag({ actor: h.researcher, id, handles: ["writer"], note: "For the notes." });
  h.clock.t += 60_000;
  const first = h.shelf.pickUp({ actor: h.writer, id, via: "mark" })!;
  assert.equal(first.pickedUp, true);
  assert.equal(first.recorded, true);
  assert.equal(first.at, new Date(h.clock.t).toISOString());
  h.clock.t += 60_000;
  assert.deepEqual(h.shelf.pickUp({ actor: h.writer, id, via: "get" }), { ...first, recorded: false }, "a second read keeps the first pickup, and says it didn't record it");
  assert.equal((h.shelf.db.prepare("SELECT count(*) AS n FROM handoff_pickups").get() as { n: number }).n, 1);
  // Passed again later (his own save of it, for writer): waiting again until the next read.
  h.save("owner", "https://example.com/hand/one", { for: ["writer"] });
  assert.equal(h.shelf.handoffs({ actor: h.owner }).find((x) => x.from === "owner")!.pickedUpAt, undefined);
  h.clock.t += 60_000;
  assert.ok(h.shelf.pickUp({ actor: h.writer, id, via: "get" })!.at! > first.at!);
  // A tag to yourself is no handoff.
  const own = h.save("researcher", "https://example.com/hand/own");
  h.shelf.tag({ actor: h.researcher, id: own, handles: ["researcher"] });
  assert.deepEqual(h.shelf.pickUp({ actor: h.researcher, id: own, via: "mark" }), { id: own, pickedUp: false, recorded: false });
  // Private stays private: the agent can't see it, so there is nothing to pick up.
  const priv = h.save("owner", "https://example.com/hand/private");
  h.shelf.tag({ actor: h.owner, id: priv, handles: ["researcher"] });
  h.shelf.setVisibility({ actor: h.owner, id: priv, visibility: "private" });
  assert.equal(h.shelf.pickUp({ actor: h.researcher, id: priv, via: "mark" }), null);
  assert.throws(() => h.shelf.pickUp({ actor: h.researcher, id, via: "owner" }), code("forbidden"));
});

test("pickUp by get is audited only when it records; mark always is", () => {
  const h = setup();
  const id = h.save("owner", "https://example.com/hand/audit");
  const n = () => (h.shelf.db.prepare("SELECT count(*) AS n FROM audit WHERE op = 'pick-up'").get() as { n: number }).n;
  h.shelf.pickUp({ actor: h.researcher, id, via: "get" });
  assert.equal(n(), 0);
  h.shelf.tag({ actor: h.owner, id, handles: ["researcher"] });
  h.shelf.pickUp({ actor: h.researcher, id, via: "get" });
  assert.equal(n(), 1);
  h.shelf.pickUp({ actor: h.researcher, id, via: "get" });
  assert.equal(n(), 1);
  h.shelf.pickUp({ actor: h.researcher, id, via: "mark" });
  assert.equal(n(), 2);
});

test("takeBack: the owner's own tag and save-for go; a picked-up handoff stays (conflict); owner only", () => {
  const h = setup();
  const a = h.save("owner", "https://example.com/back/a");
  h.shelf.tag({ actor: h.owner, id: a, handles: ["researcher"] });
  assert.deepEqual(h.shelf.takeBack({ actor: h.owner, id: a, handle: "researcher" }), { id: a, handle: "researcher", removed: true });
  assert.equal(h.shelf.handoffs({ actor: h.owner }).length, 0);
  assert.deepEqual(h.shelf.takeBack({ actor: h.owner, id: a, handle: "researcher" }), { id: a, handle: "researcher", removed: false });

  const b = h.save("owner", "https://example.com/back/b", { for: ["researcher", "writer"] });
  assert.equal(h.shelf.handoffs({ actor: h.owner }).filter((x) => x.itemId === b).length, 2);
  h.shelf.takeBack({ actor: h.owner, id: b, handle: "researcher" });
  assert.deepEqual(h.shelf.handoffs({ actor: h.owner }).filter((x) => x.itemId === b).map((x) => x.to), ["writer"]);

  h.clock.t += 1000;
  h.shelf.pickUp({ actor: h.writer, id: b, via: "get" });
  assert.throws(() => h.shelf.takeBack({ actor: h.owner, id: b, handle: "writer" }), code("conflict"));
  assert.throws(() => h.shelf.takeBack({ actor: h.researcher, id: b, handle: "writer" }), code("forbidden"));
  // Someone else's handoff isn't his to take back.
  const c = h.save("researcher", "https://example.com/back/c");
  h.shelf.tag({ actor: h.researcher, id: c, handles: ["writer"] });
  assert.equal(h.shelf.takeBack({ actor: h.owner, id: c, handle: "writer" }).removed, false);
  assert.equal(h.shelf.handoffs({ actor: h.owner }).filter((x) => x.itemId === c).length, 1);
});

test("handoffs: tags and saves-for, newest first, a save that also tags is one row, pickups attached; owner only", () => {
  const h = setup();
  const a = h.save("researcher", "https://example.com/list/a", { for: ["writer"], note: "Read the middle." });
  h.clock.t += 1000;
  const b = h.save("owner", "https://example.com/list/b");
  h.shelf.tag({ actor: h.owner, id: b, handles: ["researcher"], note: "Start here." });
  h.clock.t += 1000;
  h.shelf.pickUp({ actor: h.researcher, id: b, via: "mark" });
  const list = h.shelf.handoffs({ actor: h.owner });
  assert.deepEqual(list.map((x) => [x.itemId, x.from, x.to, x.via]), [[b, "owner", "researcher", "tag"], [a, "researcher", "writer", "save"]]);
  assert.equal(list[0]!.note, "Start here.");
  assert.equal(list[0]!.pickedUpAt, new Date(h.clock.t).toISOString());
  assert.equal(list[1]!.pickedUpAt, undefined);
  assert.equal(h.shelf.handoffs({ actor: h.owner, itemId: a }).length, 1);
  assert.throws(() => h.shelf.handoffs({ actor: h.researcher }), code("forbidden"));
});

test("handlesSeen and readableBy: the team, and only what a handle's own keys can read", () => {
  const h = setup();
  const shared = h.save("researcher", "https://example.com/read/shared", { for: ["scout"] });
  const priv = h.save("owner", "https://example.com/read/private");
  h.shelf.setVisibility({ actor: h.owner, id: priv, visibility: "private" });
  const tossed = h.save("writer", "https://example.com/read/tossed");
  h.shelf.review({ actor: h.owner, ids: [tossed], action: "toss" });
  const seen = h.shelf.handlesSeen(h.owner);
  for (const x of ["owner", "researcher", "writer", "janitor"]) assert.ok(seen.includes(x), x);
  // A name only ever saved "for" (or tagged), with no key and no work of its own, is a topic word, not an agent.
  assert.ok(!seen.includes("scout"), "scout");
  // A live key makes its handle an agent before it acts; a revoked one doesn't.
  h.shelf.mintKey({ name: "t-reader", handle: "reader", scopes: ["shelf:read"] });
  h.shelf.mintKey({ name: "t-gone", handle: "gone", scopes: ["shelf:read"] });
  h.shelf.revokeKey("t-gone");
  const later = h.shelf.handlesSeen(h.owner);
  assert.ok(later.includes("reader") && !later.includes("gone"), "live key only");
  assert.deepEqual(seen, [...seen].sort());
  assert.deepEqual([...h.shelf.readableBy(h.owner, "researcher", [shared, priv, tossed])], [shared]);
  assert.deepEqual([...h.shelf.readableBy(h.owner, "owner", [shared, priv, tossed])].sort(), [shared, priv, tossed].sort());
  // A handle with keys that don't reach the shelf reads nothing.
  h.shelf.setAccess(h.owner, "shelf", "handle:researcher", "read");
  assert.deepEqual([...h.shelf.readableBy(h.owner, "writer", [shared])], []);
  assert.deepEqual([...h.shelf.readableBy(h.owner, "researcher", [shared])], [shared]);
  assert.throws(() => h.shelf.readableBy(h.researcher, "writer", [shared]), code("forbidden"));
});

// ---------------------------------------------------------------- the tools

test("shelf_get picks up quietly; shelf_pick_up answers by its contract, notFound for what the key can't read", async () => {
  const h = harness();
  const id = (await h.call("owner", "shelf_save", { url: "https://example.com/tool/a" })).out.item.id;
  const none = await h.call("researcher", "shelf_pick_up", { id });
  assert.equal(none.isError, false);
  assertResult("shelf_pick_up", none.out);
  assert.deepEqual(none.out, { id, pickedUp: false });
  await h.call("owner", "shelf_tag", { id, handles: ["researcher"] });
  await h.call("researcher", "shelf_get", { id });
  const after = await h.call("researcher", "shelf_pick_up", { id });
  assertResult("shelf_pick_up", after.out);
  assert.equal(after.out.pickedUp, true);
  const via = h.shelf.db.prepare("SELECT via FROM handoff_pickups WHERE item_id = ?").all(id) as Array<{ via: string }>;
  assert.deepEqual(via.map((r) => r.via), ["get"], "shelf_get recorded it; the mark found it already picked up");
  const priv = (await h.call("owner", "shelf_save", { url: "https://example.com/tool/private" })).out.item.id;
  await h.call("owner", "shelf_tag", { id: priv, handles: ["researcher"] });
  await h.call("owner", "shelf_set_visibility", { id: priv, visibility: "private" });
  const hidden = await h.call("researcher", "shelf_pick_up", { id: priv });
  assertResult("shelf_pick_up", hidden.out);
  assert.deepEqual(hidden.out, { id: priv, notFound: true });
  const bad = await h.call("researcher", "shelf_pick_up", { id: priv, extra: 1 });
  assert.equal(bad.isError, true);
});

// ---------------------------------------------------------------- the page's routes

test("POST /hand: tags as the owner, queues the mention after the undo window; take back cancels it", async () => {
  const h = setup();
  h.meet("researcher");
  const s = await h.pc.session();
  const a = h.save("owner", "https://example.com/page/a");
  const b = h.save("owner", "https://example.com/page/b");
  const res = await h.json(s, "/hand", { ids: [a, b], handle: "researcher", note: "Two for the outline." });
  assert.equal(res.status, 200);
  const body = await res.json() as { handle: string; handed: Array<{ id: string; added: boolean; at?: string }>; undoMs: number };
  assert.deepEqual(body.handed.map(({ id, added }) => ({ id, added })), [{ id: a, added: true }, { id: b, added: true }]);
  assert.ok(body.handed.every((x) => typeof x.at === "string"), "each new handoff says when it was made, for its undo");
  assert.equal(body.undoMs, UNDO_MS);
  assert.deepEqual(h.shelf.handoffs({ actor: h.owner }).map((x) => [x.to, x.note]), [["researcher", "Two for the outline."], ["researcher", "Two for the outline."]]);
  const rows = listRows(h.shelf.db);
  assert.equal(rows.length, 2);
  for (const r of rows) {
    assert.deepEqual(r.handles, ["researcher"]);
    assert.equal(r.nextAt, T0 + UNDO_MS + 1000, "held until the undo window has passed");
    assert.match(r.idemKey, /^hand:[0-9A-Z]{26}:researcher:\d+$/);
  }
  const back = await h.json(s, "/hand/back", { ids: [a], handle: "researcher" });
  assert.equal(back.status, 200);
  assert.deepEqual(await back.json(), { handle: "researcher", takenBack: [{ id: a, removed: true, told: false }] });
  assert.deepEqual(listRows(h.shelf.db).map((r) => r.itemId), [b], "the taken-back mention never goes out");
  // Once researcher has read b, the owner can't take it back.
  h.clock.t += 1000;
  h.shelf.pickUp({ actor: h.researcher, id: b, via: "get" });
  const late = await h.json(s, "/hand/back", { ids: [b], handle: "researcher" });
  assert.equal(late.status, 409);
});

test("POST /hand refuses a private, tossed or missing item, his own handle, bad ids, and a request without CSRF or origin", async () => {
  const h = setup();
  h.meet("researcher");
  const s = await h.pc.session();
  const ok = h.save("owner", "https://example.com/refuse/ok");
  const priv = h.save("owner", "https://example.com/refuse/private");
  h.shelf.setVisibility({ actor: h.owner, id: priv, visibility: "private" });
  const tossed = h.save("researcher", "https://example.com/refuse/tossed");
  h.shelf.review({ actor: h.owner, ids: [tossed], action: "toss" });
  for (const ids of [[priv], [ok, priv], [tossed]]) {
    const r = await h.json(s, "/hand", { ids, handle: "researcher" });
    assert.equal(r.status, 400, JSON.stringify(ids));
  }
  assert.equal(h.shelf.handoffs({ actor: h.owner }).length, 0, "a refused batch hands nothing");
  assert.equal((await h.json(s, "/hand", { ids: ["01JZ0000000000000000000099"], handle: "researcher" })).status, 404);
  for (const body of [{ ids: [ok], handle: "owner" }, { ids: [ok], handle: "Not a handle" }, { ids: [], handle: "researcher" }, { ids: [ok, ok], handle: "researcher" }, { ids: Array.from({ length: 21 }, () => ok), handle: "researcher" }]) {
    assert.equal((await h.json(s, "/hand", body)).status, 400, JSON.stringify(body).slice(0, 80));
  }
  assert.equal((await h.json(s, "/hand", { ids: [ok], handle: "researcher" }, { "x-csrf-token": "wrong" })).status, 403);
  assert.equal((await h.json(s, "/hand", { ids: [ok], handle: "researcher" }, { origin: "https://evil.example" })).status, 403);
  assert.equal((await h.pc.req("/hand", { method: "POST", headers: { "content-type": "application/json", origin: h.pc.origin }, body: "{}" })).status, 401);
  assert.equal(h.shelf.handoffs({ actor: h.owner }).length, 0);
});

test("the hand form posts without script: a 303 back, with several ids", async () => {
  const h = setup();
  h.meet("writer");
  const s = await h.pc.session();
  const a = h.save("owner", "https://example.com/form/a");
  const b = h.save("owner", "https://example.com/form/b");
  const body = new URLSearchParams([["csrf", s.csrf], ["handle", "writer"], ["ids", a], ["ids", b], ["note", ""], ["back", "/?view=agents"]]);
  const res = await h.pc.req("/hand", { method: "POST", cookie: s.cookie, headers: { "content-type": "application/x-www-form-urlencoded", origin: h.pc.origin }, body: body.toString() });
  assert.equal(res.status, 303);
  assert.equal(res.headers.get("location"), "/?view=agents&said=handed");
  assert.deepEqual(h.shelf.handoffs({ actor: h.owner }).map((x) => x.to), ["writer", "writer"]);
  const back = await h.pc.form(s, "/hand/back", { csrf: s.csrf, handle: "writer", ids: a, back: "https://evil.example/x" });
  assert.equal(back.status, 303);
  assert.equal(back.headers.get("location"), "/?said=taken-back", "never an open redirect");
});

test("POST /pickup: \"I've read it\" on a handoff to him, and its undo", async () => {
  const h = setup();
  const s = await h.pc.session();
  const id = h.save("researcher", "https://example.com/pick/a", { for: ["owner"], note: "Long. One for the weekend." });
  const before = await h.page(s, "/?view=agents");
  assert.match(before, /data-pickup/);
  h.clock.t += 1000;
  const r = await h.json(s, "/pickup", { id });
  assert.equal(r.status, 200);
  const out = await r.json() as { id: string; pickedUp: boolean; at: string };
  assert.deepEqual(out, { id, pickedUp: true, at: new Date(h.clock.t).toISOString(), recorded: true });
  assert.equal(h.shelf.handoffs({ actor: h.owner })[0]!.pickedUpAt, out.at);
  const undo = await h.json(s, "/pickup/undo", { id, at: out.at });
  assert.deepEqual(await undo.json(), { id, undone: true });
  assert.equal(h.shelf.handoffs({ actor: h.owner })[0]!.pickedUpAt, undefined);
  assert.equal((await h.json(s, "/pickup", { id: "01JZ0000000000000000000099" })).status, 404);
  assert.equal((await h.json(s, "/pickup/undo", { id })).status, 400);
});

// ---------------------------------------------------------------- the views

function seedTeam(h: ReturnType<typeof setup>) {
  const a = h.save("researcher", "https://example.com/team/a", { note: "Found it Monday." });
  const b = h.save("owner", "https://example.com/team/b");
  h.shelf.tag({ actor: h.owner, id: b, handles: ["writer"], note: "<script>alert(1)</script> for the outline" });
  h.shelf.tag({ actor: h.researcher, id: a, handles: ["writer"], note: "Pairs with the talk." });
  h.clock.t += 60_000;
  h.shelf.pickUp({ actor: h.writer, id: a, via: "get" });
  h.clock.t += 60_000;
  recordCitations(h.shelf, h.writer, { work: { ticket: "MEM-7" }, itemIds: [a] }, () => new Date(h.clock.t));
  return { a, b };
}

test("Team: a card per agent (the janitor too), the week's counts, the handoff steps; hostile notes escaped", async () => {
  const h = setup();
  const s = await h.pc.session();
  const { a } = seedTeam(h);
  const html = await h.page(s, "/?view=agents");
  for (const who of ["researcher", "writer", "janitor"]) assert.match(html, new RegExp(`<article class="agent" data-agent="${who}"`), who);
  assert.doesNotMatch(html, /<article class="agent" data-agent="owner"/, "the owner is no agent");
  assert.match(html, /aria-label="Boards, agents and projects"/);
  assert.match(html, /<a class="rb ag" href="\/\?agent=writer" data-agent="writer">/);
  assert.match(html, /href="\/\?view=agents"[^>]*aria-current="page"[^>]*>Agents</);
  assert.ok(!html.includes("<script>alert(1)</script>"));
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt; for the outline/);
  const row = new RegExp(`<li class="ho" data-stage="used" data-id="${a}" data-to="writer"`);
  assert.match(html, row);
  assert.match(html, /data-step="used" data-state="now"/);
  assert.match(html, /data-take-back/, "his own waiting handoff can be taken back");
});

test("Handoffs: three lanes by stage; the hand form opens with hand=1 and lists only shared items", async () => {
  const h = setup();
  const s = await h.pc.session();
  seedTeam(h);
  const priv = h.save("owner", "https://example.com/team/private");
  h.shelf.setVisibility({ actor: h.owner, id: priv, visibility: "private" });
  const html = await h.page(s, "/?view=handoffs&hand=1");
  for (const lane of ["passed", "picked", "used"]) assert.match(html, new RegExp(`data-lane="${lane}"`));
  assert.match(html, /<form class="hand" id="hand" method="post" action="\/hand" data-hand/);
  assert.match(html, /name="handle" value="researcher"/);
  assert.doesNotMatch(html, /name="handle" value="owner"/);
  assert.ok(!html.includes(`value="${priv}"`), "a private item is never offered to hand on");
});

test("an agent's page: handed to it, found, used and where, what it knows, passed on; unknown handles are not found", async () => {
  const h = setup();
  const s = await h.pc.session();
  const { a, b } = seedTeam(h);
  const html = await h.page(s, "/?agent=writer");
  assert.match(html, /<h1>writer<\/h1>/);
  assert.match(html, /Handed to writer <span class="num">2<\/span>/);
  assert.match(html, /MEM-7/);
  assert.match(html, /<ul class="knows">/);
  assert.match(html, /cited 1/);
  assert.ok(html.includes(`data-id="${a}"`) && html.includes(`data-id="${b}"`));
  const researcher = await h.page(s, "/?agent=researcher&hand=1");
  assert.match(researcher, /Found this week <span class="num">1<\/span>/);
  assert.match(researcher, /name="handle" value="researcher" required checked/);
  const none = await h.pc.req("/?agent=nobody", { cookie: s.cookie });
  assert.match(await none.text(), /No agent by that handle has saved, been tagged or used anything\./);
});

test("visibility: an agent's page and card never hold what it can't read, though his own Handoffs still show it", async () => {
  const h = setup();
  const s = await h.pc.session();
  const seen = h.save("researcher", "https://example.com/vis/shared");
  const hidden = h.save("researcher", "https://example.com/vis/hidden");
  h.shelf.tag({ actor: h.researcher, id: hidden, handles: ["writer"] });
  h.shelf.setVisibility({ actor: h.owner, id: hidden, visibility: "private" });
  recordCitations(h.shelf, h.researcher, { work: { ticket: "VIS-1" }, itemIds: [seen] }, () => new Date(h.clock.t));
  const researcher = await h.page(s, "/?agent=researcher");
  assert.ok(researcher.includes(seen));
  assert.ok(!researcher.includes(hidden), "researcher's page leaves out the item it can no longer read");
  assert.match(researcher, /Found this week <span class="num">1<\/span>/);
  const writer = await h.page(s, "/?agent=writer");
  assert.ok(!writer.includes(hidden));
  const team = await h.page(s, "/?view=agents");
  const card = /<article class="agent" data-agent="researcher">[\s\S]*?<\/article>/.exec(team)![0];
  assert.ok(!card.includes(hidden));
  assert.match(card, /<b>1<\/b><span>found<\/span>/);
  assert.ok((await h.page(s, "/?view=handoffs")).includes(hidden), "his own Handoffs view is his, and shows everything");
});

test("the item panel's Handed block: its handoffs and a Hand to chip per agent; a private item gets a hint instead", async () => {
  const h = setup();
  const s = await h.pc.session();
  const { b } = seedTeam(h);
  const html = await h.page(s, `/?view=agents&item=${b}`);
  assert.match(html, /<h3 id="dt-handed">Handed <span class="num">1<\/span><\/h3>/);
  assert.match(html, /<button type="submit" class="chip" data-action="hand" aria-pressed="true" disabled>/, "writer already has it");
  assert.match(html, /<button type="submit" class="chip" data-action="hand" aria-pressed="false">[\s\S]*?Hand to researcher/);
  h.shelf.setVisibility({ actor: h.owner, id: b, visibility: "private" });
  const priv = await h.page(s, `/?view=agents&item=${b}`);
  assert.match(priv, /Private: agents can't read it, so it can't be handed on\./);
  assert.doesNotMatch(priv, /data-hand-chips/);
});

// ---------------------------------------------------------------- review fixes (APP-106 review)

test("the hand form marks a tile already handed to the picked agent, and never offers the janitor", async () => {
  const h = setup();
  h.meet("researcher", "writer");
  const s = await h.pc.session();
  const a = h.save("owner", "https://example.com/marks/a");
  h.save("owner", "https://example.com/marks/b");
  h.shelf.tag({ actor: h.owner, id: a, handles: ["researcher"] });
  const open = await h.page(s, "/?view=agents&hand=1");
  assert.match(open, new RegExp(`<label class="pick" data-handed="researcher"><input type="checkbox" name="ids" value="${a}">`), "listed, not yet marked: no agent is picked");
  assert.match(open, /<span class="ph">Handed to researcher<\/span>/);
  const researcher = await h.page(s, "/?agent=researcher&hand=1");
  assert.match(researcher, new RegExp(`<label class="pick handed" data-handed="researcher"><input type="checkbox" name="ids" value="${a}" disabled>`));
  const writer = await h.page(s, "/?agent=writer&hand=1");
  assert.match(writer, new RegExp(`<label class="pick" data-handed="researcher"><input type="checkbox" name="ids" value="${a}">`));
  assert.doesNotMatch(open, /name="handle" value="janitor"/, "the janitor is no hand target");
  assert.match(open, /<span class="fine-only"> Or drag any card/, "dragging is offered only where it works");
  const item = await h.page(s, `/?view=agents&item=${a}`);
  assert.doesNotMatch(item, /Hand to janitor/);
  assert.match(item, /<form method="post" action="\/hand" data-hand-one data-action-scope>/, "each chip is its own action scope");
  assert.match(item, /data-agent="janitor" data-janitor>/, "the rail marks the janitor, so a card isn't dropped on it");
});

test("POST /hand goes only to an agent the shelf knows: never a new handle, never the janitor", async () => {
  const h = setup();
  const s = await h.pc.session();
  const a = h.save("owner", "https://example.com/known/a");
  h.shelf.tag({ actor: h.researcher, id: a, handles: ["design"] });
  for (const handle of ["brand-new", "design", "janitor"]) {
    const r = await h.json(s, "/hand", { ids: [a], handle });
    assert.equal(r.status, 400, handle);
    assert.equal((await r.json() as { error: { message: string } }).error.message, "Hand it to one of your agents.");
  }
  assert.equal(h.shelf.handoffs({ actor: h.owner }).filter((x) => x.from === h.owner.handle).length, 0, "no tag to a handle that isn't an agent");
  // researcher holds a key: an agent of his before it has saved anything.
  assert.equal((await h.json(s, "/hand", { ids: [a], handle: "researcher" })).status, 200);
});

test("waiting counts only what the handed-to agent can read now; the board says it can't read it", async () => {
  const h = setup();
  h.meet("researcher");
  const s = await h.pc.session();
  const a = h.save("owner", "https://example.com/unread/a");
  h.shelf.tag({ actor: h.owner, id: a, handles: ["researcher"] });
  assert.match(await h.page(s, "/?view=agents"), /data-agent="researcher"><span class="thumb"[^]*?<span class="newn" title="Handed to it, waiting">1<\/span>/);
  h.shelf.setVisibility({ actor: h.owner, id: a, visibility: "private" });
  const team = await h.page(s, "/?view=agents");
  assert.doesNotMatch(team, /title="Handed to it, waiting"/, "no badge for what researcher can't read");
  const card = /<article class="agent" data-agent="researcher">[\s\S]*?<\/article>/.exec(team)![0];
  assert.match(card, /<b>0<\/b><span>handed to it<\/span>/);
  assert.match(await h.page(s, "/?agent=researcher"), /<b>0<\/b><span>handed to it, waiting<\/span>/);
  const board = await h.page(s, "/?view=handoffs");
  assert.match(board, /<p class="ho-off">researcher can&#39;t read this now<\/p>|<p class="ho-off">researcher can't read this now<\/p>/);
});

test("passes made before migration 13 aren't waiting: no badge, history says before pickups were tracked, no pickup rows", async () => {
  const h = setup();
  h.meet("researcher");
  const s = await h.pc.session();
  const a = h.save("owner", "https://example.com/old/a");
  h.shelf.tag({ actor: h.owner, id: a, handles: ["researcher"] });
  // The shelf took migration 13 an hour after that pass.
  h.shelf.db.prepare("UPDATE schema_migrations SET applied_at = ? WHERE version = 13").run(new Date(h.clock.t + 3_600_000).toISOString());
  h.clock.t += 7_200_000;
  const team = await h.page(s, "/?view=agents");
  assert.doesNotMatch(team, /title="Handed to it, waiting"/);
  assert.match(await h.page(s, "/?agent=researcher"), /<b>0<\/b><span>handed to it, waiting<\/span>/);
  assert.match(team, /<p class="ho-off">Passed Thu 10:00, before pickups were tracked<\/p>/);
  const board = await h.page(s, "/?view=handoffs");
  assert.match(board, /<h2 id="lane-passed"><span class="dot" aria-hidden="true"><\/span>Passed <span class="num">0<\/span>/);
  assert.match(board, /Passed before pickups were tracked <span class="num">1<\/span>/);
  assert.doesNotMatch(board, /data-take-back/, "an old pass isn't waiting, so nothing to take back");
  assert.equal((h.shelf.db.prepare("SELECT count(*) AS n FROM handoff_pickups").get() as { n: number }).n, 0, "no pickup is made up");
  // A pass after the migration waits as usual.
  const b = h.save("owner", "https://example.com/old/b");
  h.shelf.tag({ actor: h.owner, id: b, handles: ["researcher"] });
  assert.match(await h.page(s, "/?view=agents"), /<span class="newn" title="Handed to it, waiting">1<\/span>/);
});

test("migrations are stamped with the shelf's own clock", () => {
  const h = setup();
  const at = (h.shelf.db.prepare("SELECT applied_at AS at FROM schema_migrations WHERE version = 13").get() as { at: string }).at;
  assert.equal(at, new Date(T0).toISOString());
  assert.equal(h.shelf.pickupsTrackedSince(), at);
});

test("the no-script hand, take back and I've read it come back with a plain line, never JSON", async () => {
  const h = setup();
  h.meet("researcher");
  const s = await h.pc.session();
  const a = h.save("owner", "https://example.com/plain/a");
  const post = (path: string, fields: Record<string, string>) => h.pc.form(s, path, { csrf: s.csrf, back: "/?view=agents", ...fields });
  const cases: Array<[string, Record<string, string>, string, string]> = [
    ["/hand", { handle: "researcher" }, "pick-items", "Pick something to hand on."],
    ["/hand", { ids: a }, "pick-agent", "Pick who to hand it to."],
    ["/hand", { ids: a, handle: "brand-new" }, "not-agent", "Hand it to one of your agents."],
    ["/hand", { ids: "01JZ0000000000000000000099", handle: "researcher" }, "item-gone", "That item isn't on the shelf any more."],
    ["/hand/back", { ids: a, handle: "researcher" }, "no-handoff", "Couldn't find that handoff."],
    ["/pickup", { id: a }, "no-handoff", "Couldn't find that handoff."],
  ];
  for (const [path, fields, said, text] of cases) {
    const r = await post(path, fields);
    assert.equal(r.status, 303, `${path} ${said}`);
    assert.equal(r.headers.get("location"), `/?view=agents&said=${said}`);
    const html = await h.page(s, r.headers.get("location")!);
    assert.ok(html.includes(`<p class="err" role="alert">${text.replace(/'/g, "&#39;")}</p>`) || html.includes(`<p class="err" role="alert">${text}</p>`), text);
  }
  const ok = await post("/hand", { ids: a, handle: "researcher" });
  assert.equal(ok.headers.get("location"), "/?view=agents&said=handed");
  const page = await h.page(s, ok.headers.get("location")!);
  assert.match(page, /<p class="said" role="status">Handed on\.<\/p>/);
  assert.doesNotMatch(page, /name="back" value="[^"]*said=/, "the next form doesn't carry the line back");
  assert.equal((await post("/hand/back", { ids: a, handle: "researcher" })).headers.get("location"), "/?view=agents&said=taken-back");
  const mine = h.save("researcher", "https://example.com/plain/mine", { for: ["owner"] });
  h.clock.t += 1000;
  assert.equal((await post("/pickup", { id: mine })).headers.get("location"), "/?view=agents&said=read");
  assert.match(await h.page(s, "/?view=agents&said=read"), /<p class="said" role="status">Marked as read\.<\/p>/);
  assert.doesNotMatch(await h.page(s, "/?view=agents&said=%3Cb%3E"), /class="said"|&lt;b&gt;/, "only the known lines show");
});

test("a pickup already there answers recorded: false, so a second tab can't undo the first one's", async () => {
  const h = setup();
  const s = await h.pc.session();
  const id = h.save("researcher", "https://example.com/tabs/a", { for: ["owner"] });
  h.clock.t += 1000;
  const first = await (await h.json(s, "/pickup", { id })).json() as { recorded: boolean; at: string };
  assert.equal(first.recorded, true);
  const second = await (await h.json(s, "/pickup", { id })).json() as { recorded: boolean; at: string };
  assert.equal(second.recorded, false);
  assert.equal(second.at, first.at);
  // shelf_pick_up's answer stays by its contract: no recorded field.
  const tool = h.shelf.pickUp({ actor: h.owner, id, via: "owner" })!;
  assert.equal(tool.recorded, false);
});

test("take back carries the handoff's note, so its undo hands it on with the same words", async () => {
  const h = setup();
  h.meet("researcher");
  const s = await h.pc.session();
  const a = h.save("owner", "https://example.com/note/a");
  h.shelf.tag({ actor: h.owner, id: a, handles: ["researcher"], note: "Read the second half." });
  const html = await h.page(s, "/?view=agents");
  assert.match(html, /<form method="post" action="\/hand\/back" data-take-back>[^]*?<input type="hidden" name="note" value="Read the second half\.">/);
});

test("take back after the undo window says they were already told", async () => {
  const h = setup();
  h.meet("researcher");
  const s = await h.pc.session();
  const a = h.save("owner", "https://example.com/told/a");
  const b = h.save("owner", "https://example.com/told/b");
  await h.json(s, "/hand", { ids: [a, b], handle: "researcher" });
  h.clock.t += UNDO_MS + 2000;
  const r = await (await h.json(s, "/hand/back", { ids: [a], handle: "researcher" })).json() as { takenBack: Array<{ told: boolean }> };
  assert.equal(r.takenBack[0]!.told, true);
  const form = await h.pc.form(s, "/hand/back", { csrf: s.csrf, ids: b, handle: "researcher", back: "/?view=handoffs" });
  assert.equal(form.headers.get("location"), "/?view=handoffs&said=already-told");
});

test("an agent's Found total counts what it can read over the whole week, not only the newest 50", async () => {
  const h = setup();
  const s = await h.pc.session();
  for (let i = 0; i < 53; i++) {
    const id = h.save("researcher", `https://example.com/found/${i}`);
    if (i < 2) h.shelf.setVisibility({ actor: h.owner, id, visibility: "private" });
    h.clock.t += 1000;
  }
  const html = await h.page(s, "/?agent=researcher");
  assert.match(html, /Showing the newest 50 of 51\./);
});

test("shelf_get answers the item even when its pickup note fails, and logs no item text", async () => {
  const hh = harness();
  const id = (await hh.call("owner", "shelf_save", { url: "https://example.com/get/fails", note: "A note never logged" })).out.item.id;
  await hh.call("owner", "shelf_tag", { id, handles: ["researcher"] });
  const errors: string[] = [];
  const orig = console.error;
  const pick = hh.shelf.pickUp;
  console.error = (...a: unknown[]) => { errors.push(a.map(String).join(" ")); };
  hh.shelf.pickUp = () => { throw new Error("database is locked"); };
  try {
    const got = await hh.call("researcher", "shelf_get", { id });
    assert.equal(got.isError, false);
    assert.equal(got.out.item.id, id);
  } finally {
    console.error = orig;
    hh.shelf.pickUp = pick;
  }
  assert.equal(errors.length, 1);
  assert.match(errors[0]!, /shelf_pickup_error/);
  assert.doesNotMatch(errors[0]!, /A note never logged|example\.com|database is locked/);
});

test("a held mention sets only next_at: created_at and its id keep the real time", () => {
  const h = setup();
  const id = h.save("owner", "https://example.com/held/a");
  queueMentions(h.shelf.db, { itemId: id, handles: ["researcher"], taggedBy: "owner", idemKey: "hand:held:1", notBefore: T0 + 9000, known: knownHandles("researcher") }, T0);
  const row = listRows(h.shelf.db)[0]!;
  assert.equal(row.nextAt, T0 + 9000);
  assert.equal(row.createdAt, new Date(T0).toISOString());
  const ulidTime = [...row.id.slice(0, 10)].reduce((n, ch) => n * 32 + "0123456789ABCDEFGHJKMNPQRSTVWXYZ".indexOf(ch), 0);
  assert.equal(ulidTime, T0);
});

test("copy: Progress steps, no set version numbers, a janitor card without zeros, one primary while the form is open", async () => {
  const h = setup();
  const s = await h.pc.session();
  seedTeam(h);
  const janitor = h.shelf.authenticate(h.keys.janitor!)!;
  h.shelf.proposeBoardSet({ actor: janitor, boards: [{ name: "Motion", intention: "Springs and easing.", itemIds: [h.save("owner", "https://example.com/copy/a")] }] });
  const team = await h.page(s, "/?view=agents");
  assert.match(team, /aria-label="Progress"/);
  // Inspect the copy only. A random CSRF value can contain "v4".
  assert.doesNotMatch(team.replace(/<[^>]*>/g, ""), /Last set v\d|v4/);
  const jan = /<article class="agent" data-agent="janitor">[\s\S]*?<\/article>/.exec(team)![0];
  assert.doesNotMatch(jan, /class="stats"/);
  assert.match(team, /data-style="primary"[^>]*>Hand something</);
  const open = await h.page(s, "/?view=agents&hand=1");
  assert.equal((open.match(/data-style="primary"/g) ?? []).length, 1, "the form's Hand button is the one primary");
  assert.doesNotMatch(await h.page(s, "/?agent=janitor"), />Hand something/);
});

test("an undo or a row's Take back names its handoff by time: an older save-for to the same agent stays (APP-106 re-check)", async () => {
  const h = setup();
  h.meet("researcher");
  const s = await h.pc.session();
  const id = h.save("owner", "https://example.com/older/for", { for: ["researcher"] });
  assert.deepEqual(h.shelf.handoffs({ actor: h.owner, itemId: id }).map((x) => x.via), ["save"]);
  h.clock.t += 60_000;
  const res = await h.json(s, "/hand", { ids: [id], handle: "researcher" });
  const made = (await res.json() as { handed: Array<{ id: string; added: boolean; at?: string }> }).handed[0]!;
  assert.equal(made.added, true);
  assert.deepEqual(h.shelf.handoffs({ actor: h.owner, itemId: id }).map((x) => x.via).sort(), ["save", "tag"]);
  // The page's undo sends the time it was given: only the new tag goes.
  const back = await h.json(s, "/hand/back", { ids: [id], handle: "researcher", at: [made.at] });
  assert.equal(back.status, 200);
  assert.deepEqual(h.shelf.handoffs({ actor: h.owner, itemId: id }).map((x) => x.via), ["save"], "the older save-for survives the undo");
  // A row's Take back carries its own time; the save-for row's goes, and only it.
  const row = h.shelf.handoffs({ actor: h.owner, itemId: id })[0]!;
  const back2 = await h.json(s, "/hand/back", { ids: [id], handle: "researcher", at: [row.at] });
  assert.equal(back2.status, 200);
  assert.deepEqual(h.shelf.handoffs({ actor: h.owner, itemId: id }), []);
  // A time that names no handoff removes nothing.
  assert.equal(h.shelf.takeBack({ actor: h.owner, id, handle: "researcher", at: "2000-01-01T00:00:00.000Z" }).removed, false);
});

test("passed on counts only what that agent can still read, as its list does (APP-106 re-check)", async () => {
  const h = setup();
  const s = await h.pc.session();
  h.save("researcher", "https://example.com/pass/seen");
  const hidden = h.save("researcher", "https://example.com/pass/hidden");
  h.shelf.tag({ actor: h.researcher, id: hidden, handles: ["writer"] });
  h.shelf.setVisibility({ actor: h.owner, id: hidden, visibility: "private" });
  const team = await h.page(s, "/?view=agents");
  const card = /<article class="agent" data-agent="researcher">[\s\S]*?<\/article>/.exec(team)![0];
  assert.match(card, /Passed nothing on this week/);
});

test("a tag to a topic word isn't a handoff: the Agents views leave out names no agent holds (live data, APP-106)", async () => {
  const h = setup();
  const s = await h.pc.session();
  const id = h.save("researcher", "https://example.com/topic/tagged");
  h.shelf.tag({ actor: h.researcher, id, handles: ["design", "ui"] });
  const team = await h.page(s, "/?view=agents");
  assert.ok(!team.includes('data-agent="design"') && !team.includes('data-agent="ui"'));
  const card = /<article class="agent" data-agent="researcher">[\s\S]*?<\/article>/.exec(team)![0];
  assert.match(card, /Passed nothing on this week/);
  assert.ok(!(await h.page(s, "/?view=handoffs")).includes(id), "no handoff row for a topic tag");
});

test("the agent card's box style is for the card only: the trail and Lately name an agent in a plain span.agent", () => {
  const css = readFileSync(new URL("../src/server/page/assets/shelf.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.match(css, /(^|\n)article\.agent \{[^}]*background/);
  assert.doesNotMatch(css, /(^|[\n,}]\s*)\.agent\s*\{/);
});
