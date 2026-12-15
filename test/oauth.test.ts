// OAuth 2.1 for cloud agents (spec part 16, APP-109): metadata, registration, client ID metadata documents, the consent
// page behind the owner's sign-in, codes, tokens with rotation, revocation, and every refusal: bad PKCE, a reused code,
// a wrong resource, a revoked app, an expired token, and consent without the owner. Each flow runs at the root and under
// /shelf. All data is synthetic; the metadata document's network is a fake behind the real guard.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import test from "node:test";
import type { FetchDeps } from "../src/enrich/fetch-meta.ts";
import { COOKIE } from "../src/server/page/index.ts";
import { appHandle } from "../src/server/oauth/store.ts";
import { assertResult, harness } from "./server-harness.ts";

const ORIGIN = "http://localhost";
const APP_REDIRECT = "https://app.example.com/oauth/callback";
const DOC_URL = "https://agent.example.org/oauth/client.json";

const pkce = () => {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
};
const form = (o: Record<string, string>) => new URLSearchParams(o).toString();

function setup(base: string, opts: { documentFetch?: FetchDeps; publicUrl?: string } = {}) {
  const clock = { t: Date.now() };
  const h = harness({ deps: { basePath: base, now: () => clock.t, oauthFetch: opts.documentFetch, publicUrl: opts.publicUrl } });
  const at = (p: string) => `${base}${p}`;
  const issuer = `${ORIGIN}${base}`;
  const resource = `${issuer}/mcp`;
  /** A request; with `ip`, it comes through a local proxy (a loopback socket) that names that caller in
   *  X-Forwarded-For, as Tailscale Funnel does. Without, there is no socket (one shared "unknown" caller). */
  const req = (path: string, init: RequestInit & { cookie?: string; ip?: string } = {}) => {
    const headers = new Headers(init.headers);
    if (init.cookie) headers.set("cookie", init.cookie);
    if (init.ip) headers.set("x-forwarded-for", `192.0.2.250, ${init.ip}`);
    const env = init.ip ? { incoming: { socket: { remoteAddress: "::ffff:127.0.0.1" } } } : undefined;
    return h.app.request(path.startsWith("http") ? path : `${ORIGIN}${path}`, { ...init, headers }, env);
  };
  const cookieOf = (res: Response, name: string) => res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`)) ?? null;
  /** Signs the owner in (optionally coming back to `next`): the session cookie and the redirect. */
  const signIn = async (next?: string, key = h.keys.owner!) => {
    const g = await req(at(`/signin${next ? `?next=${encodeURIComponent(next)}` : ""}`));
    const html = await g.text();
    const pre = /name="pre" value="([^"]+)"/.exec(html)![1]!;
    const fields: Record<string, string> = { pre, key };
    const n = /name="next" value="([^"]+)"/.exec(html)?.[1];
    if (n) fields.next = n.replace(/&amp;/g, "&");
    const res = await req(at("/signin"), {
      method: "POST", cookie: cookieOf(g, "tabor_pre")!.split(";")[0]!,
      headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN }, body: form(fields),
    });
    const set = cookieOf(res, COOKIE);
    return { res, cookie: set ? set.split(";")[0]! : null };
  };
  const register = async (body: Record<string, unknown> = { client_name: "Sample Agent", redirect_uris: [APP_REDIRECT] }, ip?: string) =>
    req(at("/register"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), ...(ip ? { ip } : {}) });
  const authorizeUrl = (q: Record<string, string>) => at(`/authorize?${new URLSearchParams(q)}`);
  /** The consent page's form fields (hidden inputs), read back from its HTML. */
  const consentFields = (html: string) => Object.fromEntries([...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map((m) => [m[1]!, m[2]!.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'")]));
  const decide = (cookie: string, fields: Record<string, string>, decision: "allow" | "deny", headers: Record<string, string> = { origin: ORIGIN }) =>
    req(at("/authorize"), { method: "POST", cookie, headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: form({ ...fields, decision }) });
  const token = (fields: Record<string, string>, headers: Record<string, string> = {}, ip?: string) =>
    req(at("/token"), { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: form(fields), ...(ip ? { ip } : {}) });
  const mcp = (accessToken: string, body: unknown) =>
    req(at("/mcp"), { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${accessToken}` }, body: JSON.stringify(body) });
  const callTool = async (accessToken: string, name: string, args: Record<string, unknown> = {}) => {
    const res = await mcp(accessToken, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    return { status: res.status, res, msg: res.status === 200 ? ((await res.json()) as any) : null };
  };

  /** Signs in, opens the consent page for a client and presses Allow: the code and its verifier. */
  const codeFor = async (clientId: string) => {
    const s = await signIn();
    const p = pkce();
    const html = await (await req(authorizeUrl({ response_type: "code", client_id: clientId, redirect_uri: APP_REDIRECT, code_challenge: p.challenge, code_challenge_method: "S256" }), { cookie: s.cookie! })).text();
    const back = await decide(s.cookie!, consentFields(html), "allow");
    return { code: new URL(back.headers.get("location")!).searchParams.get("code")!, verifier: p.verifier };
  };
  /** The whole flow for one client: authorize, consent, Allow, the code, the tokens. */
  const connect = async (clientId: string, opts2: { scope?: string; redirect?: string; state?: string } = {}) => {
    const p = pkce();
    const state = opts2.state ?? "st-1";
    const q = { response_type: "code", client_id: clientId, redirect_uri: opts2.redirect ?? APP_REDIRECT, code_challenge: p.challenge, code_challenge_method: "S256", state, resource, ...(opts2.scope ? { scope: opts2.scope } : {}) };
    const s = await signIn();
    const page = await req(authorizeUrl(q), { cookie: s.cookie! });
    assert.equal(page.status, 200);
    const html = await page.text();
    const back = await decide(s.cookie!, consentFields(html), "allow");
    assert.equal(back.status, 303);
    const loc = new URL(back.headers.get("location")!);
    const code = loc.searchParams.get("code")!;
    const t = await token({ grant_type: "authorization_code", code, redirect_uri: opts2.redirect ?? APP_REDIRECT, client_id: clientId, code_verifier: p.verifier, resource });
    assert.equal(t.status, 200);
    return { tokens: (await t.json()) as { access_token: string; refresh_token: string; expires_in: number; scope: string; token_type: string }, loc, html, cookie: s.cookie!, page, code, verifier: p.verifier };
  };
  return { ...h, clock, at, issuer, resource, req, signIn, register, authorizeUrl, consentFields, decide, token, mcp, callTool, connect, codeFor };
}

const newClient = async (h: ReturnType<typeof setup>, body?: Record<string, unknown>) => {
  const r = await h.register(body);
  assert.equal(r.status, 201);
  return ((await r.json()) as { client_id: string }).client_id;
};

for (const base of ["", "/shelf"]) {
  const label = base || "(root)";

  test(`${label}: /mcp's 401 points to the resource metadata, which names the shelf as its own authorization server`, async () => {
    const h = setup(base);
    const r = await h.req(h.at("/mcp"), { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(r.status, 401);
    const www = r.headers.get("www-authenticate")!;
    const prmUrl = `${h.issuer}/.well-known/oauth-protected-resource/mcp`;
    assert.equal(www, `Bearer realm="tabor-shelf", resource_metadata="${prmUrl}", scope="shelf:read shelf:write"`);
    const prm = await h.req(prmUrl);
    assert.equal(prm.status, 200);
    assert.equal(prm.headers.get("access-control-allow-origin"), "*");
    assert.deepEqual(await prm.json(), { resource: h.resource, authorization_servers: [h.issuer], scopes_supported: ["shelf:read", "shelf:write"], bearer_methods_supported: ["header"], resource_name: "Tabor shelf" });
    // RFC 8414 path insertion: at the root, outside the base path.
    const as = await h.req(`/.well-known/oauth-authorization-server${base}`);
    assert.equal(as.status, 200);
    const meta = (await as.json()) as Record<string, unknown>;
    assert.equal(meta.issuer, h.issuer);
    assert.equal(meta.authorization_endpoint, `${h.issuer}/authorize`);
    assert.equal(meta.token_endpoint, `${h.issuer}/token`);
    assert.equal(meta.registration_endpoint, `${h.issuer}/register`);
    assert.deepEqual(meta.code_challenge_methods_supported, ["S256"]);
    assert.deepEqual(meta.token_endpoint_auth_methods_supported, ["none"]);
    assert.equal(meta.client_id_metadata_document_supported, true);
    assert.equal(meta.authorization_response_iss_parameter_supported, true);
    assert.deepEqual(meta.scopes_supported, ["shelf:read", "shelf:write", "offline_access"]);
    const pre = await h.req(`/.well-known/oauth-authorization-server${base}`, { method: "OPTIONS" });
    assert.equal(pre.status, 204);
    if (base) {
      // The root path-inserted resource metadata too, for a proxy that routes /.well-known/ to the shelf.
      for (const p of [`/.well-known/oauth-protected-resource${base}/mcp`, `/.well-known/oauth-protected-resource${base}`, `${base}/.well-known/oauth-authorization-server`]) {
        assert.equal((await h.req(p)).status, 200, p);
      }
      // Everything else outside the base path still answers 404.
      for (const p of ["/mcp", "/authorize", "/token", "/.well-known/openid-configuration", "/.well-known/oauth-authorization-server"]) {
        assert.equal((await h.req(p)).status, 404, p);
      }
    }
  });

  test(`${label}: register, sign in, Allow, code, tokens, then save and search as an ordinary agent`, async () => {
    const h = setup(base);
    const clientId = await newClient(h);
    const p = pkce();
    const q = { response_type: "code", client_id: clientId, redirect_uri: APP_REDIRECT, code_challenge: p.challenge, code_challenge_method: "S256", state: "xyz", resource: h.resource, scope: "shelf:read shelf:write offline_access" };
    // Signed out: sign-in first, coming back here.
    const out = await h.req(h.authorizeUrl(q));
    assert.equal(out.status, 303);
    const next = new URL(out.headers.get("location")!, ORIGIN);
    assert.equal(next.pathname, h.at("/signin"));
    assert.equal(next.searchParams.get("next"), h.authorizeUrl(q));
    // Opened from the app's site, a same-site hop first, so the SameSite=Strict cookie can come.
    const cross = await h.req(h.authorizeUrl(q), { headers: { "sec-fetch-site": "cross-site" } });
    assert.equal(cross.status, 200);
    assert.match(await cross.text(), /<meta http-equiv="refresh" content="0;url=[^"]*\/authorize\?/);
    const s = await h.signIn(h.authorizeUrl(q));
    assert.equal(s.res.status, 303);
    assert.equal(s.res.headers.get("location"), h.authorizeUrl(q));
    const page = await h.req(h.authorizeUrl(q), { cookie: s.cookie! });
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy")!, /form-action 'self' https:\/\/app\.example\.com;/);
    assert.equal(page.headers.get("x-frame-options"), "DENY");
    const html = await page.text();
    assert.match(html, /Let “Sample Agent” use your shelf\?/);
    assert.match(html, /registered itself/);
    assert.match(html, /goes back to <strong>app\.example\.com<\/strong>/);
    const back = await h.decide(s.cookie!, h.consentFields(html), "allow");
    assert.equal(back.status, 303);
    const loc = new URL(back.headers.get("location")!);
    assert.equal(`${loc.origin}${loc.pathname}`, APP_REDIRECT);
    assert.equal(loc.searchParams.get("state"), "xyz");
    assert.equal(loc.searchParams.get("iss"), h.issuer);
    const code = loc.searchParams.get("code")!;
    assert.match(code, /^tac_/);
    const t = await h.token({ grant_type: "authorization_code", code, redirect_uri: APP_REDIRECT, client_id: clientId, code_verifier: p.verifier, resource: h.resource });
    assert.equal(t.status, 200);
    assert.equal(t.headers.get("cache-control"), "no-store");
    const tokens = (await t.json()) as Record<string, unknown>;
    assert.equal(tokens.token_type, "Bearer");
    assert.equal(tokens.expires_in, 3600);
    assert.equal(tokens.scope, "shelf:read shelf:write");
    assert.match(String(tokens.access_token), /^tat_/);
    assert.match(String(tokens.refresh_token), /^trt_/);
    const access = String(tokens.access_token);

    // It lists the agent tools, never the owner's.
    const list = await h.mcp(access, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    const names = ((await list.json()) as any).result.tools.map((x: any) => x.name) as string[];
    assert.ok(names.includes("shelf_save") && names.includes("shelf_search"));
    for (const owner of ["shelf_keys", "shelf_review", "shelf_set_visibility", "shelf_app_revoke"]) assert.ok(!names.includes(owner), owner);
    const review = await h.callTool(access, "shelf_review", { ids: ["01JZ0000000000000000000001"], action: "keep" });
    assert.equal(review.msg.error.code, -32602);

    // Its save is a suggestion under its own app handle, and it finds it again.
    const saved = await h.callTool(access, "shelf_save", { url: "https://example.com/oauth/first", note: "from the cloud agent" });
    assert.ok(!saved.msg.result.isError);
    const item = JSON.parse(saved.msg.result.content[0].text).item;
    assert.equal(item.state, "suggested");
    assert.equal(item.savers.length, 1);
    assert.match(item.savers[0].by, /^app-sample-agent-[0-9a-f]{6}$/);
    assert.ok(html.includes(`<span class="who">${item.savers[0].by}</span>`));
    const found = await h.callTool(access, "shelf_search", { q: "cloud agent", mode: "word" });
    assert.ok(JSON.parse(found.msg.result.content[0].text).hits.some((x: any) => x.item.id === item.id));
    // An OAuth token works only at /mcp, its audience.
    const rest = await h.post(h.at("/v1/save"), access, { url: "https://example.com/oauth/rest" });
    assert.equal(rest.status, 401);
    // Logs never hold a token, a code or the app's name.
    const logged = JSON.stringify(h.lines);
    for (const secret of [access, String(tokens.refresh_token), code, "Sample Agent"]) assert.ok(!logged.includes(secret));
    assert.ok(h.lines.some((l) => l.kind === "shelf_oauth" && l.op === "allow" && l.ok === true));
  });

  test(`${label}: refresh rotates; an old refresh token ends the line; the scope can't widen`, async () => {
    const h = setup(base);
    const clientId = await newClient(h);
    const { tokens } = await h.connect(clientId, { scope: "shelf:read" });
    assert.equal(tokens.scope, "shelf:read");
    const r1 = await h.token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId, resource: h.resource });
    assert.equal(r1.status, 200);
    const t2 = (await r1.json()) as typeof tokens;
    assert.notEqual(t2.refresh_token, tokens.refresh_token);
    assert.equal((await h.callTool(t2.access_token, "shelf_recent")).status, 200);
    const wide = await h.token({ grant_type: "refresh_token", refresh_token: t2.refresh_token, client_id: clientId, scope: "shelf:read shelf:write" });
    assert.equal(wide.status, 400);
    assert.equal(((await wide.json()) as any).error, "invalid_scope");
    // t2's refresh token was used by the refused call; a fresh line from the old one is replay: every token in the
    // family ends.
    const replay = await h.token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId });
    assert.equal(replay.status, 400);
    assert.equal(((await replay.json()) as any).error, "invalid_grant");
    const after = await h.callTool(t2.access_token, "shelf_recent");
    assert.equal(after.status, 401);
    // A read-only grant lists no write tool.
    const again = await h.connect(clientId, { scope: "shelf:read" });
    const names = ((await (await h.mcp(again.tokens.access_token, { jsonrpc: "2.0", id: 1, method: "tools/list" })).json()) as any).result.tools.map((x: any) => x.name);
    assert.ok(!names.includes("shelf_save"));
  });
}

test("bad PKCE: a wrong verifier is refused and uses the code up; plain or missing challenges never reach the page", async () => {
  const h = setup("");
  const clientId = await newClient(h);
  const s = await h.signIn();
  const p = pkce();
  const q = { response_type: "code", client_id: clientId, redirect_uri: APP_REDIRECT, code_challenge: p.challenge, code_challenge_method: "S256", state: "s", resource: h.resource };
  const html = await (await h.req(h.authorizeUrl(q), { cookie: s.cookie! })).text();
  const code = new URL((await h.decide(s.cookie!, h.consentFields(html), "allow")).headers.get("location")!).searchParams.get("code")!;
  const bad = await h.token({ grant_type: "authorization_code", code, redirect_uri: APP_REDIRECT, client_id: clientId, code_verifier: pkce().verifier });
  assert.equal(bad.status, 400);
  assert.equal(((await bad.json()) as any).error, "invalid_grant");
  const late = await h.token({ grant_type: "authorization_code", code, redirect_uri: APP_REDIRECT, client_id: clientId, code_verifier: p.verifier });
  assert.equal(late.status, 400);
  for (const change of [{ code_challenge_method: "plain" }, { code_challenge: "" }, { code_challenge: "short" }]) {
    const r = await h.req(h.authorizeUrl({ ...q, ...change }), { cookie: s.cookie! });
    assert.equal(r.status, 302);
    const loc = new URL(r.headers.get("location")!);
    assert.equal(loc.searchParams.get("error"), "invalid_request");
    assert.equal(loc.searchParams.get("iss"), h.issuer);
    assert.equal(loc.searchParams.get("state"), "s");
  }
});

test("a reused code is refused and ends the tokens it gave; an expired code is refused", async () => {
  const h = setup("");
  const clientId = await newClient(h);
  const first = await h.connect(clientId);
  assert.equal((await h.callTool(first.tokens.access_token, "shelf_recent")).status, 200);
  const reuse = await h.token({ grant_type: "authorization_code", code: first.code, redirect_uri: APP_REDIRECT, client_id: clientId, code_verifier: first.verifier });
  assert.equal(reuse.status, 400);
  assert.equal(((await reuse.json()) as any).error, "invalid_grant");
  assert.equal((await h.callTool(first.tokens.access_token, "shelf_recent")).status, 401);
  assert.equal((await h.token({ grant_type: "refresh_token", refresh_token: first.tokens.refresh_token, client_id: clientId })).status, 400);
  // A code lives 60 s.
  const { code, verifier } = await h.codeFor(clientId);
  h.clock.t += 61_000;
  const expired = await h.token({ grant_type: "authorization_code", code, client_id: clientId, code_verifier: verifier });
  assert.equal(expired.status, 400);
  // A code is the client's alone.
  const other = await newClient(h);
  const c2 = await h.codeFor(clientId);
  const stolen = await h.token({ grant_type: "authorization_code", code: c2.code, client_id: other, code_verifier: c2.verifier });
  assert.equal(stolen.status, 400);
});

test("wrong resource: refused at authorize, at the token endpoint, and a token used at another address", async () => {
  const h = setup("/shelf");
  const clientId = await newClient(h);
  // Allowed first: an app no one allowed gets an error page, not a redirect (the test below on open redirects).
  const { tokens } = await h.connect(clientId);
  const s = await h.signIn();
  const p = pkce();
  const q = { response_type: "code", client_id: clientId, redirect_uri: APP_REDIRECT, code_challenge: p.challenge, code_challenge_method: "S256", resource: "https://evil.example.net/mcp" };
  const r = await h.req(h.authorizeUrl(q), { cookie: s.cookie! });
  assert.equal(r.status, 302);
  assert.equal(new URL(r.headers.get("location")!).searchParams.get("error"), "invalid_target");
  const t = await h.token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId, resource: "https://evil.example.net/mcp" });
  assert.equal(t.status, 400);
  assert.equal(((await t.json()) as any).error, "invalid_target");
  // The same token at another address of this server (another Host) is for another resource.
  const elsewhere = await h.app.request("http://127.0.0.1/shelf/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${tokens.access_token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  assert.equal(elsewhere.status, 401);
  assert.match(elsewhere.headers.get("www-authenticate")!, /error="invalid_token", error_description="the token is for another address"/);
});

test("an expired access token answers 401 invalid_token; the refresh token still works until it expires", async () => {
  const h = setup("");
  const clientId = await newClient(h);
  const { tokens } = await h.connect(clientId);
  h.clock.t += 3_600_000 + 1;
  const r = await h.callTool(tokens.access_token, "shelf_recent");
  assert.equal(r.status, 401);
  assert.match(r.res.headers.get("www-authenticate")!, /resource_metadata=".+", scope="shelf:read shelf:write", error="invalid_token", error_description="the access token expired"/);
  const fresh = await h.token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId });
  assert.equal(fresh.status, 200);
  const t2 = (await fresh.json()) as typeof tokens;
  h.clock.t += 31 * 86_400_000;
  assert.equal((await h.token({ grant_type: "refresh_token", refresh_token: t2.refresh_token, client_id: clientId })).status, 400);
  // A made-up token of the right shape is unknown.
  const fake = await h.callTool(`tat_${randomBytes(32).toString("base64url")}`, "shelf_recent");
  assert.equal(fake.status, 401);
});

test("a revoked app: the page's Disconnect, shelf_app_revoke and tabor keys revoke each end its tokens; Allow again makes a new key", async () => {
  const h = setup("/shelf");
  const clientId = await newClient(h, { client_name: "Sample <b>Agent</b>", redirect_uris: [APP_REDIRECT] });
  const { tokens, cookie } = await h.connect(clientId);
  // shelf_keys lists it with its app, the name marked as other people's words.
  const keys = await h.call("owner", "shelf_keys");
  assertResult("shelf_keys", keys.out);
  const app = keys.out.keys.find((k: any) => k.app);
  assert.equal(app.app.name, "Sample <b>Agent</b>");
  assert.equal(app.app.via, "registration");
  assert.deepEqual(app.app.redirectHosts, ["app.example.com"]);
  assert.deepEqual(app.scopes, ["shelf:read", "shelf:write"]);
  assert.deepEqual(keys.out.thirdParty.fields, ["keys.app.name"]);
  // Signed-out /apps redirects to sign-in with local next; signed-in /apps renders inside the shared workspace shell.
  const anonApps = await h.req(h.at("/apps"));
  assert.equal(anonApps.status, 303);
  assert.equal(anonApps.headers.get("location"), `${h.at("/signin")}?next=${encodeURIComponent(h.at("/apps"))}`);
  const page = await h.req(h.at("/apps"), { cookie });
  const html = await page.text();
  assert.equal((html.match(/<nav class="rail"/g) ?? []).length, 1);
  assert.doesNotMatch(/<nav class="tabs"[^>]*>.*?<\/nav>/s.exec(html)![0], /aria-current="page"/);
  assert.match(html, new RegExp(`href="${h.at("/apps").replaceAll("/", "\\/")}" aria-current="page"`));
  assert.match(html, /Sample &lt;b&gt;Agent&lt;\/b&gt;/);
  assert.ok(!html.includes("<b>Agent"));
  const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1]!;
  // Disconnect without the CSRF token or from another origin is refused.
  const noCsrf = await h.req(h.at("/apps/revoke"), { method: "POST", cookie, headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN }, body: form({ key: app.name }) });
  assert.equal(noCsrf.status, 403);
  const cross = await h.req(h.at("/apps/revoke"), { method: "POST", cookie, headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://evil.example.net" }, body: form({ key: app.name, csrf }) });
  assert.equal(cross.status, 403);
  // An ordinary key isn't an app: the page won't revoke it.
  const notApp = await h.req(h.at("/apps/revoke"), { method: "POST", cookie, headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN }, body: form({ key: "researcher", csrf }) });
  assert.equal(notApp.status, 404);
  const done = await h.req(h.at("/apps/revoke"), { method: "POST", cookie, headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN }, body: form({ key: app.name, csrf }) });
  assert.equal(done.status, 303);
  assert.equal((await h.callTool(tokens.access_token, "shelf_recent")).status, 401);
  const refreshed = await h.token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId });
  assert.equal(refreshed.status, 400);
  assert.equal(h.shelf.db.prepare("SELECT COUNT(*) AS n FROM oauth_tokens WHERE key_name = ?").get(app.name)!.n, 0);

  // Allow again: a new key, and the old one stays revoked.
  const again = await h.connect(clientId);
  const keys2 = (await h.call("owner", "shelf_keys")).out.keys;
  const live = keys2.find((k: any) => k.app);
  assert.equal(live.revoked, false);
  assert.notEqual(live.name, app.name);
  assert.equal(keys2.find((k: any) => k.name === app.name).revoked, true);
  // The owner's tool disconnects it remotely (shelf keys revoke); an agent can't, and a plain key isn't an app.
  assert.equal((await h.call("researcher", "shelf_app_revoke", { name: live.name })).rpcError?.code, -32602);
  const plain = await h.call("owner", "shelf_app_revoke", { name: "researcher" });
  assert.equal(plain.isError, true);
  assert.equal(plain.out.error.code, "not-found");
  const revoked = await h.call("owner", "shelf_app_revoke", { name: live.name });
  assertResult("shelf_app_revoke", revoked.out);
  assert.deepEqual(revoked.out, { name: live.name, revoked: true });
  assert.equal((await h.callTool(again.tokens.access_token, "shelf_recent")).status, 401);
  // tabor keys revoke on the host (the store's revokeKey) ends tokens too.
  const third = await h.connect(clientId);
  const k3 = (await h.call("owner", "shelf_keys")).out.keys.find((k: any) => k.app && !k.revoked).name;
  h.shelf.revokeKey(k3);
  assert.equal((await h.callTool(third.tokens.access_token, "shelf_recent")).status, 401);
});

test("consent needs the owner: no session, another origin, a missing CSRF token, or an agent's key are refused; Deny goes back with access_denied", async () => {
  const h = setup("");
  const clientId = await newClient(h);
  const p = pkce();
  const q = { response_type: "code", client_id: clientId, redirect_uri: APP_REDIRECT, code_challenge: p.challenge, code_challenge_method: "S256", state: "s9" };
  const s = await h.signIn();
  const html = await (await h.req(h.authorizeUrl(q), { cookie: s.cookie! })).text();
  const fields = h.consentFields(html);
  const noSession = await h.req(h.at("/authorize"), { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN }, body: form({ ...fields, decision: "allow" }) });
  assert.equal(noSession.status, 401);
  const withAgentKey = await h.req(h.at("/authorize"), { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN, authorization: `Bearer ${h.keys.researcher}` }, body: form({ ...fields, decision: "allow" }) });
  assert.equal(withAgentKey.status, 401);
  assert.equal((await h.decide(s.cookie!, fields, "allow", { origin: "https://evil.example.net" })).status, 403);
  assert.equal((await h.decide(s.cookie!, fields, "allow", {})).status, 403);
  const { csrf: _c, ...noCsrf } = fields;
  assert.equal((await h.decide(s.cookie!, noCsrf, "allow")).status, 403);
  // An agent key can't sign in to the page at all, so it never sees the consent page.
  const agent = await h.signIn(undefined, h.keys.researcher!);
  assert.equal(agent.cookie, null);
  // Nothing was allowed: no app key exists.
  assert.equal(h.shelf.db.prepare("SELECT COUNT(*) AS n FROM oauth_clients WHERE key_name IS NOT NULL").get()!.n, 0);
  const deny = await h.decide(s.cookie!, fields, "deny");
  assert.equal(deny.status, 303);
  const loc = new URL(deny.headers.get("location")!);
  assert.equal(loc.searchParams.get("error"), "access_denied");
  assert.equal(loc.searchParams.get("state"), "s9");
  assert.equal(loc.searchParams.get("iss"), h.issuer);
  assert.equal(loc.searchParams.get("code"), null);
});

test("the consent page never redirects to an address the app didn't register, and shows an unknown app as an error", async () => {
  const h = setup("");
  const clientId = await newClient(h);
  const s = await h.signIn();
  const p = pkce();
  for (const q of [
    { client_id: "tcl_unknown", redirect_uri: APP_REDIRECT },
    { client_id: clientId, redirect_uri: "https://evil.example.net/cb" },
    { client_id: clientId, redirect_uri: `${APP_REDIRECT}/../x` },
    { client_id: "https://agent.example.org/" },
    {},
  ]) {
    const r = await h.req(h.authorizeUrl({ response_type: "code", code_challenge: p.challenge, code_challenge_method: "S256", ...q }), { cookie: s.cookie! });
    assert.equal(r.status, 400, JSON.stringify(q));
    assert.equal(r.headers.get("location"), null);
    assert.match(await r.text(), /This app can.t connect/);
  }
  // response_type other than code, for an app no one has allowed: a page too, never its address.
  const r = await h.req(h.authorizeUrl({ response_type: "token", client_id: clientId, code_challenge: p.challenge, code_challenge_method: "S256" }), { cookie: s.cookie! });
  assert.equal(r.status, 400);
  assert.equal(r.headers.get("location"), null);
  assert.match(await r.text(), /response_type must be code/);
});

test("registration takes public clients with https or loopback redirects only, and is rate limited", async () => {
  const h = setup("");
  for (const bad of [
    { redirect_uris: ["http://app.example.com/cb"] },
    { redirect_uris: ["javascript:alert(1)"] },
    { redirect_uris: ["https://app.example.com/cb#frag"] },
    { redirect_uris: [] },
    { redirect_uris: Array.from({ length: 11 }, (_, i) => `https://app.example.com/${i}`) },
    { redirect_uris: ["https://user:pw@example.com/cb"] },
  ]) {
    const r = await h.register(bad);
    assert.equal(r.status, 400, JSON.stringify(bad));
    assert.equal(((await r.json()) as any).error, "invalid_redirect_uri");
  }
  assert.equal((await h.register({ redirect_uris: [APP_REDIRECT], grant_types: ["client_credentials"] })).status, 400);
  assert.equal((await h.req("/register", { method: "POST", headers: { "content-type": "application/json" }, body: "nope" })).status, 400);
  const loop = await h.register({ client_name: "Desk‮Agent\u0000", redirect_uris: ["http://127.0.0.1:33418/callback", "http://localhost/cb"], token_endpoint_auth_method: "client_secret_basic" });
  assert.equal(loop.status, 201);
  const body = (await loop.json()) as any;
  assert.equal(body.token_endpoint_auth_method, "none");
  assert.equal(body.client_name, "Desk Agent");
  assert.equal(body.client_secret, undefined);
  // A loopback redirect may change its port (RFC 8252).
  const s = await h.signIn();
  const p = pkce();
  const page = await h.req(h.authorizeUrl({ response_type: "code", client_id: body.client_id, redirect_uri: "http://127.0.0.1:50999/callback", code_challenge: p.challenge, code_challenge_method: "S256" }), { cookie: s.cookie! });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /an app on that computer/);
  // 20 registrations a minute per caller address (these requests have no socket: one "unknown" caller).
  let refused = 0;
  for (let i = 0; i < 25; i++) if ((await h.register()).status === 429) refused++;
  assert.ok(refused >= 5);
  h.clock.t += 61_000;
  assert.equal((await h.register()).status, 201);
});

test("the token endpoint: unknown client, unknown grant, a limit on refusals", async () => {
  const h = setup("");
  const clientId = await newClient(h);
  assert.equal((await h.token({ grant_type: "authorization_code", code: "tac_x", client_id: "tcl_nope" })).status, 401);
  const g = await h.token({ grant_type: "password", client_id: clientId });
  assert.equal(((await g.json()) as any).error, "unsupported_grant_type");
  let limited = 0;
  for (let i = 0; i < 35; i++) if ((await h.token({ grant_type: "refresh_token", refresh_token: "trt_x", client_id: clientId })).status === 429) limited++;
  assert.ok(limited >= 3);
});

test("a client ID metadata document: fetched once through the guard, its host shown, and every bad document refused", async () => {
  let fetches = 0;
  let doc: unknown = { client_id: DOC_URL, client_name: "Doc Agent", redirect_uris: [APP_REDIRECT], token_endpoint_auth_method: "none" };
  let answer: () => Response = () => new Response(JSON.stringify(doc), { status: 200, headers: { "content-type": "application/json" } });
  let address = "93.184.216.34";
  const documentFetch: FetchDeps = {
    fetch: async (url, init) => {
      fetches++;
      assert.equal(url, DOC_URL);
      assert.equal(init.redirect, "manual");
      assert.equal((init.headers as Record<string, string>).accept, "application/json");
      return answer();
    },
    lookup: async () => [address],
  };
  const h = setup("/shelf", { documentFetch });
  const first = await h.connect(DOC_URL);
  assert.match(first.html, /Let “Doc Agent” use your shelf\?/);
  assert.match(first.html, /Its details come from <strong>agent\.example\.org<\/strong>/);
  assert.equal((await h.callTool(first.tokens.access_token, "shelf_recent")).status, 200);
  await h.connect(DOC_URL);
  assert.equal(fetches, 1, "fetched once within the hour");
  const keys = (await h.call("owner", "shelf_keys")).out.keys.filter((k: any) => k.app);
  assert.deepEqual(keys[0].app, { name: "Doc Agent", client: DOC_URL, via: "document", redirectHosts: ["app.example.com"] });
  // A document client is public: a secret at the token endpoint is refused.
  const secret = await h.token({ grant_type: "refresh_token", refresh_token: first.tokens.refresh_token, client_id: DOC_URL, client_secret: "x" });
  assert.equal(secret.status, 401);
  assert.equal(((await secret.json()) as any).error, "invalid_client");

  const s = await h.signIn();
  const p = pkce();
  const tryDoc = async () => h.req(h.authorizeUrl({ response_type: "code", client_id: DOC_URL, redirect_uri: APP_REDIRECT, code_challenge: p.challenge, code_challenge_method: "S256" }), { cookie: s.cookie! });
  h.clock.t += 3_600_001;
  const cases: Array<[string, () => void]> = [
    ["another client_id", () => { doc = { client_id: "https://agent.example.org/other.json", redirect_uris: [APP_REDIRECT] }; }],
    ["a secret", () => { doc = { client_id: DOC_URL, redirect_uris: [APP_REDIRECT], client_secret: "s" }; }],
    ["a confidential method", () => { doc = { client_id: DOC_URL, redirect_uris: [APP_REDIRECT], token_endpoint_auth_method: "client_secret_post" }; }],
    ["no redirect_uris", () => { doc = { client_id: DOC_URL }; }],
    ["not JSON", () => { answer = () => new Response("<html>", { status: 200 }); }],
    ["over 5 KB", () => { answer = () => new Response(JSON.stringify({ client_id: DOC_URL, redirect_uris: [APP_REDIRECT], pad: "x".repeat(6000) }), { status: 200 }); }],
    ["a redirect", () => { answer = () => new Response(null, { status: 302, headers: { location: "https://agent.example.org/moved.json" } }); }],
    ["a 404", () => { answer = () => new Response("no", { status: 404 }); }],
    ["a private address", () => { answer = () => new Response(JSON.stringify({ client_id: DOC_URL, redirect_uris: [APP_REDIRECT] }), { status: 200 }); address = "10.0.0.7"; }],
  ];
  for (const [why, arrange] of cases) {
    arrange();
    const r = await tryDoc();
    assert.equal(r.status, 400, why);
    assert.match(await r.text(), /Couldn&#39;t check the app/, why);
    assert.equal(r.headers.get("location"), null, why);
  }
  // A failed fetch is never cached: once the document is good again, it works.
  address = "93.184.216.34";
  answer = () => new Response(JSON.stringify({ client_id: DOC_URL, client_name: "Doc Agent 2", redirect_uris: [APP_REDIRECT] }), { status: 200 });
  const ok = await tryDoc();
  assert.equal(ok.status, 200);
  assert.match(await ok.text(), /Doc Agent 2/);
  // Not a document URL by the draft's rules: never fetched.
  const before = fetches;
  for (const id of ["https://agent.example.org/", "https://agent.example.org/a?b=1", "http://agent.example.org/c.json", "https://agent.example.org/x/../c.json"]) {
    const r = await h.req(h.authorizeUrl({ response_type: "code", client_id: id, redirect_uri: APP_REDIRECT, code_challenge: p.challenge, code_challenge_method: "S256" }), { cookie: s.cookie! });
    assert.equal(r.status, 400, id);
  }
  assert.equal(fetches, before);
  // At most 30 document fetches a minute per caller address: the open consent route is no fetcher for strangers.
  h.clock.t += 61_000;
  let held = 0;
  for (let i = 0; i < 32; i++) {
    const r = await h.req(h.authorizeUrl({ response_type: "code", client_id: `https://agent.example.org/c${i}.json`, code_challenge: p.challenge, code_challenge_method: "S256" }), { cookie: s.cookie! });
    if (/too many apps this minute/.test(await r.text())) held++;
  }
  assert.equal(held, 2);
});

test("a hostile app name is escaped on the consent page and never becomes another handle", async () => {
  const h = setup("");
  const clientId = await newClient(h, { client_name: `owner"><script>alert(1)</script>`, redirect_uris: [APP_REDIRECT] });
  const { html, tokens } = await h.connect(clientId);
  assert.ok(!html.includes("<script>alert"));
  assert.match(html, /owner&quot;&gt;&lt;script&gt;/);
  const saved = await h.callTool(tokens.access_token, "shelf_save", { text: "an idea from a hostile name" });
  const item = JSON.parse(saved.msg.result.content[0].text).item;
  assert.equal(item.state, "suggested");
  assert.match(item.savers[0].by, /^app-owner-script-alert-1-[0-9a-f]{6}$/);
  assert.notEqual(item.savers[0].by, "owner");
  assert.equal(appHandle("!!!", "0a1b2c"), "app-agent-0a1b2c");
  assert.equal(appHandle("a very long application name that goes on", "0123456789abcdef"), "app-a-very-long-0123456789abcdef");
});

test("a shelf with TABOR_PUBLIC_URL uses it as the issuer and the resource, whatever Host the proxy sends", async () => {
  const h = setup("/shelf", { publicUrl: "https://shelf.example.com/shelf" });
  const r = await h.req("/shelf/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.match(r.headers.get("www-authenticate")!, /resource_metadata="https:\/\/shelf\.example\.com\/shelf\/\.well-known\/oauth-protected-resource\/mcp"/);
  const meta = (await (await h.req("/.well-known/oauth-authorization-server/shelf")).json()) as any;
  assert.equal(meta.issuer, "https://shelf.example.com/shelf");
  assert.equal(meta.token_endpoint, "https://shelf.example.com/shelf/token");
  const prm = (await (await h.req("/shelf/.well-known/oauth-protected-resource/mcp")).json()) as any;
  assert.equal(prm.resource, "https://shelf.example.com/shelf/mcp");
});

test("bearer keys keep working on /mcp beside OAuth, and a revoked key's 401 still names the metadata", async () => {
  const h = setup("");
  const r = await h.call("researcher", "shelf_recent");
  assert.equal(r.isError, false);
  h.shelf.revokeKey("researcher");
  const res = await h.post("/mcp", h.keys.researcher!, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(res.status, 401);
  assert.match(res.headers.get("www-authenticate")!, /^Bearer realm="tabor-shelf", resource_metadata=/);
  // Other routes keep their plain challenge.
  const save = await h.post("/v1/save", null, {});
  assert.equal(save.headers.get("www-authenticate"), 'Bearer realm="tabor-shelf"');
});

// ---------------------------------------------------------------- the security review's findings (APP-109 review)

const refusedWrite = (r: { msg: any }) => !!(r.msg?.error || r.msg?.result?.isError);
/** A fake network where every URL is a good metadata document for itself, behind the real guard. */
const documentFetch: FetchDeps = {
  fetch: async (url) => new Response(JSON.stringify({ client_id: url, client_name: "Doc Agent", redirect_uris: [APP_REDIRECT] }), { status: 200 }),
  lookup: async () => ["93.184.216.34"],
};

test("scope is enforced per token: a read-only grant can't save though the app's key can write, and a narrowed refresh can't write", async () => {
  const h = setup("");
  const clientId = await newClient(h);
  const full = await h.connect(clientId);
  assert.equal(full.tokens.scope, "shelf:read shelf:write");
  // A second Allow for read only reuses the app's key (it covers shelf:read), yet the token is read-only.
  const ro = await h.connect(clientId, { scope: "shelf:read" });
  assert.equal(ro.tokens.scope, "shelf:read");
  const names = ((await (await h.mcp(ro.tokens.access_token, { jsonrpc: "2.0", id: 1, method: "tools/list" })).json()) as any).result.tools.map((x: any) => x.name);
  assert.ok(names.includes("shelf_search"));
  assert.ok(!names.includes("shelf_save"));
  assert.ok(refusedWrite(await h.callTool(ro.tokens.access_token, "shelf_save", { text: "a read-only token tries to write" })));
  assert.equal((await h.callTool(ro.tokens.access_token, "shelf_recent")).status, 200);
  // The full token still writes.
  assert.ok(!refusedWrite(await h.callTool(full.tokens.access_token, "shelf_save", { text: "the full token writes" })));
  // A refresh that asks for less gets less, and stays that way.
  const narrowed = await h.token({ grant_type: "refresh_token", refresh_token: full.tokens.refresh_token, client_id: clientId, scope: "shelf:read offline_access" });
  assert.equal(narrowed.status, 200);
  const t2 = (await narrowed.json()) as typeof full.tokens;
  assert.equal(t2.scope, "shelf:read");
  assert.ok(refusedWrite(await h.callTool(t2.access_token, "shelf_save", { text: "a narrowed token tries to write" })));
  const later = (await (await h.token({ grant_type: "refresh_token", refresh_token: t2.refresh_token, client_id: clientId })).json()) as typeof full.tokens;
  assert.equal(later.scope, "shelf:read");
  assert.ok(refusedWrite(await h.callTool(later.access_token, "shelf_save", { text: "still narrowed" })));
  assert.equal(h.shelf.db.prepare("SELECT COUNT(*) AS n FROM items WHERE text LIKE '%tries to write%' OR text = 'still narrowed'").get()!.n, 0);
});

test("two apps with the same name get their own handles, shown on the consent page and kept across Allows; one can't use a grant made to the other", async () => {
  const h = setup("");
  const a = await newClient(h, { client_name: "Claude", redirect_uris: [APP_REDIRECT] });
  const b = await newClient(h, { client_name: "CLAUDE!!", redirect_uris: [APP_REDIRECT] });
  const ca = await h.connect(a);
  const cb = await h.connect(b);
  const apps = () => (h.shelf.listKeys().filter((k) => k.name.startsWith("app-") && !k.revokedAt));
  const keyOf = (clientId: string) => h.shelf.db.prepare("SELECT key_name FROM oauth_clients WHERE client_id = ?").get(clientId)!.key_name as string;
  const handleOf = (clientId: string) => apps().find((k) => k.name === keyOf(clientId))!.handle;
  const ha = handleOf(a);
  const hb = handleOf(b);
  assert.match(ha, /^app-claude-[0-9a-f]{6}$/);
  assert.match(hb, /^app-claude-[0-9a-f]{6}$/);
  assert.notEqual(ha, hb);
  // The consent page says what the app saves as.
  assert.ok(ca.html.includes(`<span class="who">${ha}</span>`));
  assert.ok(cb.html.includes(`<span class="who">${hb}</span>`));
  // Disconnected and allowed again: a new key, the same handle.
  h.shelf.revokeKey(keyOf(a));
  const re = await h.connect(a);
  assert.ok(re.html.includes(`<span class="who">${ha}</span>`));
  assert.equal(handleOf(a), ha);
  // The owner gives the shelf to A's handle alone: B, same name, gets nothing.
  const owner = h.shelf.authenticate(h.keys.owner!)!;
  h.shelf.setAccess(owner, "shelf", `handle:${ha}`, "write");
  assert.ok(!refusedWrite(await h.callTool(re.tokens.access_token, "shelf_save", { text: "A may write" })));
  assert.ok(refusedWrite(await h.callTool(cb.tokens.access_token, "shelf_save", { text: "B may not" })));
  void ca;
});

test("the token endpoint counts failures per caller address: junk from one address never holds back another's refresh, and an app's own refreshes don't count", async () => {
  const h = setup("");
  const clientId = await newClient(h);
  const { tokens } = await h.connect(clientId);
  // A stranger sends junk naming the real app's client_id (public, for a metadata document client).
  let held = 0;
  for (let i = 0; i < 130; i++) if ((await h.token({ grant_type: "refresh_token", refresh_token: "trt_x", client_id: clientId }, {}, "198.51.100.9")).status === 429) held++;
  assert.equal(held, 100, "30 failures a minute, then 429 for that address");
  // The app, from its own address, refreshes as often as it needs.
  let refresh = tokens.refresh_token;
  for (let i = 0; i < 40; i++) {
    const r = await h.token({ grant_type: "refresh_token", refresh_token: refresh, client_id: clientId }, {}, "203.0.113.5");
    assert.equal(r.status, 200, `refresh ${i}`);
    refresh = ((await r.json()) as typeof tokens).refresh_token;
  }
  // The stranger's window passes.
  h.clock.t += 61_000;
  assert.equal((await h.token({ grant_type: "refresh_token", refresh_token: "trt_x", client_id: clientId }, {}, "198.51.100.9")).status, 400);
});

test("registration and metadata fetches are limited per caller address, so one address can't hold back another", async () => {
  const h = setup("", { documentFetch });
  let refused = 0;
  for (let i = 0; i < 25; i++) if ((await h.register(undefined, "198.51.100.9")).status === 429) refused++;
  assert.equal(refused, 5);
  assert.equal((await h.register(undefined, "203.0.113.5")).status, 201);
  // An IPv6 caller is one caller per /64.
  for (let i = 0; i < 20; i++) assert.equal((await h.register(undefined, `2001:db8:1:2::${(i + 1).toString(16)}`)).status, 201);
  assert.equal((await h.register(undefined, "2001:db8:1:2:ffff::1")).status, 429);
  const p = pkce();
  const ask = (i: number, ip: string) => h.req(h.authorizeUrl({ response_type: "code", client_id: `https://agent.example.org/c${i}.json`, code_challenge: p.challenge, code_challenge_method: "S256" }), { ip });
  let held = 0;
  for (let i = 0; i < 32; i++) if (/too many apps this minute/.test(await (await ask(i, "198.51.100.9")).text())) held++;
  assert.equal(held, 2);
  assert.doesNotMatch(await (await ask(99, "203.0.113.5")).text(), /too many apps this minute/);
});

test("pending apps: a metadata document client isn't kept until the owner allows it, only registrations count toward the cap, and the cap's words match the sweep", async () => {
  const h = setup("", { documentFetch });
  const count = () => Number(h.shelf.db.prepare("SELECT COUNT(*) AS n FROM oauth_clients").get()!.n);
  const p = pkce();
  // Strangers opening the consent route with document client_ids leave nothing behind.
  for (let i = 0; i < 5; i++) {
    const r = await h.req(h.authorizeUrl({ response_type: "code", client_id: `https://agent.example.org/c${i}.json`, redirect_uri: APP_REDIRECT, code_challenge: p.challenge, code_challenge_method: "S256" }));
    assert.equal(r.status, 303);
  }
  assert.equal(count(), 0);
  // The owner's Deny keeps nothing either; Allow keeps the client.
  const s = await h.signIn();
  const html = await (await h.req(h.authorizeUrl({ response_type: "code", client_id: DOC_URL, redirect_uri: APP_REDIRECT, code_challenge: p.challenge, code_challenge_method: "S256" }), { cookie: s.cookie! })).text();
  assert.equal((await h.decide(s.cookie!, h.consentFields(html), "deny")).status, 303);
  assert.equal(count(), 0);
  const { tokens } = await h.connect(DOC_URL);
  assert.equal(count(), 1);
  assert.equal((await h.callTool(tokens.access_token, "shelf_recent")).status, 200);
  // 200 registrations no one allowed fill the cap.
  const put = h.shelf.db.prepare("INSERT INTO oauth_clients (client_id, via, name, redirect_uris, created_at) VALUES (?, 'registration', 'Filler', ?, ?)");
  for (let i = 0; i < 200; i++) put.run(`tcl_filler${i}`, JSON.stringify([APP_REDIRECT]), h.clock.t);
  const full = await h.register();
  assert.equal(full.status, 503);
  assert.match(((await full.json()) as any).error_description, /forgotten after a day; try again tomorrow/);
  // A document client still connects while registration is full.
  const other = await h.connect("https://agent.example.org/other.json");
  assert.equal((await h.callTool(other.tokens.access_token, "shelf_recent")).status, 200);
  // A day later the unallowed registrations are gone, as the words said.
  h.clock.t += 86_400_000 + 1;
  assert.equal((await h.register()).status, 201);
  assert.equal(Number(h.shelf.db.prepare("SELECT COUNT(*) AS n FROM oauth_clients WHERE client_id LIKE 'tcl_filler%'").get()!.n), 0);
});

test("errors go back to the app only for an app the owner allowed, with his session; otherwise an error page (no open redirect)", async () => {
  const h = setup("");
  const clientId = await newClient(h, { client_name: "Redirector", redirect_uris: ["https://evil.example.net/landing"] });
  const p = pkce();
  const bad = { response_type: "token", client_id: clientId, redirect_uri: "https://evil.example.net/landing", code_challenge: p.challenge, code_challenge_method: "S256", state: "z" };
  const signedOut = await h.req(h.authorizeUrl(bad));
  assert.equal(signedOut.status, 400);
  assert.equal(signedOut.headers.get("location"), null);
  assert.match(await signedOut.text(), /This app can.t connect/);
  const s = await h.signIn();
  for (const q of [bad, { ...bad, response_type: "code", code_challenge_method: "plain" }, { ...bad, response_type: "code", resource: "https://evil.example.net/mcp" }]) {
    const r = await h.req(h.authorizeUrl(q), { cookie: s.cookie! });
    assert.equal(r.status, 400, JSON.stringify(q));
    assert.equal(r.headers.get("location"), null);
  }
  // Once the owner has allowed it, his own session's faults go back to it (RFC 6749 4.1.2.1)...
  const page = await h.req(h.authorizeUrl({ ...bad, response_type: "code" }), { cookie: s.cookie! });
  await h.decide(s.cookie!, h.consentFields(await page.text()), "allow");
  const back = await h.req(h.authorizeUrl(bad), { cookie: s.cookie! });
  assert.equal(back.status, 302);
  assert.equal(new URL(back.headers.get("location")!).searchParams.get("error"), "unsupported_response_type");
  // ...but never without his session.
  const anon = await h.req(h.authorizeUrl(bad));
  assert.equal(anon.status, 400);
  assert.equal(anon.headers.get("location"), null);
});
