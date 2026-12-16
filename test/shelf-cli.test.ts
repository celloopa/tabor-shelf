// bin/shelf.ts, the leads' CLI: each command builds the right tools/call, --json passes the answer through, the key
// never shows in output or errors, a missing key file is a clear error, and the third-party banner leads text output.
// Two fetches: one that records the request and answers a canned result, and one that routes to the real app.
import assert from "node:assert/strict";
import test from "node:test";
import { BANNER, DEFAULT_URL, HELP, run, type Io } from "../bin/shelf.ts";
import { THIRD_PARTY_RULE } from "../src/tools/third-party.ts";
import { harness } from "./server-harness.ts";

const KEY = "tsk_SyntheticLeadKeyForTestsOnly0123456789abcdefgh"; // Synthetic key fixture
const ITEM = "01JZ0000000000000000000001";
const ITEM2 = "01JZ0000000000000000000002";

interface Sent { url: string; auth: string | null; body: any }

function fakeIo(opts: { env?: Record<string, string>; answer?: unknown; isError?: boolean; files?: Record<string, string>; status?: number; fetch?: typeof fetch } = {}) {
  const sent: Sent[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const files = opts.files ?? { "/keys/lead.key": `${KEY}\n` };
  const io: Io = {
    env: opts.env ?? { TABOR_SHELF_KEY_FILE: "/keys/lead.key" },
    home: "/home/sample",
    readFile: (p) => {
      if (!(p in files)) throw Object.assign(new Error(`ENOENT ${p}`), { code: "ENOENT" });
      return files[p]!;
    },
    fetch: opts.fetch ?? (async (url, init) => {
      const headers = new Headers(init?.headers);
      sent.push({ url: String(url), auth: headers.get("authorization"), body: JSON.parse(String(init?.body)) });
      if (opts.status) return new Response(`refused ${headers.get("authorization")}`, { status: opts.status });
      const text = JSON.stringify(opts.answer ?? {});
      return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text }], ...(opts.isError ? { isError: true } : {}) } });
    }) as typeof fetch,
    out: (s) => out.push(s),
    err: (s) => err.push(s),
  };
  return { io, sent, out: () => out.join(""), err: () => err.join("") };
}

const tp = (fields = ["title", "description", "classifiers.why"]) => ({ fields, rule: THIRD_PARTY_RULE });
const item = (over: Record<string, unknown> = {}) => ({
  id: ITEM, kind: "link", state: "kept", visibility: "shared", url: "https://example.com/a", title: "Springs in UI",
  savers: [{ by: "owner", at: "2026-11-01T00:00:00.000Z", for: [], note: "for the card flip" }], tags: [], enrichment: { state: "done" },
  classifiers: { type: "article", topics: ["motion"], source: "example.com", why: "A motion reference." }, ...over,
});

test("each command builds the right tools/call", async () => {
  const cases: Array<[string[], string, Record<string, unknown>]> = [
    [["search", "Blender"], "shelf_search", { q: "Blender" }],
    [["search", "3D", "--kind", "page"], "shelf_search", { q: "3D", kind: "page" }],
    [["search", "spring", "curves", "--mode", "word", "--type", "article", "--topic", "motion", "--saved-by", "researcher", "--since", "2026-11-01", "--limit", "5"], "shelf_search",
      { q: "spring curves", mode: "word", type: "article", topic: "motion", savedBy: "researcher", since: "2026-11-01", limit: 5 }],
    [["context", "--topic", "motion", "--q", "card flip", "--for", "kit-lead", "--limit", "12"], "shelf_context", { topic: "motion", q: "card flip", for: "kit-lead", limit: 12 }],
    [["context"], "shelf_context", {}],
    [["get", ITEM], "shelf_get", { id: ITEM }],
    [["recent", "--limit", "3", "--not-saved-by", "owner"], "shelf_recent", { limit: 3, notSavedBy: "owner" }],
    [["save", "https://example.com/a?x=1", "--note", "nice easing", "--for", "writer,researcher", "--tag", "kit-lead"], "shelf_save",
      { url: "https://example.com/a?x=1", note: "nice easing", for: ["writer", "researcher"], tags: ["kit-lead"] }],
    [["save", "cards", "should", "flip", "on", "a", "spring"], "shelf_save", { text: "cards should flip on a spring" }],
    [["tag", ITEM, "writer, researcher", "--note", "look"], "shelf_tag", { id: ITEM, handles: ["writer", "researcher"], note: "look" }],
    [["cite", "--ticket", "APP-12", ITEM, ITEM2, "--note", "drew on these"], "shelf_cite", { work: { ticket: "APP-12" }, itemIds: [ITEM, ITEM2], note: "drew on these" }],
    [["cite", "--url", "https://example.com/page", ITEM], "shelf_cite", { work: { url: "https://example.com/page" }, itemIds: [ITEM] }],
    [["cite", "--ticket", "APP-12", ITEM, "--again"], "shelf_cite", { work: { ticket: "APP-12" }, itemIds: [ITEM], again: true }],
    [["uses", ITEM], "shelf_uses", { id: ITEM }],
    [["contribute", ITEM, "--work", "APP-146", "--note", "The card needed a shorter caption."], "shelf_contribute",
      { id: ITEM, work: "APP-146", text: "The card needed a shorter caption." }],
    [["contribute", ITEM, "--work", "https://example.com/out", "--note", "Held up on phones.", "--version", "3", "--finding", "0"], "shelf_contribute",
      { id: ITEM, work: "https://example.com/out", text: "Held up on phones.", version: 3, finding: 0 }],
    [["get", ITEM, "--finding", "0"], "shelf_get", { id: ITEM, finding: 0 }],
    [["cite", "--ticket", "WEB-1", ITEM, "--version", "3"], "shelf_cite", { work: { ticket: "WEB-1" }, itemIds: [ITEM], pages: [{ id: ITEM, version: 3 }] }],
    [["cite", "--ticket", "WEB-1", ITEM, "--version", "3", "--finding", "2", "--finding", "0,2"], "shelf_cite",
      { work: { ticket: "WEB-1" }, itemIds: [ITEM], pages: [{ id: ITEM, version: 3, findings: [2, 0] }] }],
    [["reference", ITEM], "shelf_page_reference", { id: ITEM, enabled: true }],
    [["reference", ITEM, "--remove"], "shelf_page_reference", { id: ITEM, enabled: false }],
    [["vocab"], "shelf_vocabulary", {}],
    [["keys"], "shelf_keys", {}],
    [["keys", "revoke", "app-0a1b2c3d4e5f"], "shelf_app_revoke", { name: "app-0a1b2c3d4e5f" }],
  ];
  for (const [argv, tool, args] of cases) {
    const f = fakeIo({ answer: {} });
    await run([...argv, "--json"], f.io);
    assert.equal(f.sent.length, 1, argv.join(" "));
    const s = f.sent[0]!;
    assert.equal(s.url, `${DEFAULT_URL}/mcp`);
    assert.equal(s.auth, `Bearer ${KEY}`);
    assert.equal(s.body.method, "tools/call");
    assert.equal(s.body.params.name, tool, argv.join(" "));
    assert.deepEqual(s.body.params.arguments, args, argv.join(" "));
  }
});

test("the base URL comes from TABOR_SHELF_URL; the key from ~/.config/tabor-shelf/keys/$TABOR_SHELF_AS", async () => {
  const f = fakeIo({ env: { TABOR_SHELF_URL: "https://shelf.example.test/shelf/", TABOR_SHELF_AS: "kit-lead" }, files: { "/home/sample/.config/tabor-shelf/keys/kit-lead": KEY }, answer: {} });
  assert.equal(await run(["vocab", "--json"], f.io), 0);
  assert.equal(f.sent[0]!.url, "https://shelf.example.test/shelf/mcp");
  assert.equal(f.sent[0]!.auth, `Bearer ${KEY}`);
});

test("the default request and help point to the local shelf", async () => {
  const f = fakeIo({ answer: {} });
  assert.equal(await run(["vocab", "--json"], f.io), 0);
  assert.equal(f.sent[0]!.url, "http://127.0.0.1:8787/mcp");
  assert.match(HELP, /TABOR_SHELF_URL \(default http:\/\/127\.0\.0\.1:8787\)/);
});

test("a missing key is a clear error naming the expected path, and nothing is sent", async () => {
  const none = fakeIo({ env: {} });
  assert.equal(await run(["recent"], none.io), 1);
  assert.match(none.err(), /TABOR_SHELF_KEY_FILE/);
  assert.match(none.err(), /\/home\/sample\/\.config\/tabor-shelf\/keys\/<name>/);
  const missing = fakeIo({ env: { TABOR_SHELF_AS: "ghost" }, files: {} });
  assert.equal(await run(["recent"], missing.io), 1);
  assert.match(missing.err(), /can't read the key file \/home\/sample\/\.config\/tabor-shelf\/keys\/ghost/);
  assert.equal(none.sent.length + missing.sent.length, 0);
  const keys = fakeIo({ env: { TABOR_SHELF_AS: "kit-lead" }, files: { "/home/sample/.config/tabor-shelf/keys/kit-lead": KEY } });
  assert.equal(await run(["keys"], keys.io), 1);
  assert.match(keys.err(), /owner key: set TABOR_SHELF_KEY_FILE/);
  assert.equal(keys.sent.length, 0);
});

test("the key never appears in output or errors", async () => {
  // A server that echoes the key back in every place it could land.
  const echo = fakeIo({ answer: { error: { code: "invalid", message: `bad ${KEY}` } }, isError: true });
  await run(["get", ITEM], echo.io);
  const echoJson = fakeIo({ answer: { error: { code: "invalid", message: `bad ${KEY}` } }, isError: true });
  await run(["get", ITEM, "--json"], echoJson.io);
  const refused = fakeIo({ status: 401 });
  await run(["recent"], refused.io);
  const down = fakeIo({ fetch: (async () => { throw new Error(`connect failed ${KEY}`); }) as typeof fetch });
  await run(["recent"], down.io);
  const bad = fakeIo({ files: { "/keys/lead.key": `${KEY} extra` } });
  await run(["recent"], bad.io);
  for (const f of [echo, echoJson, refused, down, bad]) {
    const all = f.out() + f.err();
    assert.ok(all.length > 0);
    assert.ok(!all.includes(KEY), all);
    assert.ok(!all.includes(KEY.slice(4, 20)), all);
  }
  assert.match(refused.err(), /refused this key \(401\)/);
});

test("--json passes the tool's answer through as sent", async () => {
  const answer = { items: [item()], total: 1, thirdParty: tp() };
  const f = fakeIo({ answer });
  assert.equal(await run(["recent", "--json"], f.io), 0);
  assert.equal(f.out(), `${JSON.stringify(answer)}\n`);
  assert.ok(!f.out().includes(BANNER));
});

test("text output: the third-party banner once at the top when saved words are present, and none without", async () => {
  const f = fakeIo({ answer: { mode: "hybrid", hits: [{ item: item(), score: 0.5, snippet: "springy \u001b[31mred\u001b[0m" }, { item: item({ id: ITEM2 }), score: 0.4 }], total: 7, thirdParty: tp([...tp().fields, "snippet"]) } });
  assert.equal(await run(["search", "springs"], f.io), 0);
  const out = f.out();
  assert.ok(out.startsWith(`${BANNER}\n`), out);
  assert.equal(out.split(BANNER).length, 2, "banner printed once");
  assert.match(out, /2 of 7 hits \(hybrid\)/);
  assert.match(out, /Springs in UI/);
  assert.match(out, /owner: for the card flip/);
  assert.ok(!out.includes("\u001b"), "control characters from saved text are dropped");
  const empty = fakeIo({ answer: { items: [], total: 0, thirdParty: tp() } });
  await run(["recent"], empty.io);
  assert.ok(!empty.out().includes(BANNER));
  const vocab = fakeIo({ answer: { types: [{ slug: "article", meaning: "An article." }], topics: [{ slug: "motion", meaning: "Motion." }] } });
  await run(["vocab"], vocab.io);
  assert.ok(!vocab.out().includes(BANNER));
  assert.match(vocab.out(), /article {2}An article\./);
});

test("shelf keys shows each key's cited works in the last 7 days as a column, and ? from a shelf without the field", async () => {
  const row = { name: "sample-lead", handle: "sample-lead", scopes: ["shelf:read", "shelf:write"], createdAt: "2030-01-01T00:00:00.000Z", revoked: false, lastUsedAt: null, callsLast7d: 4 };
  const f = fakeIo({ answer: { keys: [{ ...row, citedWorkLast7d: 2 }, { ...row, name: "older-shelf" }] } });
  assert.equal(await run(["keys"], f.io), 0);
  const [one, two] = f.out().trim().split("\n");
  assert.match(one!, /^sample-lead .*4 calls\/7d {2}2 works cited\/7d$/);
  assert.match(two!, /^older-shelf .*4 calls\/7d {2}\? works cited\/7d$/);
});

test("shelf keys marks a connected app with its own name under the banner; keys revoke disconnects one", async () => {
  const row = { name: "app-0a1b2c3d4e5f", handle: "app-sample", scopes: ["shelf:read", "shelf:write"], createdAt: "2030-01-01T00:00:00.000Z", revoked: false, lastUsedAt: null, callsLast7d: 0, citedWorkLast7d: 0 };
  const f = fakeIo({ answer: { keys: [{ ...row, app: { name: "Sample\u001b[31m Agent", client: "https://example.com/client.json", via: "document", redirectHosts: ["example.com"] } }], thirdParty: { fields: ["keys.app.name"], rule: "data" } } });
  assert.equal(await run(["keys"], f.io), 0);
  const out = f.out();
  assert.ok(out.startsWith(BANNER));
  assert.match(out, /app-0a1b2c3d4e5f .* app "Sample \[31m Agent" \(details from example\.com, returns to example\.com\)$/m);
  const r = fakeIo({ answer: { name: "app-0a1b2c3d4e5f", revoked: true } });
  assert.equal(await run(["keys", "revoke", "app-0a1b2c3d4e5f"], r.io), 0);
  assert.match(r.out(), /revoked app-0a1b2c3d4e5f: the app is disconnected/);
  const none = fakeIo({ answer: {} });
  assert.equal(await run(["keys", "revoke"], none.io), 1);
  assert.match(none.err(), /keys revoke needs one app key name/);
});

test("a refused call is an error with its code; --help is short", async () => {
  const f = fakeIo({ answer: { error: { code: "forbidden", message: "this key can't write to the shelf" } }, isError: true });
  assert.equal(await run(["save", "https://example.com/x"], f.io), 1);
  assert.match(f.err(), /forbidden: this key can't write/);
  const h = fakeIo();
  assert.equal(await run(["--help"], h.io), 0);
  assert.ok(h.out().split("\n").length < 25);
  assert.equal(h.sent.length, 0);
  const u = fakeIo();
  assert.equal(await run(["search", "x", "--bogus"], u.io), 1);
  assert.equal(u.sent.length, 0);
  const c = fakeIo();
  assert.equal(await run(["cite", ITEM], c.io), 1);
  assert.match(c.err(), /--ticket KEY or --url URL/);
});

test("against the real server: save, context, cite and keys end to end; a non-owner's keys call says it needs the owner key", async () => {
  const h = harness();
  const viaApp = (who: string) => fakeIo({
    env: { TABOR_SHELF_KEY_FILE: `/keys/${who}`, TABOR_SHELF_URL: "http://shelf.test" },
    files: { [`/keys/${who}`]: h.keys[who]! },
    fetch: (async (url: string, init: RequestInit) => h.app.request(new URL(url).pathname, init)) as unknown as typeof fetch,
  });
  const save = viaApp("owner");
  assert.equal(await run(["save", "https://example.com/motion/springs", "--note", "use for the card flip"], save.io), 0, save.err());
  assert.match(save.out(), /^Saved text below/);
  assert.match(save.out(), /created: \S+ \(kept\)/);
  const id = /created: (\S+)/.exec(save.out())![1]!;
  const ctx = viaApp("researcher");
  assert.equal(await run(["context"], ctx.io), 0, ctx.err());
  assert.match(ctx.out(), /owner: use for the card flip/);
  const cite = viaApp("researcher");
  assert.equal(await run(["cite", "--ticket", "APP-12", id], cite.io), 0, cite.err());
  assert.match(cite.out(), /recorded 1/);
  const again = viaApp("writer");
  assert.equal(await run(["cite", "--url", "https://example.com/work/page", id, "--again", "--note", "worth \u001b[31mreusing"], again.io), 0, again.err());
  const uses = viaApp("researcher");
  assert.equal(await run(["uses", id], uses.io), 0, uses.err());
  assert.match(uses.out(), /^Saved text below/);
  assert.match(uses.out(), new RegExp(`^${id}: resource, 2 works, marked use again$`, "m"));
  assert.match(uses.out(), /^ {2}\d{4}-\d\d-\d\d researcher APP-12$/m);
  assert.ok(!uses.out().includes("\u001b"), "control characters dropped");
  const keys = viaApp("owner");
  assert.equal(await run(["keys"], keys.io), 0, keys.err());
  assert.match(keys.out(), /^owner {2}owner {2}shelf:read,shelf:write,shelf:owner {2}live/m);
  assert.match(keys.out(), /^researcher {2}researcher .* [1-9]\d* calls\/7d/m);
  for (const k of Object.values(h.keys)) assert.ok(!keys.out().includes(k));
  const notOwner = viaApp("researcher");
  assert.equal(await run(["keys"], notOwner.io), 1);
  assert.match(notOwner.err(), /needs the owner key/);
});

// APP-122: the research page fixes from the MCP contracts, from a terminal. Synthetic pages only.
const SYNTH = {
  type: "research", title: "Synthetic reading order", answer: "Answer first reads faster in this synthetic pass.", provider: "codex",
  body: {
    findings: [
      { claim: "Readers find the answer first.", evidence: "Six of six synthetic readers found it.", source: 1 },
      { claim: "Captions help \u001b[31mskimming\u001b[0m.", evidence: "A synthetic pass read captions first." },
    ],
    unknowns: "Not measured with real readers.",
    sources: [{ title: "Synthetic notes", url: "https://example.com/notes" }, { title: "Synthetic phone pass", url: "https://example.com/phone" }],
  },
};

test("shelf page --research sends the envelope as is, and refuses a wrong type, a text body or Markdown flags", async () => {
  const files = { "/keys/lead.key": KEY, "/r.json": JSON.stringify(SYNTH), "/md.json": JSON.stringify({ ...SYNTH, type: "report" }),
    "/text.json": JSON.stringify({ ...SYNTH, body: "# words" }), "/bad.json": "{not json", "/t.json": JSON.stringify({ ...SYNTH, ticket: "APP-1" }) };
  const ok = fakeIo({ files, answer: { id: ITEM, url: `https://shelf.example.test/p/${ITEM}` } });
  assert.equal(await run(["page", "--research", "/r.json", "--ticket", "WEB-1"], ok.io), 0, ok.err());
  assert.equal(ok.sent[0]!.body.params.name, "shelf_page_save");
  assert.deepEqual(ok.sent[0]!.body.params.arguments, { ...SYNTH, ticket: "WEB-1" });
  assert.equal(ok.out(), `https://shelf.example.test/p/${ITEM}\n`);
  const refusals: Array<[string[], RegExp]> = [
    [["page", "--research", "/md.json"], /type "report": --research takes type research only/],
    [["page", "--research", "/text.json"], /body must be an object with findings/],
    [["page", "--research", "/bad.json"], /isn't JSON/],
    [["page", "--research", "/none.json"], /can't read \/none\.json/],
    [["page", "--research", "/r.json", "--title", "T"], /drop --title/],
    [["page", "--research", "/r.json", "--file", "/r.md", "--image", "https://example.com/i.png"], /drop --file, --image/],
    [["page", "--research", "/t.json", "--ticket", "WEB-1"], /differs from the file's ticket APP-1/],
  ];
  for (const [argv, re] of refusals) {
    const f = fakeIo({ files });
    assert.equal(await run(argv, f.io), 1, argv.join(" "));
    assert.match(f.err(), re);
    assert.equal(f.sent.length, 0);
  }
});

test("shelf cite and get validate research flags before anything is sent", async () => {
  const cases: Array<[string[], RegExp]> = [
    [["cite", "--ticket", "WEB-1", ITEM, "--finding", "0"], /--finding needs --version N/],
    [["cite", "--ticket", "WEB-1", ITEM, ITEM2, "--version", "2"], /--version cites one research page/],
    [["cite", "--ticket", "WEB-1", ITEM, "--version", "0"], /--version is the page's version, 1 or more/],
    [["cite", "--ticket", "WEB-1", ITEM, "--version", "2", "--finding", "-1"], /zero-based finding index|ambiguous|argument/],
    [["cite", "--ticket", "WEB-1", ITEM, "--version", "2", "--finding", "one"], /zero-based finding index/],
    [["get", ITEM, "--finding", "1.5"], /zero-based finding index/],
    [["reference"], /one research page id/],
    [["reference", ITEM, ITEM2], /one research page id/],
    [["contribute", "--work", "APP-1", "--note", "x"], /contribute needs one item id/],
    [["contribute", ITEM, "--note", "x"], /missing --work/],
    [["contribute", ITEM, "--work", "app-1", "--note", "x"], /--work is a ticket key/],
    [["contribute", ITEM, "--work", "http://example.com/a", "--note", "x"], /--work is a ticket key/],
    [["contribute", ITEM, "--work", "APP-1"], /missing --note/],
    [["contribute", ITEM, "--work", "APP-1", "--note", "  "], /missing --note/],
    [["contribute", ITEM, "--work", "APP-1", "--note", "x".repeat(4001)], /at most 4,000/],
    [["contribute", ITEM, "--work", "APP-1", "--note", "x", "--finding", "0"], /--version and --finding go together/],
    [["contribute", ITEM, "--work", "APP-1", "--note", "x", "--version", "2"], /--version and --finding go together/],
    [["contribute", ITEM, "--work", "APP-1", "--note", "x", "--version", "0", "--finding", "0"], /--version is the page's version/],
    [["contribute", ITEM, "--work", "APP-1", "--note", "x", "--version", "2", "--finding", "1,2"], /one zero-based finding index/],
  ];
  for (const [argv, re] of cases) {
    const f = fakeIo();
    assert.equal(await run(argv, f.io), 1, argv.join(" "));
    assert.match(f.err(), re, argv.join(" "));
    assert.equal(f.sent.length, 0);
  }
});

test("shelf get shows a single finding's source by its original index; shelf uses flags an older version without calling evidence gone", async () => {
  const research = { version: 4, findingCount: 3, findings: [{ index: 2, claim: "Claim \u001b]0;title\u0007two", evidence: "Evidence\u009b31m two.", source: 5 }],
    unknowns: "Synthetic.", sources: [{ index: 5, title: "Sixth source", url: "https://example.com/six" }], figures: [] };
  const g = fakeIo({ answer: { item: item({ kind: "page", title: "Synthetic study" }), research, thirdParty: tp(["title", "research.findings.claim"]) } });
  assert.equal(await run(["get", ITEM, "--finding", "2"], g.io), 0, g.err());
  const out = g.out();
  assert.ok(out.startsWith(BANNER));
  assert.match(out, /Research v4 · 3 findings/);
  assert.match(out, /Cite this finding with --version 4 --finding 2/);
  assert.match(out, /^ {2}finding 2: Claim .*two$/m);
  assert.match(out, /^ {4}source 5: Sixth source {2}https:\/\/example\.com\/six$/m);
  assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(out), "no terminal controls in human output");
  const uses = fakeIo({ answer: { id: ITEM, life: { state: "one-off", derived: "one-off", works: 2, again: false }, total: 2, thirdParty: tp(["uses.note"]), uses: [
    { work: { ticket: "WEB-1" }, by: "researcher", at: "2026-12-01T00:00:00.000Z", again: false, page: { version: 2, currentVersion: 4, stale: true, findings: [{ index: 0, currentIndex: 1 }, { index: 3 }] } },
    { work: { ticket: "WEB-2" }, by: "writer", at: "2026-12-02T00:00:00.000Z", again: false, page: { version: 4, currentVersion: 4, stale: false, findings: [{ index: 1, currentIndex: 1 }] } },
  ] } });
  assert.equal(await run(["uses", ITEM], uses.io), 0, uses.err());
  assert.match(uses.out(), /researcher WEB-1 · cited version 2, findings 0, 3 · now version 4 · finding 0 is now 1 · check finding 3 again$/m);
  assert.match(uses.out(), /writer WEB-2 · cited version 4, finding 1$/m);
  assert.ok(!/erase|deleted|lost/i.test(uses.out()));
});

test("shelf get lists work notes as observations with author, work, text and the recorded version and finding; --help explains observation vs use", async () => {
  const research = { version: 4, findingCount: 3, findings: [{ index: 0, claim: "C0", evidence: "E0" }, { index: 1, claim: "C1", evidence: "E1" }, { index: 2, claim: "C2", evidence: "E2" }],
    unknowns: "Synthetic.", sources: [], figures: [] };
  const additions = [
    { by: "researcher", at: "2026-12-01T00:00:00.000Z", work: "WEB-1", text: "Moved \u001b[31mfaster\u001b[0m on phones." },
    { by: "writer", at: "2026-12-02T00:00:00.000Z", work: "https://example.com/out", text: "Held for captions.", finding: 0, version: 2, currentIndex: 1 },
    { by: "researcher", at: "2026-12-03T00:00:00.000Z", work: "WEB-2", text: "Old claim.", finding: 2, version: 3, currentIndex: null },
    { by: "writer", at: "2026-12-04T00:00:00.000Z", work: "WEB-3", text: "Current claim.", finding: 1, version: 4 },
    { by: "writer", at: "2026-12-05T00:00:00.000Z", work: "WEB-4", text: "Server without currentIndex.", finding: 1, version: 3 },
  ];
  const g = fakeIo({ answer: { item: item({ kind: "page", title: "Synthetic study" }), research, additions, thirdParty: tp(["title", "additions.text", "additions.work"]) } });
  assert.equal(await run(["get", ITEM], g.io), 0, g.err());
  const out = g.out();
  assert.ok(out.startsWith(BANNER));
  assert.match(out, /^Work notes \(5\): observations from other work, not uses/m);
  assert.match(out, /^ {2}2026-12-01 researcher WEB-1$/m);
  assert.match(out, /^ {4}Moved .*faster.* on phones\.$/m);
  assert.match(out, /^ {2}2026-12-02 writer https:\/\/example\.com\/out · finding 0 of version 2, now finding 1 in version 4$/m);
  assert.match(out, /^ {2}2026-12-03 researcher WEB-2 · finding 2 of version 3, no exact match in version 4$/m);
  assert.match(out, /^ {2}2026-12-04 writer WEB-3 · finding 1 of version 4$/m);
  assert.match(out, /^ {2}2026-12-05 writer WEB-4 · finding 1 of version 3, page now version 4$/m);
  assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(out), "no terminal controls in human output");
  const raw = fakeIo({ answer: { item: item(), additions, thirdParty: tp() } });
  assert.equal(await run(["get", ITEM, "--json"], raw.io), 0);
  assert.deepEqual(JSON.parse(raw.out()).additions, additions);
  const none = fakeIo({ answer: { item: item(), thirdParty: tp() } });
  assert.equal(await run(["get", ITEM], none.io), 0);
  assert.ok(!/Work notes/.test(none.out()));
  const help = fakeIo();
  assert.equal(await run(["--help"], help.io), 0);
  assert.match(help.out(), /shelf contribute <id> --work KEY\|URL --note .* an observation, not a use \(--help\)/);
  const cHelp = fakeIo();
  assert.equal(await run(["contribute", "--help"], cHelp.io), 0);
  assert.match(cHelp.out(), /An observation is not a use\. A use \(shelf cite\) records that work drew on the item/);
  assert.match(cHelp.out(), /shelf get shows it under work notes/);
  assert.equal(cHelp.sent.length, 0);
  const added = fakeIo({ answer: { id: ITEM2, changed: true } });
  assert.equal(await run(["contribute", ITEM, "--work", "APP-1", "--note", "x"], added.io), 0);
  assert.match(added.out(), /^added work note 01JZ0000000000000000000002\n {2}An observation, not a use/);
  const again = fakeIo({ answer: { id: ITEM2, changed: false } });
  assert.equal(await run(["contribute", ITEM, "--work", "APP-1", "--note", "x"], again.io), 0);
  assert.match(again.out(), /^already there: work note 01JZ0000000000000000000002/);
});

test("against the real server: page --research, get, reference, cite exactly and uses after a republish; role errors are clear", async () => {
  const h = harness();
  const viaApp = (who: string, files: Record<string, string> = {}) => fakeIo({
    env: { TABOR_SHELF_KEY_FILE: `/keys/${who}`, TABOR_SHELF_URL: "http://shelf.test" },
    files: { [`/keys/${who}`]: h.keys[who]!, ...files },
    fetch: (async (url: string, init: RequestInit) => h.app.request(new URL(url).pathname, init)) as unknown as typeof fetch,
  });
  try {
    const save = viaApp("researcher", { "/r.json": JSON.stringify(SYNTH) });
    assert.equal(await run(["page", "--research", "/r.json"], save.io), 0, save.err());
    const id = /\/p\/(\S+)$/.exec(save.out().trim())![1]!;
    const one = viaApp("reader");
    assert.equal(await run(["get", id, "--finding", "0"], one.io), 0, one.err());
    assert.match(one.out(), /Research v1 · 2 findings/);
    assert.ok(one.out().includes(SYNTH.answer));
    assert.ok(one.out().includes(SYNTH.body.unknowns));
    assert.match(one.out(), /source 1: Synthetic phone pass {2}https:\/\/example\.com\/phone/);
    const all = viaApp("reader");
    assert.equal(await run(["get", id], all.io), 0, all.err());
    assert.ok(all.out().startsWith(BANNER));
    assert.ok(!/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(all.out()), "no terminal controls in human output");
    const ref = viaApp("researcher");
    assert.equal(await run(["reference", id], ref.io), 0, ref.err());
    assert.equal(ref.out(), `${id} · Saved to shelf\n`);
    const savedStudy = viaApp("reader");
    assert.equal(await run(["get", id], savedStudy.io), 0, savedStudy.err());
    assert.match(savedStudy.out(), /written by researcher · added to shelf by researcher on /);
    const context = viaApp("reader");
    assert.equal(await run(["context", "--q", "captions"], context.io), 0, context.err());
    assert.ok(context.out().includes(SYNTH.answer));
    const readOnly = viaApp("reader");
    assert.equal(await run(["reference", id, "--remove"], readOnly.io), 1);
    assert.match(readOnly.err(), /can't use shelf_page_reference|forbidden/);
    const notMine = viaApp("writer");
    assert.equal(await run(["reference", id, "--remove"], notMine.io), 1);
    assert.match(notMine.err(), /^shelf: \S+: /);
    const cite = viaApp("writer");
    assert.equal(await run(["cite", "--ticket", "WEB-1", "--url", "https://example.com/editor", id, "--version", "1", "--finding", "1"], cite.io), 0, cite.err());
    assert.match(cite.out(), /recorded 1/);
    const note = viaApp("writer");
    assert.equal(await run(["contribute", id, "--work", "WEB-1", "--note", "Captions carried the synthetic skim.", "--version", "1", "--finding", "1"], note.io), 0, note.err());
    assert.match(note.out(), /^added work note \S+/);
    const noteAgain = viaApp("researcher");
    assert.equal(await run(["contribute", id, "--work", "WEB-1", "--note", "Captions  carried the synthetic skim.", "--version", "1", "--finding", "1"], noteAgain.io), 0, noteAgain.err());
    assert.match(noteAgain.out(), /^already there: work note/);
    const plainNote = viaApp("researcher");
    assert.equal(await run(["contribute", id, "--work", "https://example.com/out", "--note", "Answer-first held on the synthetic card."], plainNote.io), 0, plainNote.err());
    const readNotes = viaApp("reader");
    assert.equal(await run(["get", id], readNotes.io), 0, readNotes.err());
    assert.match(readNotes.out(), /^Work notes \(2\): observations from other work, not uses/m);
    assert.match(readNotes.out(), /^ {2}\d{4}-\d\d-\d\d writer WEB-1 · finding 1 of version 1$/m);
    assert.match(readNotes.out(), /^ {4}Captions carried the synthetic skim\.$/m);
    assert.match(readNotes.out(), /^ {2}\d{4}-\d\d-\d\d researcher https:\/\/example\.com\/out$/m);
    const noteUses = viaApp("researcher");
    assert.equal(await run(["uses", id], noteUses.io), 0, noteUses.err());
    assert.ok(!/example\.com\/out/.test(noteUses.out()), "a work note is not a use");
    const readerNote = viaApp("reader");
    assert.equal(await run(["contribute", id, "--work", "WEB-9", "--note", "x"], readerNote.io), 1);
    assert.match(readerNote.err(), /can't use shelf_contribute|forbidden/);
    const badVersion = viaApp("writer");
    assert.equal(await run(["contribute", id, "--work", "WEB-9", "--note", "x", "--version", "7", "--finding", "0"], badVersion.io), 1);
    assert.match(badVersion.err(), /^shelf: \S+: /);
    const wrong = viaApp("writer");
    assert.equal(await run(["cite", "--ticket", "WEB-2", id, "--version", "9"], wrong.io), 1);
    assert.match(wrong.err(), /^shelf: \S+: /);
    const actor = h.shelf.authenticate(h.keys.researcher!)!;
    h.shelf.saveTypedPage({ actor, id, page: { ...SYNTH, body: { ...SYNTH.body, findings: [{ claim: "New first.", evidence: "Synthetic." }, ...SYNTH.body.findings] } } as any });
    const uses = viaApp("researcher");
    assert.equal(await run(["uses", id], uses.io), 0, uses.err());
    assert.match(uses.out(), /writer WEB-1 · https:\/\/example\.com\/editor · cited version 1, finding 1 · now version 2 · finding 1 is now 2$/m);
  } finally { h.app.page.shutdown(); h.shelf.close(); }
});

test("editorial offers stay local and retracted sources stay out", async () => {
  const { angles } = await import("../bin/angles.ts");
  const opts = ["--q", "design system", "--history", "/offers", "--point"];
  const { io, out, sent } = fakeIo({ files: { "/keys/lead.key": KEY, "/offers": "reuse existing design components" } });
  await angles([...opts, "existing components reuse"], io);
  assert.match(out(), /Hold/);
  assert.equal(sent.length, 0);
  const shared = item({ id: ITEM, title: "Design system empty states", state: "kept", visibility: "shared" });
  for (const visibility of ["shared", "private"]) {
    const calls: string[] = [];
    const f = fakeIo({ files: { "/keys/lead.key": KEY, "/offers": "reuse existing design components" },
      fetch: async (_url, init) => {
        const { params } = JSON.parse(String(init?.body));
        calls.push(params.name);
        assert.doesNotMatch(String(init?.body), /reuse existing/);
        const body = params.name === "shelf_search" ? { hits: [{ item: shared }] } :
          params.name === "shelf_uses" ? { id: ITEM, uses: [] } : { item: { ...shared, visibility } };
        return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(body) }] } });
      } });
    await angles([...opts, "document empty states"], f.io);
    assert.deepEqual(calls, ["shelf_search", "shelf_uses", "shelf_get"]);
    assert.equal(f.out().includes(ITEM), visibility === "shared");
    assert.equal(f.out().includes(BANNER), visibility === "shared");
  }
});
