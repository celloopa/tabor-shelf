// OAuth 2.1 for cloud agents (spec part 16, APP-109), per the MCP authorization spec (2026-07-28): a connector form
// (claude.ai, ChatGPT, Gemini's app) is given the shelf's /mcp address, finds this server from the 401, and the owner
// presses Allow on the shelf's own consent page. Bearer keys keep working unchanged beside it.
//   GET  <base>/.well-known/oauth-protected-resource[/mcp]   protected resource metadata (RFC 9728)
//   GET  /.well-known/oauth-authorization-server<base>       authorization server metadata (RFC 8414), at the root
//   GET  /.well-known/oauth-protected-resource<base>[/mcp]   the same metadata at the root, path inserted (base set only)
//   GET  <base>/.well-known/oauth-authorization-server       the same server metadata under the base (base set only)
//   POST <base>/register      open registration of a public client (RFC 7591); DCR is deprecated, CIMD is preferred
//   GET  <base>/authorize     the consent page, behind the owner's page sign-in; POST answers Allow or Deny (CSRF)
//   POST <base>/token         authorization_code with PKCE S256, and refresh_token with rotation
//   GET  <base>/apps, POST <base>/apps/revoke   the owner's connected apps, and Disconnect
// A client_id that is an https URL is a client ID metadata document (CIMD), fetched through the enrichment guard
// (client-meta.ts) and only cached in memory until the owner allows it. Codes live 60 s and work once; access tokens an
// hour; refresh tokens 30 days, each used once; a token reaches only its own granted scope. Every code and token is
// stored as its SHA-256 (store.ts). The open routes' limits are per caller address (rate.ts callerOf), never one count
// a stranger can use up for everyone; the token endpoint counts only refusals. A fault in an authorize request goes back
// to the app only for an app the owner allowed before and only with his session: otherwise it is a page, so the open
// route is no redirector for a self-registered address. The `resource` (RFC 8707) must be this shelf's /mcp, and a token
// works only there. Under a base path the root metadata paths sit outside it: the proxy must route them here (docs).
// Logs never hold a token, a code, a key or a client's name.
import { createHash } from "node:crypto";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { getCookie } from "hono/cookie";
import type { FetchDeps } from "../../enrich/fetch-meta.ts";
import type { Actor, Shelf } from "../../store/index.ts";
import { COOKIE, cspWith, type Page } from "../page/index.ts";
import { callerOf, RateLimit } from "../rate.ts";
import { cleanName, DocumentError, fetchDocument, isDocumentId, redirectList, redirectMatches } from "./client-meta.ts";
import { appsContent, bouncePage, consentPage, oauthErrorPage, type AppView } from "./render.ts";
import { DOCUMENT_TTL_MS, OAuthStore, SCOPES, UNUSED_CLIENTS_MAX, type Client } from "./store.ts";

/** Registrations a minute per caller address. */
const REGISTER_PER_MINUTE = 20;
/** Refused token requests a minute per caller address; past it, that address gets 429 until the minute is over. */
const TOKEN_FAILS_PER_MINUTE = 30;
/** Metadata document fetches a minute per caller address: /authorize is open, so it can't be made a fetcher for anyone. */
const DOCUMENTS_PER_MINUTE = 30;
/** Metadata documents of clients no one has allowed, cached in memory (never in the database) for DOCUMENT_TTL_MS. */
const DOCUMENTS_CACHED = 100;
const BODY_MAX = 16 * 1024;
const PARAMS = ["client_id", "redirect_uri", "response_type", "code_challenge", "code_challenge_method", "state", "scope", "resource"] as const;
type Params = Partial<Record<(typeof PARAMS)[number], string>>;

export interface OAuthDeps {
  shelf: Shelf;
  page: Page;
  basePath: string;
  publicUrl?: string | undefined;
  now: () => number;
  log: (line: Record<string, unknown>) => void;
  /** The metadata document fetch's network (tests); the enrichment guard applies either way. */
  documentFetch?: FetchDeps | undefined;
}

export interface OAuth {
  routes: Hono;
  store: OAuthStore;
  /** True for a token this server issued (by its shape); a shelf key is not one. */
  isToken: (token: string) => boolean;
  /** The actor for an access token at this shelf's /mcp, or why not. */
  authenticate: (c: Context, token: string) => Actor | string;
  /** Sets the 401's WWW-Authenticate: where the metadata is, the scopes, and the token's fault when there was one. */
  challenge: (c: Context, fault?: string) => void;
}

type Checked =
  | { page: string }
  | { redirect: string }
  | { client: Client; redirectUri: string; scope: string[]; resource: string; challenge: string; state: string | undefined; params: Record<string, string> };

export function createOAuth(deps: OAuthDeps): OAuth {
  const { shelf, page, now, log } = deps;
  const base = deps.basePath;
  const store = new OAuthStore(shelf, now);
  const routes = new Hono();
  const at = () => new Date(now()).toISOString();
  const note = (op: string, ok: boolean, extra: Record<string, unknown> = {}) => log({ kind: "shelf_oauth", op, ok, ...extra, at: at() });
  /** The shelf's public address with the base path: the issuer. TABOR_PUBLIC_URL when set, else this request's origin. */
  const issuer = (c: Context) => deps.publicUrl?.trim().replace(/\/+$/, "") || `${new URL(c.req.url).origin}${base}`;
  const resourceOf = (c: Context) => `${issuer(c)}/mcp`;
  const registerLimit = new RateLimit(REGISTER_PER_MINUTE, now);
  const tokenFails = new RateLimit(TOKEN_FAILS_PER_MINUTE, now);
  const documentLimit = new RateLimit(DOCUMENTS_PER_MINUTE, now);
  const documents = new Map<string, Client>();
  const limit = bodyLimit({ maxSize: BODY_MAX, onError: (c) => oauthError(c, "invalid_request", "requests are at most 16 KB", 413) });

  const oauthError = (c: Context, error: string, description: string, status: 400 | 401 | 413 | 429 | 503 = 400) => {
    c.header("cache-control", "no-store");
    return c.json({ error, error_description: description }, status);
  };

  // ---------------------------------------------------------------- metadata, with CORS for browser-based clients

  const cors = async (c: Context, next: () => Promise<void>) => {
    c.header("access-control-allow-origin", "*");
    c.header("access-control-allow-headers", "content-type, authorization, mcp-protocol-version");
    c.header("access-control-allow-methods", "GET, POST, OPTIONS");
    if (c.req.method === "OPTIONS") return c.body(null, 204);
    await next();
  };
  const prmPaths = [`${base}/.well-known/oauth-protected-resource/mcp`, `${base}/.well-known/oauth-protected-resource`];
  if (base) prmPaths.push(`/.well-known/oauth-protected-resource${base}/mcp`, `/.well-known/oauth-protected-resource${base}`);
  const asPaths = [`/.well-known/oauth-authorization-server${base}`];
  if (base) asPaths.push(`${base}/.well-known/oauth-authorization-server`);
  for (const p of [...prmPaths, ...asPaths, `${base}/register`, `${base}/token`]) routes.use(p, cors);

  const prm = (c: Context) => c.json({
    resource: resourceOf(c),
    authorization_servers: [issuer(c)],
    scopes_supported: [...SCOPES],
    bearer_methods_supported: ["header"],
    resource_name: "Tabor shelf",
  });
  for (const p of prmPaths) routes.get(p, prm);

  // offline_access is listed here and not in the resource's scopes: the MCP spec asks resources not to advertise it,
  // and claude.ai and ChatGPT read it from the server's metadata before they keep a refresh token. Refresh tokens are
  // issued either way.
  const asMeta = (c: Context) => {
    const iss = issuer(c);
    return c.json({
      issuer: iss,
      authorization_endpoint: `${iss}/authorize`,
      token_endpoint: `${iss}/token`,
      registration_endpoint: `${iss}/register`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: [...SCOPES, "offline_access"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
  };
  for (const p of asPaths) routes.get(p, asMeta);

  // ---------------------------------------------------------------- registration (RFC 7591), public clients only

  routes.post(`${base}/register`, limit, async (c) => {
    if (!registerLimit.take(callerOf(c))) {
      c.header("retry-after", "60");
      note("register", false, { reason: "rate" });
      return oauthError(c, "temporarily_unavailable", "too many registrations a minute", 429);
    }
    let body: Record<string, unknown>;
    try {
      const b = JSON.parse(await c.req.text()) as unknown;
      if (!b || typeof b !== "object" || Array.isArray(b)) throw new Error("not an object");
      body = b as Record<string, unknown>;
    } catch {
      return oauthError(c, "invalid_client_metadata", "send the client's metadata as a JSON object");
    }
    const redirectUris = redirectList(body.redirect_uris);
    if (!redirectUris) return oauthError(c, "invalid_redirect_uri", "redirect_uris: 1 to 10 https URLs, or http on 127.0.0.1, localhost or [::1]");
    const grants = body.grant_types ?? ["authorization_code"];
    if (!Array.isArray(grants) || !grants.every((g) => g === "authorization_code" || g === "refresh_token")) {
      return oauthError(c, "invalid_client_metadata", "grant_types: authorization_code and refresh_token only");
    }
    const types = body.response_types ?? ["code"];
    if (!Array.isArray(types) || !types.every((t) => t === "code")) return oauthError(c, "invalid_client_metadata", "response_types: code only");
    if (store.unusedClients() >= UNUSED_CLIENTS_MAX) {
      note("register", false, { reason: "full" });
      return oauthError(c, "temporarily_unavailable", "too many apps are waiting to be allowed; an app no one allows is forgotten after a day; try again tomorrow", 503);
    }
    const client = store.register({ name: cleanName(body.client_name, "An unnamed app"), redirectUris });
    note("register", true);
    c.header("cache-control", "no-store");
    // Every client here is public: whatever auth method it asked for, it gets none (RFC 7591 lets the server choose).
    return c.json({
      client_id: client.clientId,
      client_id_issued_at: Math.floor(client.createdAt / 1000),
      client_name: client.name,
      redirect_uris: client.redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }, 201);
  });

  // ---------------------------------------------------------------- the consent page

  /** The client for a client_id: a registered one, or a metadata document, fetched when not fresh. An allowed
   *  document client is kept in the database; one no one allowed only in a small in-memory cache, so strangers opening
   *  the consent route fill nothing that lasts. */
  const clientFor = async (c: Context, clientId: string): Promise<Client | null> => {
    if (!isDocumentId(clientId)) return clientId.startsWith("tcl_") ? store.client(clientId) : null;
    const kept = store.client(clientId);
    const cached = kept?.via === "document" ? kept : documents.get(clientId);
    if (cached?.fetchedAt != null && now() - cached.fetchedAt < DOCUMENT_TTL_MS) return cached;
    if (!documentLimit.take(callerOf(c))) throw new DocumentError("the shelf is checking too many apps this minute; try again in a minute");
    const doc = await fetchDocument(clientId, deps.documentFetch);
    if (kept?.via === "document") return store.saveDocument({ clientId, ...doc });
    documents.delete(clientId);
    if (documents.size >= DOCUMENTS_CACHED) documents.delete(documents.keys().next().value!);
    const fresh: Client = { clientId, via: "document", ...doc, createdAt: now(), fetchedAt: now(), keyName: null };
    documents.set(clientId, fresh);
    return fresh;
  };

  /** The authorize request, checked. A fault before the redirect URI is trusted is shown on a page, never redirected.
   *  After it, the fault goes back to the app (RFC 6749 4.1.2.1, with the issuer, RFC 9207) only when the owner's
   *  session is present and he has allowed this app before; otherwise it is shown on a page too, so a stranger's
   *  self-registered address is never a redirect target. */
  const checkAuthorize = async (c: Context, q: Params, owner: boolean): Promise<Checked> => {
    if (!q.client_id) return { page: "The app didn't say who it is (no client_id)." };
    let client: Client | null;
    try {
      client = await clientFor(c, q.client_id);
    } catch (e) {
      return { page: e instanceof DocumentError ? `Couldn't check the app: ${e.message}.` : "Couldn't check the app." };
    }
    if (!client) return { page: "The shelf doesn't know this app. Remove it in the app and add the shelf again." };
    const redirectUri = q.redirect_uri ?? (client.redirectUris.length === 1 ? client.redirectUris[0]! : "");
    if (!redirectMatches(client.redirectUris, redirectUri)) return { page: "The app asked to come back to an address it didn't register." };
    const known = owner && client.keyName !== null;
    const fault = (error: string, description: string): Checked => {
      if (!known) return { page: `The app's request can't be used: ${description}.` };
      const back = new URL(redirectUri);
      back.searchParams.set("error", error);
      back.searchParams.set("error_description", description);
      if (q.state !== undefined) back.searchParams.set("state", q.state);
      back.searchParams.set("iss", issuer(c));
      return { redirect: back.href };
    };
    if (q.response_type !== "code") return fault("unsupported_response_type", "response_type must be code");
    if (q.code_challenge_method !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(q.code_challenge ?? "")) return fault("invalid_request", "PKCE with S256 is required");
    const resource = resourceOf(c);
    if (q.resource !== undefined && q.resource.replace(/\/+$/, "") !== resource) return fault("invalid_target", `resource must be ${resource}`);
    const asked = (q.scope ?? "").split(" ").filter((s) => (SCOPES as readonly string[]).includes(s));
    const scope = asked.length ? [...SCOPES].filter((s) => asked.includes(s)) : [...SCOPES];
    const params: Record<string, string> = {};
    for (const k of PARAMS) if (q[k] !== undefined) params[k] = q[k]!;
    params.redirect_uri = redirectUri;
    return { client, redirectUri, scope, resource, challenge: q.code_challenge!, state: q.state, params };
  };

  const pick = (get: (k: string) => unknown): Params => {
    const q: Params = {};
    for (const k of PARAMS) {
      const v = get(k);
      if (typeof v === "string") q[k] = v;
    }
    return q;
  };
  const errorPage = (c: Context, message: string) => {
    page.headers(c);
    note("authorize", false, { reason: "page" });
    return c.html(oauthErrorPage(base, message), 400);
  };

  routes.get(`${base}/authorize`, async (c) => {
    const s = page.sessions.get(getCookie(c, COOKIE));
    const r = await checkAuthorize(c, pick((k) => c.req.query(k)), !!s);
    if ("page" in r) return errorPage(c, r.page);
    if ("redirect" in r) return c.redirect(r.redirect, 302);
    if (!s) {
      const here = new URL(c.req.url);
      const path = `${here.pathname}${here.search}`;
      // Opened from the app's site, the SameSite=Strict cookie stays home: one same-site hop brings it.
      if (c.req.header("sec-fetch-site") === "cross-site") {
        page.headers(c);
        return c.html(bouncePage(path));
      }
      return c.redirect(`${base}/signin?next=${encodeURIComponent(path)}`, 303);
    }
    // form-action must also allow the app's address: browsers check the redirect after a form post against it.
    page.headers(c, cspWith().replace("form-action 'self'", `form-action 'self' ${new URL(r.redirectUri).origin}`));
    return c.html(consentPage({
      base, csrf: s.csrf, name: r.client.name, handle: store.handleFor(r.client), documentHost: r.client.via === "document" ? new URL(r.client.clientId).host : null,
      redirectUri: r.redirectUri, scope: r.scope, params: r.params,
    }));
  });

  routes.post(`${base}/authorize`, limit, async (c) => {
    const g = await page.guard(c);
    if (g instanceof Response) {
      note("authorize", false, { reason: `owner-${g.status}` });
      return g;
    }
    const r = await checkAuthorize(c, pick((k) => g.fields[k]), true);
    if ("page" in r) return errorPage(c, r.page);
    if ("redirect" in r) return c.redirect(r.redirect, 303);
    const back = new URL(r.redirectUri);
    if (g.fields.decision !== "allow") {
      back.searchParams.set("error", "access_denied");
      back.searchParams.set("error_description", "the owner said no");
    } else {
      const keyName = store.allow(r.client, r.scope);
      back.searchParams.set("code", store.issueCode({ clientId: r.client.clientId, keyName, scope: r.scope, resource: r.resource, redirectUri: r.redirectUri, challenge: r.challenge }));
      note("allow", true, { key: keyName });
    }
    if (r.state !== undefined) back.searchParams.set("state", r.state);
    back.searchParams.set("iss", issuer(c));
    if (g.fields.decision !== "allow") note("deny", true);
    return c.redirect(back.href, 303);
  });

  // ---------------------------------------------------------------- tokens

  const readForm = async (c: Context): Promise<Record<string, string>> => {
    const type = c.req.header("content-type") ?? "";
    const raw: Record<string, unknown> = type.startsWith("application/json") ? JSON.parse(await c.req.text()) as Record<string, unknown> : await c.req.parseBody();
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw ?? {})) if (typeof v === "string") out[k] = v;
    return out;
  };
  const verifierMatches = (verifier: string | undefined, challenge: string) =>
    !!verifier && /^[A-Za-z0-9._~-]{43,128}$/.test(verifier) && createHash("sha256").update(verifier).digest("base64url") === challenge;

  routes.post(`${base}/token`, limit, async (c) => {
    c.header("cache-control", "no-store");
    c.header("pragma", "no-cache");
    // Only refusals count, per caller address: a stranger's junk holds back the stranger, never an app's refresh.
    const caller = callerOf(c);
    if (tokenFails.full(caller)) {
      c.header("retry-after", "60");
      return oauthError(c, "temporarily_unavailable", "too many refused token requests a minute", 429);
    }
    let f: Record<string, string>;
    try {
      f = await readForm(c);
    } catch {
      tokenFails.take(caller);
      return oauthError(c, "invalid_request", "send a form (application/x-www-form-urlencoded)");
    }
    const refuse = (error: string, description: string, status: 400 | 401 = 400) => {
      tokenFails.take(caller);
      note("token", false, { reason: error, grant: f.grant_type === "authorization_code" || f.grant_type === "refresh_token" ? f.grant_type : "other" });
      return oauthError(c, error, description, status);
    };
    const client = f.client_id ? store.client(f.client_id) : null;
    if (!client) return refuse("invalid_client", "unknown client_id", 401);
    if (client.via === "document" && (f.client_secret !== undefined || /^basic\s/i.test(c.req.header("authorization") ?? ""))) {
      return refuse("invalid_client", "this app is public: send no client secret", 401);
    }
    const resource = resourceOf(c);
    if (f.resource !== undefined && f.resource.replace(/\/+$/, "") !== resource) return refuse("invalid_target", `resource must be ${resource}`);
    let grant: ReturnType<OAuthStore["takeRefresh"]>;
    if (f.grant_type === "authorization_code") {
      const g = store.takeCode(f.code ?? "");
      if (!g || g.clientId !== client.clientId) return refuse("invalid_grant", "the code is unknown, used, expired, or another app's");
      if (f.redirect_uri !== undefined && f.redirect_uri !== g.redirectUri) return refuse("invalid_grant", "redirect_uri isn't the one the code was issued to");
      if (!verifierMatches(f.code_verifier, g.challenge)) return refuse("invalid_grant", "the PKCE code_verifier doesn't match");
      grant = g;
    } else if (f.grant_type === "refresh_token") {
      const g = store.takeRefresh(f.refresh_token ?? "");
      if (!g || g.clientId !== client.clientId) return refuse("invalid_grant", "the refresh token is unknown, used, expired, or another app's");
      const asked = (f.scope ?? "").split(" ").filter((s) => s && s !== "offline_access");
      if (!asked.every((s) => g.scope.includes(s))) return refuse("invalid_scope", "a refresh can't widen the scope");
      // A narrower scope asked for is the new grant's, and its refresh token's (RFC 6749 section 6).
      grant = asked.length ? { ...g, scope: g.scope.filter((s) => asked.includes(s)) } : g;
    } else {
      return refuse("unsupported_grant_type", "authorization_code or refresh_token");
    }
    if (grant.resource !== resource) return refuse("invalid_grant", "the grant is for another address of the shelf");
    if (!shelf.actorFor(grant.keyName)) return refuse("invalid_grant", "the owner disconnected this app");
    note("token", true, { grant: f.grant_type, key: grant.keyName });
    return c.json(store.issueTokens(grant));
  });

  // ---------------------------------------------------------------- the owner's connected apps

  routes.get(`${base}/apps`, (c) => {
    const s = page.sessions.get(getCookie(c, COOKIE));
    if (!s) return c.redirect(`${base}/signin?next=${encodeURIComponent(`${base}/apps`)}`, 303);
    const apps = store.apps();
    const views: AppView[] = shelf.keyUsage(s.actor).filter((k) => apps.has(k.name)).map((k) => {
      const a = apps.get(k.name)!;
      return {
        keyName: k.name, handle: k.handle, name: a.name, documentHost: a.via === "document" ? new URL(a.clientId).host : null,
        redirectHosts: [...new Set(a.redirectUris.map((u) => new URL(u).host))], createdAt: k.createdAt, lastUsedAt: k.lastUsedAt, revoked: k.revoked,
      };
    }).reverse();
    page.headers(c);
    return c.html(page.workspace(c, s, {
      title: "Connected apps · Tabor shelf",
      body: appsContent({ base, csrf: s.csrf, now: now(), apps: views }),
      current: "none",
      railActive: "apps",
      bodyClass: "page-shelf page-apps",
    }));
  });

  routes.post(`${base}/apps/revoke`, limit, async (c) => {
    const g = await page.guard(c);
    if (g instanceof Response) return g;
    const key = typeof g.fields.key === "string" ? g.fields.key : "";
    if (!store.apps().has(key)) return c.json({ error: { code: "not-found", message: "no connected app with that key" } }, 404);
    const revoked = shelf.revokeKeyAs(g.s.actor, key);
    note("revoke", true, { key });
    return g.json ? c.json({ key, revoked }) : c.redirect(`${base}/apps`, 303);
  });

  return {
    routes,
    store,
    isToken: (token) => /^tat_/.test(token),
    authenticate: (c, token) => store.authenticate(token, resourceOf(c)),
    challenge: (c, fault) => {
      const iss = issuer(c);
      c.header("www-authenticate", `Bearer realm="tabor-shelf", resource_metadata="${iss}/.well-known/oauth-protected-resource/mcp", scope="${SCOPES.join(" ")}"${fault ? `, error="invalid_token", error_description="${fault}"` : ""}`);
    },
  };
}
