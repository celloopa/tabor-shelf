// Shared database and key operations. The admin CLI needs no item, media or page validators.
import { DatabaseSync } from "node:sqlite";
import { migrate } from "./migrations.ts";
import { workerRules } from "./workers.ts";
import { aliases } from "./discovery.ts";
import { hashKey, newKey, sameHash, isValidScope, KEY_PATTERN, KEY_NAME_PATTERN } from "./keys.ts";

type Row = Record<string, unknown>;
export const HANDLE_PATTERN = /^[a-z][a-z0-9-]{1,31}$/;
const CLI = "(cli)";

export type ShelfErrorCode = "forbidden" | "not-found" | "invalid" | "invalid-url" | "denied-host" | "needs-resolve" | "no-embedder" | "conflict" | "too-big" | "rate-limited" | "files-off" | "unsupported-type" | "storage-full" | "file-storage";
export class ShelfError extends Error {
  readonly code: ShelfErrorCode;
  constructor(code: ShelfErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

/** Who is calling. Only authenticate() makes one; the store refuses any other object. */
export interface Actor {
  readonly keyName: string;
  readonly handle: string;
  readonly scopes: readonly string[];
}

interface KeyInfo {
  name: string;
  handle: string;
  scopes: string[];
  createdAt: string;
  revokedAt?: string;
}

export interface KeyStoreConfig {
  /** A file path, or ":memory:". Default env TABOR_DB. */
  path?: string;
  /** The owner's handle. Default "owner". */
  ownerHandle?: string;
  /** JSON object mapping each lookup name to one or more source IDs. */
  searchAliases?: string;
  workerRoles?: string;
  workerPolicy?: string;
  now?: () => Date;
}

export class KeyStore {
  readonly db: DatabaseSync;
  readonly workers: ReturnType<typeof workerRules>;
  readonly ownerHandle: string;
  protected readonly names: Map<string, string[]>;
  protected readonly now: () => Date;
  protected readonly actors = new WeakSet<Actor>();

  constructor(config: KeyStoreConfig = {}) {
    const env = process.env;
    this.workers = workerRules(config.workerRoles, config.workerPolicy);
    this.names = aliases(config.searchAliases ?? env.TABOR_SEARCH_ALIASES);
    this.db = new DatabaseSync(config.path ?? env.TABOR_DB ?? ":memory:");
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    this.now = config.now ?? (() => new Date());
    migrate(this.db, this.now);
    this.ownerHandle = config.ownerHandle ?? "owner";
  }

  close(): void {
    this.db.close();
  }

  // ---------------------------------------------------------------- keys

  /** Mints a key and returns it: the only time it exists outside the caller. Only its SHA-256 is stored. */
  mintKey(input: { name: string; handle: string; scopes: string[] }): string {
    if (!KEY_NAME_PATTERN.test(input.name)) throw new ShelfError("invalid", "key name: lowercase letters, digits and hyphens");
    if (!HANDLE_PATTERN.test(input.handle)) throw new ShelfError("invalid", "handle: 2 to 32 lowercase letters, digits or hyphens");
    const scopes = [...new Set(input.scopes)];
    if (scopes.length === 0 || !scopes.every(isValidScope)) throw new ShelfError("invalid", "scopes: shelf:read, shelf:write, shelf:owner, shelf:enrich, shelf:digest, shelf:curate, shelf:page or shelf:import:<source>");
    if (scopes.includes("shelf:owner") && input.handle !== this.ownerHandle) throw new ShelfError("invalid", "only the owner's handle may hold shelf:owner");
    if (this.db.prepare("SELECT 1 FROM keys WHERE name = ?").get(input.name)) throw new ShelfError("invalid", "a key with that name exists");
    const key = newKey();
    this.db.prepare("INSERT INTO keys (name, handle, hash, scopes, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(input.name, input.handle, hashKey(key), scopes.join(" "), this.iso());
    this.audit("keys.mint", CLI, null);
    return key;
  }

  /** Every key's name, handle, scopes and dates. Never a key or its hash. */
  listKeys(): KeyInfo[] {
    const rows = this.db.prepare("SELECT name, handle, scopes, created_at, revoked_at FROM keys ORDER BY created_at, name").all() as Row[];
    return rows.map((r) => ({
      name: r.name as string,
      handle: r.handle as string,
      scopes: (r.scopes as string).split(" "),
      createdAt: r.created_at as string,
      ...(r.revoked_at ? { revokedAt: r.revoked_at as string } : {}),
    }));
  }

  revokeKey(name: string): boolean {
    const done = this.revokeRow(name);
    this.audit("keys.revoke", CLI, null);
    return done;
  }

  protected revokeRow(name: string): boolean {
    const res = this.db.prepare("UPDATE keys SET revoked_at = ? WHERE name = ? AND revoked_at IS NULL").run(this.iso(), name);
    // A revoked key ends its page sessions at once (spec part 7), and a connected app's OAuth tokens and codes (part 16).
    this.db.prepare("DELETE FROM page_sessions WHERE key_name = ?").run(name);
    this.db.prepare("DELETE FROM oauth_tokens WHERE key_name = ?").run(name);
    this.db.prepare("DELETE FROM oauth_codes WHERE key_name = ?").run(name);
    return Number(res.changes) > 0;
  }

  /** The actor for a presented key, or null. Compares SHA-256 hashes in constant time against every live key. */
  authenticate(key: string): Actor | null {
    const presented = hashKey(typeof key === "string" ? key : "");
    const rows = this.db.prepare("SELECT name, handle, hash, scopes FROM keys WHERE revoked_at IS NULL").all() as Row[];
    let found: Row | undefined;
    for (const r of rows) if (sameHash(r.hash as string, presented) && !found) found = r;
    if (!found || !KEY_PATTERN.test(key)) return null;
    const actor: Actor = Object.freeze({ keyName: found.name as string, handle: found.handle as string, scopes: Object.freeze((found.scopes as string).split(" ")) });
    this.actors.add(actor);
    return actor;
  }

  protected audit(op: string, keyName: string, itemId: string | null, ok = true): void {
    this.db.prepare("INSERT INTO audit (at, op, key_name, item_id, ok) VALUES (?, ?, ?, ?, ?)").run(this.iso(), op, keyName, itemId, ok ? 1 : 0);
  }

  /** @internal Use the same clock for article timestamps and audit entries. */
  iso(): string {
    return this.now().toISOString();
  }
}
