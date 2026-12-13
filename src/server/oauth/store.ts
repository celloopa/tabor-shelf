// OAuth 2.1 state in the shelf's database (spec part 16, APP-109; tables from the store's migration 12). Clients,
// one-use codes, and access and refresh tokens. A code or token is kept only as its SHA-256, never the value. An allowed
// client is an ordinary agent key (keys table, shelf:read and shelf:write at most), minted at the owner's Allow; its
// key value is thrown away at once, so the client reaches the shelf only with tokens, each held to its own granted scope
// (the key's scopes within the token's), and the store's own rules (an agent's save is a suggestion, owner tools are the
// owner's) hold as for any key. A metadata document's client is kept here only from the owner's Allow. Revoking that key (the page, `shelf
// keys revoke`, `tabor keys revoke`) deletes its tokens and codes in the store's revokeKey.
import { createHash, randomBytes } from "node:crypto";
import type { Actor, Shelf } from "../../store/index.ts";

export const SCOPES = ["shelf:read", "shelf:write"] as const;
const CODE_MS = 60_000;
const ACCESS_MS = 3_600_000;
const REFRESH_MS = 30 * 86_400_000;
/** A registered client no one allowed is forgotten after this long (registration's refusal at the cap says so). */
const UNUSED_CLIENT_MS = 86_400_000;
/** At most this many registered clients no one has allowed yet; registration refuses past it. */
export const UNUSED_CLIENTS_MAX = 200;
/** A metadata document is fetched again after this long. */
export const DOCUMENT_TTL_MS = 3_600_000;

export interface Client {
  clientId: string;
  via: "registration" | "document";
  name: string;
  redirectUris: string[];
  createdAt: number;
  fetchedAt: number | null;
  keyName: string | null;
}

export interface Grant {
  clientId: string;
  keyName: string;
  scope: string[];
  resource: string;
}

export interface TokenSet {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
}

const sha = (v: string) => createHash("sha256").update(v).digest("hex");
const secret = (prefix: string) => `${prefix}_${randomBytes(32).toString("base64url")}`;
const TOKEN = /^t(at|ac|rt)_[A-Za-z0-9_-]{43}$/;
type Row = Record<string, unknown>;

/** An app key's handle: app-, the client's name as a slug, and `id` (from its client_id), at most 32 characters. The
 *  prefix keeps a client off every other handle (the owner's); the id keeps two same-named apps apart. */
export function appHandle(name: string, id: string): string {
  const room = 32 - "app-".length - 1 - id.length;
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, room).replace(/-+$/, "");
  return `app-${slug || "agent"}-${id}`;
}

const toClient = (r: Row): Client => ({
  clientId: r.client_id as string,
  via: r.via as Client["via"],
  name: r.name as string,
  redirectUris: JSON.parse(r.redirect_uris as string) as string[],
  createdAt: Number(r.created_at),
  fetchedAt: r.fetched_at === null ? null : Number(r.fetched_at),
  keyName: (r.key_name as string | null) ?? null,
});

export class OAuthStore {
  private readonly shelf: Shelf;
  private readonly now: () => number;
  constructor(shelf: Shelf, now: () => number) {
    this.shelf = shelf;
    this.now = now;
  }

  private get db() {
    return this.shelf.db;
  }

  client(clientId: string): Client | null {
    const r = this.db.prepare("SELECT * FROM oauth_clients WHERE client_id = ?").get(clientId) as Row | undefined;
    return r ? toClient(r) : null;
  }

  /** Registered clients no one has allowed yet, for the registration cap. */
  unusedClients(): number {
    this.sweep();
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM oauth_clients WHERE key_name IS NULL AND via = 'registration'").get() as Row).n);
  }

  register(input: { name: string; redirectUris: string[] }): Client {
    const clientId = `tcl_${randomBytes(16).toString("base64url")}`;
    this.db.prepare("INSERT INTO oauth_clients (client_id, via, name, redirect_uris, created_at) VALUES (?, 'registration', ?, ?, ?)")
      .run(clientId, input.name, JSON.stringify(input.redirectUris), this.now());
    return this.client(clientId)!;
  }

  /** Keeps a metadata document's client (its URL is its id) as fetched at `fetchedAt`. Called for a client the owner
   *  allowed (from allow, or a later fetch); a document no one allowed is only cached in memory (index.ts). */
  saveDocument(input: { clientId: string; name: string; redirectUris: string[]; fetchedAt?: number | null }): Client {
    const t = this.now();
    this.db.prepare(`INSERT INTO oauth_clients (client_id, via, name, redirect_uris, created_at, fetched_at) VALUES (?, 'document', ?, ?, ?, ?)
      ON CONFLICT (client_id) DO UPDATE SET name = excluded.name, redirect_uris = excluded.redirect_uris, fetched_at = excluded.fetched_at`)
      .run(input.clientId, input.name, JSON.stringify(input.redirectUris), t, input.fetchedAt ?? t);
    return this.client(input.clientId)!;
  }

  /** The handle a client's key saves under, shown on the consent page: its last key's (revoked or not), so it stays the
   *  same across Allows; for a client never allowed, appHandle with the first 6 hex of its client_id's SHA-256, longer
   *  when another key already holds that handle (two apps never share one, whatever their names). */
  handleFor(client: Client): string {
    const own = client.keyName ? this.db.prepare("SELECT handle FROM keys WHERE name = ?").get(client.keyName) as Row | undefined : undefined;
    if (own) return own.handle as string;
    const id = sha(client.clientId);
    for (const n of [6, 10, 16]) {
      const handle = appHandle(client.name, id.slice(0, n));
      if (!this.db.prepare("SELECT 1 FROM keys WHERE handle = ?").get(handle)) return handle;
    }
    throw new Error("no free app handle");
  }

  /** The owner's Allow: the client's live agent key (a new one when it has none, or when it now asks for scopes its key
   *  lacks; the old key is then revoked). A metadata document's client is kept from here on. */
  allow(client: Client, scope: string[]): string {
    if (client.via === "document") client = this.saveDocument(client);
    const live = client.keyName ? this.shelf.actorFor(client.keyName) : null;
    if (live && scope.every((s) => live.scopes.includes(s))) return live.keyName;
    if (live) this.shelf.revokeKey(live.keyName);
    const handle = this.handleFor(client);
    const keyName = `app-${randomBytes(6).toString("hex")}`;
    // The key's value is never kept or shown: the app reaches the shelf only with its OAuth tokens.
    this.shelf.mintKey({ name: keyName, handle, scopes: [...scope] });
    this.db.prepare("UPDATE oauth_clients SET key_name = ? WHERE client_id = ?").run(keyName, client.clientId);
    return keyName;
  }

  issueCode(g: Grant & { redirectUri: string; challenge: string }): string {
    const code = secret("tac");
    this.db.prepare("INSERT INTO oauth_codes (hash, client_id, key_name, redirect_uri, challenge, scope, resource, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(sha(code), g.clientId, g.keyName, g.redirectUri, g.challenge, g.scope.join(" "), g.resource, this.now() + CODE_MS);
    return code;
  }

  /** A code, used up by this call. A code seen a second time ends every token issued from it and answers null. */
  takeCode(code: string): (Grant & { redirectUri: string; challenge: string; family: string }) | null {
    if (!TOKEN.test(code)) return null;
    const hash = sha(code);
    const r = this.db.prepare("SELECT * FROM oauth_codes WHERE hash = ?").get(hash) as Row | undefined;
    if (!r) return null;
    if (r.used_at !== null) {
      this.endFamily(hash);
      return null;
    }
    this.db.prepare("UPDATE oauth_codes SET used_at = ? WHERE hash = ?").run(this.now(), hash);
    if (Number(r.expires_at) <= this.now()) return null;
    return {
      clientId: r.client_id as string, keyName: r.key_name as string, scope: (r.scope as string).split(" "), resource: r.resource as string,
      redirectUri: r.redirect_uri as string, challenge: r.challenge as string, family: hash,
    };
  }

  /** A refresh token, used up by this call (rotation). One seen a second time ends its whole family and answers null. */
  takeRefresh(token: string): (Grant & { family: string }) | null {
    if (!TOKEN.test(token)) return null;
    const hash = sha(token);
    const r = this.db.prepare("SELECT * FROM oauth_tokens WHERE hash = ? AND kind = 'refresh'").get(hash) as Row | undefined;
    if (!r) return null;
    if (r.used_at !== null) {
      this.endFamily(r.family as string);
      return null;
    }
    this.db.prepare("UPDATE oauth_tokens SET used_at = ? WHERE hash = ?").run(this.now(), hash);
    if (Number(r.expires_at) <= this.now()) return null;
    return { clientId: r.client_id as string, keyName: r.key_name as string, scope: (r.scope as string).split(" "), resource: r.resource as string, family: r.family as string };
  }

  issueTokens(g: Grant & { family: string }): TokenSet {
    this.sweep();
    const access = secret("tat");
    const refresh = secret("trt");
    const t = this.now();
    const put = this.db.prepare("INSERT INTO oauth_tokens (hash, kind, family, client_id, key_name, scope, resource, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    put.run(sha(access), "access", g.family, g.clientId, g.keyName, g.scope.join(" "), g.resource, t + ACCESS_MS);
    put.run(sha(refresh), "refresh", g.family, g.clientId, g.keyName, g.scope.join(" "), g.resource, t + REFRESH_MS);
    return { access_token: access, token_type: "Bearer", expires_in: ACCESS_MS / 1000, refresh_token: refresh, scope: g.scope.join(" ") };
  }

  /** The actor for an access token presented at `resource`, or why not. The actor is the app's own key's, made by the
   *  store from its live row and held to the token's scope (a read-only grant on a key that can write reads only): a
   *  revoked app has none. */
  authenticate(token: string, resource: string): Actor | "unknown" | "expired" | "wrong-resource" {
    if (!TOKEN.test(token)) return "unknown";
    const r = this.db.prepare("SELECT key_name, scope, resource, expires_at FROM oauth_tokens WHERE hash = ? AND kind = 'access'").get(sha(token)) as Row | undefined;
    if (!r) return "unknown";
    if (Number(r.expires_at) <= this.now()) return "expired";
    if (r.resource !== resource) return "wrong-resource";
    return this.shelf.actorFor(r.key_name as string, (r.scope as string).split(" ")) ?? "unknown";
  }

  /** Allowed clients by key name, for the owner's list. */
  apps(): Map<string, Client> {
    const rows = this.db.prepare("SELECT * FROM oauth_clients WHERE key_name IS NOT NULL").all() as Row[];
    return new Map(rows.map((r) => [r.key_name as string, toClient(r)]));
  }

  private endFamily(family: string): void {
    this.db.prepare("DELETE FROM oauth_tokens WHERE family = ?").run(family);
  }

  /** Drops expired codes and tokens, and clients no one allowed within a day. */
  sweep(): void {
    const t = this.now();
    this.db.prepare("DELETE FROM oauth_codes WHERE expires_at <= ?").run(t - CODE_MS);
    this.db.prepare("DELETE FROM oauth_tokens WHERE expires_at <= ?").run(t);
    this.db.prepare("DELETE FROM oauth_clients WHERE key_name IS NULL AND created_at <= ?").run(t - UNUSED_CLIENT_MS);
  }
}
