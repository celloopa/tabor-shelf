// A client's own words, checked (spec part 16, APP-109): redirect URIs, names, and a client ID metadata document (CIMD,
// draft-ietf-oauth-client-id-metadata-document). Fetching a document is an outbound request, so it goes through the
// enrichment fetch's guard (src/enrich/fetch-meta.ts: http(s) on 80 or 443 only, no login, no internal name, no private,
// loopback, link-local or reserved address after DNS), with no redirect followed, a 5 KB cap and a 5 s deadline.
// Nothing fetched is ever followed as an instruction: a name is cleaned to one plain line and shown escaped.
import { boundedGet, type FetchDeps } from "../../enrich/fetch-meta.ts";

const NAME_MAX = 80;
const REDIRECTS_MAX = 10;
const URI_MAX = 2000;
const DOCUMENT_BYTES = 5 * 1024;
const DOCUMENT_TIMEOUT_MS = 5_000;
const CONTROLS = /[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁩﻿]/g;

const loopbackHost = (h: string) => h === "127.0.0.1" || h === "localhost" || h === "[::1]";

/** A redirect URI a public client may register: https anywhere, or http on loopback (RFC 8252, any port); no fragment
 *  and no login. */
function okRedirect(v: unknown): v is string {
  if (typeof v !== "string" || v.length > URI_MAX) return false;
  try {
    const u = new URL(v);
    if (u.hash || u.username || u.password || v.includes("#")) return false;
    return u.protocol === "https:" || (u.protocol === "http:" && loopbackHost(u.hostname));
  } catch {
    return false;
  }
}

/** Exact match, except that a loopback redirect may change its port (RFC 8252 section 7.3). */
export function redirectMatches(registered: readonly string[], asked: string): boolean {
  return registered.some((r) => {
    if (r === asked) return true;
    try {
      const a = new URL(r);
      const b = new URL(asked);
      return a.protocol === "http:" && loopbackHost(a.hostname) && a.protocol === b.protocol && a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search;
    } catch {
      return false;
    }
  });
}

/** A client's name as one plain line: control and direction characters dropped, spaces folded, at most 80 characters. */
export function cleanName(v: unknown, fallback: string): string {
  if (typeof v !== "string") return fallback;
  const s = v.replace(CONTROLS, " ").replace(/\s+/g, " ").trim().slice(0, NAME_MAX).trim();
  return s || fallback;
}

/** A list of 1 to 10 good redirect URIs, or null. */
export function redirectList(v: unknown): string[] | null {
  return Array.isArray(v) && v.length >= 1 && v.length <= REDIRECTS_MAX && v.every(okRedirect) ? [...new Set(v)] : null;
}

/** Whether a client_id is a metadata document URL by the draft's rules: https, a path other than /, no login, no
 *  fragment, no query, no dot segments. */
export function isDocumentId(v: string): boolean {
  if (v.length > URI_MAX || !v.startsWith("https://")) return false;
  try {
    const u = new URL(v);
    if (u.username || u.password || u.hash || u.search || v.includes("#") || v.includes("?")) return false;
    if (u.pathname === "/" || /(^|\/)\.{1,2}(\/|$)/.test(v.slice(u.origin.length))) return false;
    return u.href === v;
  } catch {
    return false;
  }
}

export class DocumentError extends Error {}

/** Fetches and checks a client's metadata document. Throws DocumentError with a plain reason. */
export async function fetchDocument(clientId: string, deps: FetchDeps = {}): Promise<{ name: string; redirectUris: string[] }> {
  let body: string;
  try {
    const got = await boundedGet(clientId, { ...deps, accept: "application/json", cap: DOCUMENT_BYTES + 1, maxRedirects: 0, timeoutMs: deps.timeoutMs ?? DOCUMENT_TIMEOUT_MS });
    if (got.capped) throw new DocumentError("the client's metadata document is over 5 KB");
    body = got.body;
  } catch (e) {
    if (e instanceof DocumentError) throw e;
    throw new DocumentError("the client's metadata document couldn't be fetched");
  }
  let doc: Record<string, unknown>;
  try {
    const parsed = JSON.parse(body) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    doc = parsed as Record<string, unknown>;
  } catch {
    throw new DocumentError("the client's metadata document isn't JSON");
  }
  if (doc.client_id !== clientId) throw new DocumentError("the client's metadata document names another client_id");
  if ("client_secret" in doc || "client_secret_expires_at" in doc) throw new DocumentError("the client's metadata document carries a secret");
  const method = doc.token_endpoint_auth_method;
  if (method !== undefined && method !== "none") throw new DocumentError("this shelf takes public clients only (token_endpoint_auth_method none)");
  const redirectUris = redirectList(doc.redirect_uris);
  if (!redirectUris) throw new DocumentError("the client's metadata document needs 1 to 10 https or loopback redirect_uris");
  return { name: cleanName(doc.client_name, new URL(clientId).hostname), redirectUris };
}
