// Numbered schema migrations. Each runs once, in order, inside a transaction, and is recorded in schema_migrations;
// running migrate() again is a no-op. Never edit a shipped migration: add the next number.
import type { DatabaseSync } from "node:sqlite";

interface Migration {
  version: number;
  name: string;
  sql: string;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: "shelf core: items, savers, tags, keys, access, audit, import runs, word index, vectors",
    sql: `
      CREATE TABLE items (
        seq INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL CHECK (kind IN ('link', 'idea')),
        state TEXT NOT NULL CHECK (state IN ('suggested', 'kept', 'tossed')),
        review_by TEXT,
        review_at TEXT,
        url TEXT,
        url_key TEXT UNIQUE,
        host TEXT,
        title TEXT,
        text TEXT,
        visibility TEXT NOT NULL DEFAULT 'shared' CHECK (visibility IN ('shared', 'private')),
        enrichment_state TEXT NOT NULL DEFAULT 'pending' CHECK (enrichment_state IN ('pending', 'done', 'failed')),
        enrichment_at TEXT,
        enrichment_model TEXT,
        enrichment_error TEXT,
        description TEXT,
        cls_type TEXT,
        cls_topics TEXT,
        cls_source TEXT,
        cls_why TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK ((kind = 'link' AND url IS NOT NULL AND url_key IS NOT NULL AND text IS NULL)
            OR (kind = 'idea' AND text IS NOT NULL AND url IS NULL AND url_key IS NULL)),
        CHECK (state <> 'tossed' OR review_by IS NOT NULL)
      );
      CREATE INDEX items_created ON items (created_at DESC, seq DESC);
      CREATE INDEX items_enrichment ON items (enrichment_state, seq);

      CREATE TABLE import_runs (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        key_name TEXT NOT NULL,
        started_at TEXT NOT NULL,
        rolled_back_at TEXT
      );

      -- One row per saver per item: the primary key is the dedupe of a handle saving twice.
      CREATE TABLE savers (
        seq INTEGER PRIMARY KEY,
        item_seq INTEGER NOT NULL REFERENCES items (seq) ON DELETE CASCADE,
        by TEXT NOT NULL,
        at TEXT NOT NULL,
        note TEXT,
        for_json TEXT NOT NULL DEFAULT '[]',
        via TEXT,
        source TEXT,
        import_run TEXT REFERENCES import_runs (id),
        UNIQUE (item_seq, by)
      );
      CREATE INDEX savers_by ON savers (by);
      CREATE INDEX savers_run ON savers (import_run);

      CREATE TABLE tags (
        seq INTEGER PRIMARY KEY,
        item_seq INTEGER NOT NULL REFERENCES items (seq) ON DELETE CASCADE,
        handle TEXT NOT NULL,
        by TEXT NOT NULL,
        at TEXT NOT NULL,
        note TEXT,
        import_run TEXT REFERENCES import_runs (id),
        UNIQUE (item_seq, handle)
      );
      CREATE INDEX tags_handle ON tags (handle);

      CREATE TABLE keys (
        name TEXT PRIMARY KEY,
        handle TEXT NOT NULL,
        hash TEXT NOT NULL UNIQUE,
        scopes TEXT NOT NULL,
        created_at TEXT NOT NULL,
        revoked_at TEXT
      );

      -- Who may read or write under a scope ('shelf' now, 'board:<id>' later). principal is 'key:<name>' or
      -- 'handle:<handle>'. A scope with no rows is open: every key reads it (and writes with a write scope).
      CREATE TABLE access (
        scope TEXT NOT NULL,
        principal TEXT NOT NULL,
        level TEXT NOT NULL CHECK (level IN ('read', 'write')),
        PRIMARY KEY (scope, principal)
      );

      -- One row per call: what, which key, which item, when. Never arguments or content.
      CREATE TABLE audit (
        seq INTEGER PRIMARY KEY,
        at TEXT NOT NULL,
        op TEXT NOT NULL,
        key_name TEXT NOT NULL,
        item_id TEXT,
        ok INTEGER NOT NULL DEFAULT 1
      );

      CREATE VIRTUAL TABLE items_fts USING fts5 (title, text, description, notes, topics, tokenize = 'unicode61 remove_diacritics 2');

      CREATE TABLE vectors (
        item_seq INTEGER NOT NULL REFERENCES items (seq) ON DELETE CASCADE,
        model TEXT NOT NULL,
        dims INTEGER NOT NULL,
        vec BLOB NOT NULL,
        PRIMARY KEY (item_seq, model)
      );
    `,
  },
  {
    version: 2,
    name: "enrichment retries that survive a restart: attempts and next try",
    sql: `
      ALTER TABLE items ADD COLUMN enrichment_attempts INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE items ADD COLUMN enrichment_next_at TEXT;
    `,
  },
  {
    version: 3,
    name: "boards and the janitor: immutable proposals, boards by approved generation, filings, board access, board events",
    sql: `
      -- A proposed board set. Immutable: only state (once, out of pending), decided_by, decided_at and generation are
      -- ever written after the insert, and the triggers below refuse anything else.
      CREATE TABLE proposals (
        seq INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        version INTEGER NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        created_by TEXT NOT NULL,
        key_name TEXT NOT NULL,
        note TEXT,
        state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'approved', 'rejected', 'superseded')),
        decided_by TEXT,
        decided_at TEXT,
        generation INTEGER
      );
      CREATE INDEX proposals_state ON proposals (state, seq);
      CREATE TRIGGER proposals_immutable BEFORE UPDATE OF id, version, created_at, created_by, key_name, note ON proposals
      BEGIN SELECT RAISE(ABORT, 'a proposal is immutable'); END;
      CREATE TRIGGER proposals_decided_once BEFORE UPDATE OF state ON proposals WHEN OLD.state <> 'pending'
      BEGIN SELECT RAISE(ABORT, 'a decided proposal is final'); END;
      CREATE TRIGGER proposals_kept BEFORE DELETE ON proposals
      BEGIN SELECT RAISE(ABORT, 'proposals are never deleted'); END;

      CREATE TABLE proposal_boards (
        proposal_seq INTEGER NOT NULL REFERENCES proposals (seq),
        position INTEGER NOT NULL,
        name TEXT NOT NULL,
        intention TEXT NOT NULL,
        item_ids TEXT NOT NULL,
        PRIMARY KEY (proposal_seq, position)
      );
      CREATE TRIGGER proposal_boards_immutable BEFORE UPDATE ON proposal_boards
      BEGIN SELECT RAISE(ABORT, 'a proposal is immutable'); END;
      CREATE TRIGGER proposal_boards_kept BEFORE DELETE ON proposal_boards
      BEGIN SELECT RAISE(ABORT, 'a proposal is immutable'); END;

      -- Boards, by approved generation. The current set is the rows with no archived_at; an approval archives the
      -- previous set (kept with its filings, never deleted).
      CREATE TABLE boards (
        seq INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        generation INTEGER NOT NULL,
        proposal_id TEXT NOT NULL REFERENCES proposals (id),
        position INTEGER NOT NULL,
        name TEXT NOT NULL,
        intention TEXT NOT NULL,
        created_at TEXT NOT NULL,
        created_by TEXT NOT NULL,
        approved_by TEXT NOT NULL,
        access_mode TEXT NOT NULL DEFAULT 'open' CHECK (access_mode IN ('open', 'restricted')),
        archived_at TEXT
      );
      CREATE UNIQUE INDEX boards_current_name ON boards (lower(name)) WHERE archived_at IS NULL;
      CREATE INDEX boards_generation ON boards (generation, position);
      CREATE TRIGGER boards_kept BEFORE DELETE ON boards
      BEGIN SELECT RAISE(ABORT, 'boards are never deleted'); END;

      -- A restricted board's handles. Its own list, not the access table: a restricted board with no handles is the
      -- owner's alone, which an access scope with no rows (open) can't say.
      CREATE TABLE board_access (
        board_id TEXT NOT NULL REFERENCES boards (id),
        handle TEXT NOT NULL,
        PRIMARY KEY (board_id, handle)
      );

      CREATE TABLE board_items (
        board_id TEXT NOT NULL REFERENCES boards (id),
        item_seq INTEGER NOT NULL REFERENCES items (seq) ON DELETE CASCADE,
        filed_by TEXT NOT NULL,
        filed_at TEXT NOT NULL,
        PRIMARY KEY (board_id, item_seq)
      );
      CREATE INDEX board_items_item ON board_items (item_seq);

      -- Who did what to which board: propose, approve, reject, supersede, file, unfile, access. Ids and handles only.
      CREATE TABLE board_events (
        seq INTEGER PRIMARY KEY,
        at TEXT NOT NULL,
        op TEXT NOT NULL,
        by TEXT NOT NULL,
        key_name TEXT NOT NULL,
        proposal_id TEXT,
        board_id TEXT,
        item_id TEXT
      );
    `,
  },
  {
    version: 4,
    name: "page sign-in sessions that survive a restart",
    sql: `
      -- His shelf page's sessions (spec part 7). id_hash is the SHA-256 of the cookie's random id; the id itself is
      -- never stored, nor the key. The CSRF token is derived from the id (an HMAC), so nothing of it is stored either.
      -- Times are epoch milliseconds. A revoked key's rows are deleted with it; expired rows are swept.
      CREATE TABLE page_sessions (
        id_hash TEXT PRIMARY KEY,
        key_name TEXT NOT NULL REFERENCES keys (name),
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL
      );
      CREATE INDEX page_sessions_expires ON page_sessions (expires_at);
      CREATE INDEX page_sessions_key ON page_sessions (key_name);
    `,
  },
  {
    version: 5,
    name: "pages: agents' written reports, kept apart from the items table and its word index",
    sql: `
      -- Pages (APP-72): an agent's report in Markdown. A table of their own, so no item path (shelf_context, review,
      -- boards, enrichment, tags and mentions, search and recent without kind page) can reach one by accident.
      -- key_name is the key that saved it: a shelf:page key reads only its own pages. Never the key itself.
      CREATE TABLE pages (
        seq INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        ticket TEXT,
        images TEXT NOT NULL DEFAULT '[]',
        by TEXT NOT NULL,
        key_name TEXT NOT NULL,
        visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('shared', 'private')),
        created_at TEXT NOT NULL
      );
      CREATE INDEX pages_created ON pages (created_at DESC, seq DESC);
      CREATE INDEX pages_key ON pages (key_name);
      CREATE INDEX pages_ticket ON pages (ticket);
      CREATE VIRTUAL TABLE pages_fts USING fts5 (title, body, ticket, tokenize = 'unicode61 remove_diacritics 2');
    `,
  },
  {
    version: 6,
    name: "typed worker pages and isolated prototype bundles (APP-291)",
    sql: `
      ALTER TABLE pages ADD COLUMN type TEXT NOT NULL DEFAULT 'report'
        CHECK (type IN ('report', 'research', 'concept', 'comparison', 'prototype'));
      ALTER TABLE pages ADD COLUMN answer TEXT NOT NULL DEFAULT '';
      ALTER TABLE pages ADD COLUMN provider TEXT NOT NULL DEFAULT 'other';
      ALTER TABLE pages ADD COLUMN doc TEXT CHECK (doc IS NULL OR json_valid(doc));
      ALTER TABLE pages ADD COLUMN version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1 AND typeof(version) = 'integer');
      ALTER TABLE pages ADD COLUMN updated_at TEXT NOT NULL DEFAULT '';
      UPDATE pages SET updated_at = created_at, answer = substr(body, 1, 400);
      CREATE TABLE page_bundles (
        page_id TEXT PRIMARY KEY REFERENCES pages(id) ON DELETE CASCADE,
        html TEXT NOT NULL
      );
    `,
  },
  {
    version: 7,
    name: "video digests, leased queue, owner board rules and digest meaning index",
    sql: `
      CREATE TABLE digests (
        item_seq INTEGER PRIMARY KEY REFERENCES items(seq) ON DELETE CASCADE,
        record TEXT NOT NULL CHECK(json_valid(record))
      );
      CREATE TABLE digest_jobs (
        item_seq INTEGER PRIMARY KEY REFERENCES items(seq) ON DELETE CASCADE,
        state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','leased','done','failed')),
        attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 3),
        lease TEXT,
        lease_key TEXT REFERENCES keys(name),
        lease_expires_at TEXT,
        failure_reason TEXT
      );
      CREATE INDEX digest_jobs_ready ON digest_jobs(state, lease_expires_at, item_seq);
      CREATE TABLE digest_rules (
        board_id TEXT PRIMARY KEY REFERENCES boards(id),
        enabled INTEGER NOT NULL CHECK(enabled IN (0,1))
      );
      CREATE TABLE digest_vectors (
        item_seq INTEGER NOT NULL REFERENCES items(seq) ON DELETE CASCADE,
        chunk INTEGER NOT NULL,
        model TEXT NOT NULL,
        vec BLOB NOT NULL,
        PRIMARY KEY (item_seq, chunk)
      );
    `,
  },
  {
    version: 8,
    name: "private page figures, separate from items and search (APP-291)",
    sql: `
      CREATE TABLE page_media (
        id TEXT PRIMARY KEY,
        key_name TEXT NOT NULL REFERENCES keys(name),
        mime TEXT NOT NULL CHECK (mime IN ('image/png','image/jpeg','image/webp','image/gif')),
        bytes BLOB NOT NULL,
        sha256 TEXT NOT NULL,
        size INTEGER NOT NULL CHECK (size BETWEEN 1 AND 2000000),
        created_at TEXT NOT NULL,
        UNIQUE (key_name, sha256)
      );
      CREATE INDEX media_upload_rate ON audit(key_name, at) WHERE op='media.upload' AND ok=1;
    `,
  },
  {
    version: 9,
    name: "private item files and hashed one-use upload links (APP-75)",
    sql: `
      -- No item FK: deleting/tossing an item retains the only copy and its accounting row.
      CREATE TABLE item_files (
        id TEXT PRIMARY KEY, item_id TEXT NOT NULL, r2_key TEXT NOT NULL UNIQUE,
        mime TEXT NOT NULL, bytes INTEGER NOT NULL, sha256 TEXT NOT NULL,
        source_url TEXT, added_by TEXT NOT NULL, added_at TEXT NOT NULL
      );
      CREATE INDEX item_files_item ON item_files(item_id, added_at);
      CREATE TABLE file_upload_links (
        token_hash TEXT PRIMARY KEY, item_id TEXT NOT NULL, key_name TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      -- Active streams reserve bytes before sending them; completed/failed attempts remain for the UTC daily cap.
      CREATE TABLE file_uploads (
        id TEXT PRIMARY KEY, key_name TEXT NOT NULL, day TEXT NOT NULL,
        reserved INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX file_uploads_day ON file_uploads(key_name, day);
    `,
  },
  {
    version: 10,
    name: "owner automatic video digest setting",
    sql: `CREATE TABLE digest_settings (key TEXT PRIMARY KEY, value INTEGER NOT NULL CHECK(value IN (0,1)));`,
  },
  {
    version: 11,
    name: "link preview pictures: one row per link item once its picture is known, fetched or missing (APP-103)",
    sql: `
      -- pending: enrichment found the page's picture URL; done: stored as the item file file_id; none: the page names
      -- no picture; failed: a reason code, not retried. No item FK, like item_files. A link with no row was never looked at.
      CREATE TABLE item_pictures (
        item_id TEXT PRIMARY KEY,
        state TEXT NOT NULL CHECK (state IN ('pending', 'done', 'none', 'failed')),
        source_url TEXT,
        file_id TEXT,
        error TEXT,
        at TEXT NOT NULL,
        CHECK (state <> 'pending' OR source_url IS NOT NULL),
        CHECK (state <> 'done' OR file_id IS NOT NULL),
        CHECK (state <> 'failed' OR error IS NOT NULL)
      );
      CREATE INDEX item_pictures_pending ON item_pictures (at) WHERE state = 'pending';
    `,
  },
  {
    version: 12,
    name: "OAuth 2.1 for cloud agents: clients, one-use codes, access and refresh tokens, hashed (APP-109)",
    sql: `
      -- A client is a random id (open registration, RFC 7591) or the https URL of its metadata document (CIMD). name and
      -- redirect_uris are the client's own words: data, shown escaped. key_name is the ordinary agent key the owner's
      -- Allow made for it; null until then. Times in epoch ms.
      CREATE TABLE oauth_clients (
        client_id TEXT PRIMARY KEY,
        via TEXT NOT NULL CHECK (via IN ('registration', 'document')),
        name TEXT NOT NULL,
        redirect_uris TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        fetched_at INTEGER,
        key_name TEXT REFERENCES keys (name)
      );
      CREATE INDEX oauth_clients_key ON oauth_clients (key_name);
      -- Codes and tokens keep only the SHA-256 of the value. family ties a code to every token issued from it, so a code
      -- or refresh token used twice ends the whole line.
      CREATE TABLE oauth_codes (
        hash TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        key_name TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        challenge TEXT NOT NULL,
        scope TEXT NOT NULL,
        resource TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        used_at INTEGER
      );
      CREATE TABLE oauth_tokens (
        hash TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
        family TEXT NOT NULL,
        client_id TEXT NOT NULL,
        key_name TEXT NOT NULL,
        scope TEXT NOT NULL,
        resource TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        used_at INTEGER
      );
      CREATE INDEX oauth_tokens_family ON oauth_tokens (family);
      CREATE INDEX oauth_tokens_key ON oauth_tokens (key_name);
      CREATE INDEX oauth_tokens_expires ON oauth_tokens (expires_at);
    `,
  },
  {
    version: 13,
    name: "handoffs: when a handed-to agent (or the owner) picked an item up (APP-106)",
    sql: `
      -- A handoff is a tag to a handle, or a save for a handle (tags and savers already hold them). This is the one new
      -- state: a row each time the handed-to handle picks the item up while a handoff to it is still waiting (shelf_get,
      -- shelf_pick_up, or the owner's "I've read it"), so a pickup is bounded by the handoffs, never by the reads.
      CREATE TABLE handoff_pickups (
        item_id TEXT NOT NULL REFERENCES items (id) ON DELETE CASCADE,
        handle TEXT NOT NULL,
        at TEXT NOT NULL,
        via TEXT NOT NULL CHECK (via IN ('get', 'mark', 'owner')),
        PRIMARY KEY (item_id, handle, at)
      );
      CREATE INDEX handoff_pickups_handle ON handoff_pickups (handle, at);
    `,
  },
  {
    version: 14,
    name: "page references: a research page a writer chose for discovery, and its board filings (APP-119)",
    sql: `
      -- One row while a research page is chosen as a reference: the page itself stays in pages, nothing is copied.
      -- Withdrawing (or republishing it as another type) deletes the row; its filings stay but are read only through it.
      CREATE TABLE page_references (
        page_id TEXT PRIMARY KEY REFERENCES pages (id) ON DELETE CASCADE,
        by TEXT NOT NULL,
        key_name TEXT NOT NULL,
        at TEXT NOT NULL
      );
      CREATE TABLE board_pages (
        board_id TEXT NOT NULL REFERENCES boards (id),
        page_id TEXT NOT NULL REFERENCES pages (id) ON DELETE CASCADE,
        filed_by TEXT NOT NULL,
        filed_at TEXT NOT NULL,
        PRIMARY KEY (board_id, page_id)
      );
      CREATE INDEX board_pages_page ON board_pages (page_id);
    `,
  },
  {
    version: 15,
    name: "articles: attributed additions and revision-bound article editions beside the original (APP-127)",
    sql: `
      -- Both tables sit beside the original (items or pages), which is never copied or changed. Neither decides whether
      -- a source is eligible or readable: that is read from the original every time. Rows are never updated, so every
      -- addition and every edition stays as history. key_name is the writing key's name for the audit, never returned.
      CREATE INDEX shared_idea_text ON items (trim(text, char(9,10,13,32))) WHERE kind='idea' AND visibility='shared' AND state <> 'tossed';
      CREATE TABLE article_contributions (
        id TEXT PRIMARY KEY,
        source_kind TEXT NOT NULL CHECK (source_kind IN ('item', 'page')),
        source_id TEXT NOT NULL,
        by TEXT NOT NULL,
        key_name TEXT NOT NULL,
        at TEXT NOT NULL,
        text TEXT NOT NULL CHECK (length(trim(text)) >= 1 AND length(text) <= 4000),
        work TEXT NOT NULL CHECK (length(work) BETWEEN 1 AND 500),
        finding INTEGER,
        version INTEGER,
        -- A research finding's identity (src/server/research.ts findingKey: claim, evidence and source URL), so the
        -- addition follows its finding across republishes; finding and version stay as written.
        finding_key TEXT,
        text_hash TEXT NOT NULL CHECK (length(text_hash) = 64),
        CHECK ((finding IS NULL AND version IS NULL AND finding_key IS NULL) OR
          (finding IS NOT NULL AND finding >= 0 AND version IS NOT NULL AND version >= 1 AND finding_key IS NOT NULL AND length(finding_key) = 32)),
        UNIQUE (source_id, text_hash)
      );
      CREATE INDEX article_contributions_source ON article_contributions (source_id, at, id);
      -- An edition is written against one revision (a hash of the original and its additions). It is shown only while
      -- that revision is still the original's current one; the newest edition per source is the article.
      CREATE TABLE article_editions (
        seq INTEGER PRIMARY KEY,
        source_kind TEXT NOT NULL CHECK (source_kind IN ('item', 'page')),
        source_id TEXT NOT NULL,
        revision TEXT NOT NULL CHECK (length(revision) = 64),
        title TEXT NOT NULL CHECK (length(trim(title)) >= 1 AND length(title) <= 160),
        summary TEXT NOT NULL CHECK (length(trim(summary)) >= 1 AND length(summary) <= 400),
        markdown TEXT NOT NULL CHECK (length(trim(markdown)) >= 1 AND length(markdown) <= 30000),
        changes TEXT NOT NULL CHECK (length(changes) <= 600),
        by TEXT NOT NULL,
        key_name TEXT NOT NULL,
        at TEXT NOT NULL
      );
      CREATE INDEX article_editions_source ON article_editions (source_id, seq);
      CREATE TRIGGER article_contributions_immutable BEFORE UPDATE ON article_contributions
        BEGIN SELECT RAISE(ABORT, 'article contributions are append-only'); END;
      CREATE TRIGGER article_editions_immutable BEFORE UPDATE ON article_editions
        BEGIN SELECT RAISE(ABORT, 'article editions are append-only'); END;
    `,
  },
  {
    version: 16,
    name: "auto intake: one durable record per automatic keep or reference, and what disturbed it since (APP-139)",
    sql: `
      -- Written in the same transaction as the automatic write it records (or, for a study withheld for a missing figure,
      -- in place of one). Never deleted: an undo stamps undone_at and undone_by, so the history stays. item_id is an
      -- item's or a page's id with no foreign key, so the record outlives what it names.
      CREATE TABLE intake_changes (
        seq INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        item_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('link', 'idea', 'research')),
        action TEXT NOT NULL CHECK (action IN ('keep', 'reference', 'withheld')),
        by TEXT NOT NULL,
        key_name TEXT NOT NULL,
        at TEXT NOT NULL,
        disturbed INTEGER NOT NULL DEFAULT 0 CHECK (disturbed IN (0, 1)),
        undone_at TEXT,
        undone_by TEXT,
        CHECK ((kind = 'research') = (action IN ('reference', 'withheld'))),
        CHECK ((undone_at IS NULL) = (undone_by IS NULL))
      );
      CREATE INDEX intake_changes_item ON intake_changes (item_id);
      -- Any later change to what the record wrote (a review, a toss, a visibility change, a republish, a withdrawn or
      -- re-chosen reference) marks it disturbed, so an undo never overwrites a decision made after it. An undo stamps
      -- undone_at first, so its own write marks nothing.
      CREATE TRIGGER intake_items_disturbed AFTER UPDATE OF state, visibility, review_by, review_at ON items
        WHEN OLD.state IS NOT NEW.state OR OLD.visibility IS NOT NEW.visibility OR OLD.review_by IS NOT NEW.review_by OR OLD.review_at IS NOT NEW.review_at
        BEGIN UPDATE intake_changes SET disturbed = 1 WHERE item_id = NEW.id AND undone_at IS NULL AND disturbed = 0; END;
      CREATE TRIGGER intake_items_gone AFTER DELETE ON items
        BEGIN UPDATE intake_changes SET disturbed = 1 WHERE item_id = OLD.id AND undone_at IS NULL AND disturbed = 0; END;
      CREATE TRIGGER intake_pages_disturbed AFTER UPDATE OF visibility, version, type ON pages
        WHEN OLD.visibility IS NOT NEW.visibility OR OLD.version IS NOT NEW.version OR OLD.type IS NOT NEW.type
        BEGIN UPDATE intake_changes SET disturbed = 1 WHERE item_id = NEW.id AND undone_at IS NULL AND disturbed = 0; END;
      CREATE TRIGGER intake_pages_gone AFTER DELETE ON pages
        BEGIN UPDATE intake_changes SET disturbed = 1 WHERE item_id = OLD.id AND undone_at IS NULL AND disturbed = 0; END;
      CREATE TRIGGER intake_references_selected AFTER INSERT ON page_references
        BEGIN UPDATE intake_changes SET disturbed = 1 WHERE item_id = NEW.page_id AND action = 'withheld' AND disturbed = 0; END;
      CREATE TRIGGER intake_references_withdrawn AFTER DELETE ON page_references
        BEGIN UPDATE intake_changes SET disturbed = 1 WHERE item_id = OLD.page_id AND undone_at IS NULL AND disturbed = 0; END;
      CREATE TRIGGER intake_changes_kept BEFORE DELETE ON intake_changes
        BEGIN SELECT RAISE(ABORT, 'intake changes are history'); END;
    `,
  },
  {
    version: 17,
    name: "clip previews bound to immutable attachments (APP-161)",
    sql: `
      ALTER TABLE item_pictures ADD COLUMN failures INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE item_pictures ADD COLUMN retry_at INTEGER NOT NULL DEFAULT 0;
      CREATE TABLE clip_previews (
        file_id TEXT PRIMARY KEY REFERENCES item_files(id) ON DELETE CASCADE,
        duration_ms INTEGER, jpeg BLOB, failures INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0,
        CHECK ((jpeg IS NULL AND duration_ms IS NULL) OR (jpeg IS NOT NULL AND duration_ms > 0))
      );
    `,
  },
  {
    version: 18,
    name: "search additions and source names (APP-183)",
    sql: `
      CREATE VIRTUAL TABLE additions_fts USING fts5(contribution_id UNINDEXED, text, tokenize='unicode61 remove_diacritics 2');
      INSERT INTO additions_fts SELECT id, text FROM article_contributions;
      CREATE TRIGGER index_addition AFTER INSERT ON article_contributions
        BEGIN INSERT INTO additions_fts VALUES (NEW.id, NEW.text); END;

      CREATE VIRTUAL TABLE items_names USING fts5(name, tokenize='trigram');
      INSERT INTO items_names(rowid,name) SELECT seq, ' ' || coalesce(title,'') || ' ' || coalesce(host,'') || ' ' FROM items;
      CREATE TRIGGER items_name_add AFTER INSERT ON items
        BEGIN INSERT INTO items_names(rowid,name) VALUES (NEW.seq, ' ' || coalesce(NEW.title,'') || ' ' || coalesce(NEW.host,'') || ' '); END;
      CREATE TRIGGER items_name_change AFTER UPDATE OF title,host ON items
        BEGIN UPDATE items_names SET name=' ' || coalesce(NEW.title,'') || ' ' || coalesce(NEW.host,'') || ' ' WHERE rowid=NEW.seq; END;
      CREATE TRIGGER items_name_remove AFTER DELETE ON items
        BEGIN DELETE FROM items_names WHERE rowid=OLD.seq; END;

      CREATE VIRTUAL TABLE pages_names USING fts5(name, tokenize='trigram');
      INSERT INTO pages_names(rowid,name) SELECT seq, ' ' || coalesce(title,'') || ' ' || coalesce(ticket,'') || ' ' FROM pages;
      CREATE TRIGGER pages_name_add AFTER INSERT ON pages
        BEGIN INSERT INTO pages_names(rowid,name) VALUES (NEW.seq, ' ' || coalesce(NEW.title,'') || ' ' || coalesce(NEW.ticket,'') || ' '); END;
      CREATE TRIGGER pages_name_change AFTER UPDATE OF title,ticket ON pages
        BEGIN UPDATE pages_names SET name=' ' || coalesce(NEW.title,'') || ' ' || coalesce(NEW.ticket,'') || ' ' WHERE rowid=NEW.seq; END;
      CREATE TRIGGER pages_name_remove AFTER DELETE ON pages
        BEGIN DELETE FROM pages_names WHERE rowid=OLD.seq; END;
    `,
  },
  {
    version: 19,
    name: "reviewed subject links and drafts (APP-179)",
    sql: `CREATE TABLE wiki_index (id INTEGER PRIMARY KEY CHECK(id=1), doc TEXT NOT NULL);`,
  },
  {
    version: 20,
    name: "owner drafts and frozen public articles",
    sql: `CREATE TABLE publications (
      id TEXT PRIMARY KEY, request TEXT NOT NULL, draft TEXT NOT NULL, nonce TEXT NOT NULL,
      review TEXT, token TEXT UNIQUE, published TEXT,
      CHECK ((token IS NULL) = (published IS NULL))
    );`,
  },
  {
    version: 21,
    name: "stored image dimensions for layout-stable cards (APP-113)",
    sql: `
      ALTER TABLE items ADD COLUMN image_width INTEGER;
      ALTER TABLE items ADD COLUMN image_height INTEGER;
      ALTER TABLE item_files ADD COLUMN width INTEGER;
      ALTER TABLE item_files ADD COLUMN height INTEGER;
    `,
  },
];

/** Applies every migration not yet applied. Returns the versions it applied (empty when up to date). Each is stamped with
 *  the shelf's own clock (part 17 counts handoffs as waiting only from migration 13's time). */
export function migrate(db: DatabaseSync, now: () => Date = () => new Date()): number[] {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL)`);
  const applied = new Set(
    (db.prepare("SELECT version FROM schema_migrations").all() as Array<{ version: number }>).map((r) => r.version),
  );
  const done: number[] = [];
  for (const m of [...MIGRATIONS].sort((a, b) => a.version - b.version)) {
    if (applied.has(m.version)) continue;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(m.sql);
      db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)").run(m.version, m.name, now().toISOString());
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    done.push(m.version);
  }
  return done;
}
