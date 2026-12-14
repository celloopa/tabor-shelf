import assert from "node:assert/strict";
import { test } from "node:test";
import { harness } from "./server-harness.ts";
import { revision, protocol, capabilities, toolRequest } from "../src/mcp-http.ts";

function setup(t: { after: (fn: () => void) => void }) {
  const h = harness();
  t.after(() => { h.app.page.shutdown(); h.shelf.close(); });
  async function send(method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}, who = "reader") {
    const res = await h.post("/mcp", h.keys[who]!, { jsonrpc: "2.0", id: "a", method, params: {
      _meta: { [protocol]: revision, [capabilities]: {} }, ...params,
    } }, { "mcp-protocol-version": revision, "mcp-method": method, ...headers });
    return { status: res.status, rpc: await res.json() as any };
  }
  return { ...h, send };
}

test("modern discovery and scoped tool lists work without initialization alongside legacy clients", async t => {
  const h = setup(t);
  const { rpc: { result } } = await h.send("server/discover");
  assert.equal(result.resultType, "complete");
  assert.ok(result.supportedVersions.includes("2026-07-28"));
  assert.equal(result._meta["io.modelcontextprotocol/serverInfo"].name, "tabor-shelf");
  assert.equal(result.cacheScope, "private");
  const reader = (await h.send("tools/list")).rpc.result;
  assert.equal(reader.ttlMs, 0);
  assert.equal(reader.cacheScope, "private");
  assert.deepEqual(reader.tools, await h.list("reader"));
  assert.ok((await h.send("tools/list", {}, {}, "owner")).rpc.result.tools.length > reader.tools.length);
  for (const protocolVersion of ["2025-06-18", "2025-11-25"]) {
    const res = await h.post("/mcp", h.keys.reader!, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion } });
    const legacy = (await res.json() as any).result;
    assert.equal(legacy.protocolVersion, protocolVersion);
    assert.equal(legacy.resultType, undefined);
  }
});

test("first party calls mirror the name, version and method, with no cross-request state", async t => {
  const h = setup(t);
  const request = toolRequest(7, "shelf_recent", {}, h.keys.reader!);
  const headers = new Headers(request.headers);
  assert.equal(headers.get("Mcp-Method"), "tools/call");
  assert.equal(headers.get("Mcp-Name"), "shelf_recent");
  assert.equal(headers.get("MCP-Protocol-Version"), "2026-07-28");
  assert.match(headers.get("accept")!, /text\/event-stream/);
  const res = await h.app.request("/mcp", request);
  const reply = await res.json() as any;
  assert.equal(reply.id, 7);
  assert.equal(reply.result.resultType, "complete");
  assert.deepEqual(JSON.parse(reply.result.content[0].text).items, []);
  const encoded = "=?base64?" + Buffer.from("shelf_recent").toString("base64") + "?=";
  assert.equal((await h.send("tools/call", { name: "shelf_recent" }, { "mcp-name": encoded })).status, 200);
});

test("invalid routing, origin, version and metadata stop before dispatch", async t => {
  const h = setup(t);
  const params = { name: "shelf_save", arguments: { text: "Should never be saved" } };
  for (const headers of [{}, { "mcp-name": "shelf_get" }, { "mcp-method": "ping" }, { "mcp-protocol-version": "2025-11-25" }]) {
    const r = await h.send("tools/call", params, headers, "owner");
    assert.equal(r.status, 400);
    assert.equal(r.rpc.error.code, -32020);
  }
  const bad = await h.send("tools/list", { _meta: { [protocol]: revision } });
  assert.equal(bad.rpc.error.code, -32602);
  const future = await h.send("tools/list", { _meta: { [protocol]: "2099-01-01", [capabilities]: {} } }, { "mcp-protocol-version": "2099-01-01" });
  assert.equal(future.rpc.error.code, -32022);
  assert.ok(future.rpc.error.data.supported.includes(revision));
  const removed = await h.send("ping");
  assert.equal(removed.status, 404);
  assert.equal(removed.rpc.error.code, -32601);
  const denied = await h.send("tools/call", params, { "mcp-name": params.name, origin: "https://foreign.example" }, "owner");
  assert.equal(denied.status, 403);
  assert.equal(h.shelf.recent({ actor: h.owner }).total, 0);
});
