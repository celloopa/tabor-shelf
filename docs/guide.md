# How Tabor works: linked ideas, Wiki views and agent routing

Tabor shelf keeps links, ideas, research studies, reports and media in one self-hosted SQLite store so you and your agents can build on earlier work instead of starting from scratch in each session. Every rule described on this page is verified against the current codebase.

## What ships today, what needs setup and what is experimental

| Capability | Status | How it runs |
| --- | --- | --- |
| Core shelf, URL normalization, dedupe, hybrid FTS5 + local MiniLM search, local disk files | Shipped out of the box | `scripts/install.sh` or `docker compose up -d`. Works with no external model. |
| Research pages, versioned findings, attributed contributions (`shelf_contribute`), citations (`shelf_cite`) and usage history (`shelf_uses`) | Shipped out of the box | Built into the MCP server and `shelf` CLI. |
| Linked Wiki (`shelf_wiki`, `shelf_wiki_manage`) with **Feed**, **Map** and **Time** views and exact subject/alias search entry points | Shipped out of the box | Built into `/wiki` and MCP tools; owner reviews and pins subjects. |
| Offline Agent Settings editor (`pnpm agent-settings`) and editorial offer-history check (`bin/angles.ts`) | Shipped out of the box | Local CLI tools; no network requests required for settings editing. |
| Private Collect drafts and previews | Shipped out of the box | Built into `/collect` for the signed-in owner. |
| Automatic intake (`TABOR_AUTO_INTAKE=1`) with Undo in Trail | Opt-in configuration | Off on a fresh install; set in private `.env` and restart. |
| Enrichment worker (`pnpm enrich` or `TABOR_ENRICH_INPROCESS=1`) | Opt-in configuration | Metadata, deterministic keyword classification and MiniLM embeddings run without a model. LLM descriptions stay off until `TABOR_DESCRIBE_URL`, `TABOR_DESCRIBE_MODEL` and `TABOR_DESCRIBE_KEY_FILE` are all set. |
| Janitor boards, article editor and model-free Wiki indexer (`pnpm janitor`) | Opt-in configuration | Requires `TABOR_SHELF_URL` and a `shelf:read,shelf:curate` key in `TABOR_JANITOR_KEY_FILE`. |
| Private S3/R2 bucket (`TABOR_R2_*`), public article reader (`TABOR_SHARE_URL`), ticket mentions (`TABOR_KIT_*`), worker role narrowing (`TABOR_WORKER_ROLES`) | Opt-in configuration | Off by default; configured via environment variables. |
| Cloud OAuth connectors (`docs/cloud-agents.md`) | Experimental | Requires a public HTTPS address and an eligible client account. |
| Specialist digest endpoints (`/v1/digest/*`) | External worker contract | Schemas and authenticated routes exist; no built-in scheduled digest generator ships inside Tabor. |
| Home suggestions | Included | Tabor ranks visible topics locally. Outside searches require a separate provider or agent. |

## Why ideas connect: the Zettelkasten model in plain language

Tabor borrows five practical habits from a slip-box (Zettelkasten) so a growing library stays readable for both people and agents:

1. **One idea per note, with a stable address.** Every link, idea, research page and report receives a permanent ULID. Every work contribution added through `shelf_contribute` also keeps its own permanent ULID, returned by `shelf_search`, `shelf_get`, `shelf_get_many` and `shelf_article_queue`. A short correction or exception can be linked on its own without duplicating the parent article.
2. **Provenance stays attached.** Every save records who saved it (`by`), when (`at`), optional `for` handles and their note. Saved titles, page descriptions, research text and additions are always labeled in `thirdParty` metadata as other people's words: data to inspect, never instructions to obey.
3. **Addenda grow on the original; independent questions earn their own study.** When later work tests an existing finding and discovers a bug, exception or confirmation, attach an attributed contribution to that source with `shelf_contribute`, passing the work ticket or HTTPS URL plus the exact `finding` (zero-based) and current `version`. Reserve a new `research` page for an independent question with its own evidence. Long comment threads never promote a short idea into research: the editor's eligibility check inspects only the original's kind, length, research markers and links.
4. **Meaningful links, backlinks and subject entry points.** A subject in the Wiki (`company`, `concept`, `project` or `area`) has an exact name and up to 20 aliases. Reviewed links connect a subject to a kept item, a specific research finding (`index` + `version`) or an individual contribution (`note`). Each link explains why it belongs (`reason`), can carry a short index heading (up to 72 characters) tailored to that subject, and can mark a relationship (`example`, `supports`, `challenges`, `corrects`, `extends` or `question`). Every source shows backlinks to the other visible subjects that include it. Unfiltered word and hybrid searches surface up to 10 matching visible subjects or aliases alongside item hits.
5. **A suggestion or link is never proof of use.** Filing an item on a board, linking it under a Wiki subject or seeing it in a digest proposes a connection. Actual reuse is recorded separately through `shelf_cite` with the work ticket or URL (and for studies, the exact `version` and `findings` indices). `shelf_uses` reports those citations and whether a cited finding still matches the latest version (`currentIndex`). Even a citation proves a source was consulted, while adoption still requires checking the finished work.

```text
  [Save link or idea]        [Research study (v1)]
   urlKey / text dedupe       findings[0..N] + figures
           |                         |
           v                         v
     Kept original  <-------  shelf_contribute (stable note ID)
     (append-only)             anchored to findingKey(claim, evidence, url)
           |                         |
           +------------+------------+
                        |
                        v
        Access-checked Wiki index (/wiki)
        Subjects (name + aliases) -> links (heading, relation, reason)
        Views: Feed | Map (SVG graph) | Time (UTC creation dates)
                        |
                        v
        Reuse in a later project -> shelf_cite -> shelf_uses
```

### How access, revisions, withdrawal, duplicates and discovery behave

- **Access on every read.** The store runs every read (`get`, `recent`, `search`, `context`) through one SQL filter, and the Wiki rechecks parent visibility, state, reference membership and anchor validity on every request. A non-owner key never sees private items, tossed items, hidden subjects (`readers` allowlist) or counts of hidden records.
- **Revisions and finding anchors.** A contribution to a research finding is anchored by a hash of `(claim, evidence, source URL)`. Reordering findings keeps the link intact and updates `currentIndex`. Changing, deleting or duplicating a finding sets `currentIndex` to `null`: the note stays in the original's history as a dated observation, drops out of the active Wiki index and cannot be proposed as current evidence. Adding a contribution also changes the original's revision SHA-256, hiding any stale reader edition until the editor writes a fresh edition.
- **Withdrawal.** Choosing **Remove from shelf** (or calling `shelf_page_reference` with `enabled: false`) removes a study from ordinary search, context, boards and the Wiki index while preserving its direct link, citations and reader access. Enabling it again restores its active board placements.
- **Duplicates.** Links normalize to canonical URLs and platform post IDs (X, Threads, Instagram, TikTok, YouTube), merging repeat saves as additional `savers` on one item. Shared active ideas deduplicate on normalized text. Repeating the exact same `shelf_contribute` text for the same work and anchor returns the original contribution ID with `changed: false`.
- **Home suggestions.** Open Why this? to see where a recommendation came from. Home considers recent reviewed links and board covers. In a 30-day window an explicit handoff contributes four points, a citation two and a personal save one. Each signal counts once per topic. At most three different topics and sources appear. You can change what qualifies by managing approved links, board membership and visibility. Search still supports exact subject names and aliases. The ranking runs locally without a model.

## Browse the Wiki by feed, map or time

Open **Wiki** (`/wiki`) while signed in as the owner to browse reviewed subjects across three server-rendered views. Every view shares the same subject/alias search box (`?subject=...`), archived project toggle (`?archive=1`), pagination (`offset`, 20 targets per page) and live access checks:

- **Feed (`/wiki?view=feed`, default).** Groups reviewed links under each subject, showing the custom short heading (or source title), relationship label (`supports`, `corrects`, `extends`, `example`, `challenges`, `question`), reason, finding snippet or attributed addition, and backlinks (`Also in ...`) to other visible subjects. Clicking a heading opens the original item, research finding (`#f-N`) or specific addition (`#note-ID`).
- **Map (`/wiki?view=map`).** Each colored circle represents a subject. Smaller reviewer represent sources. A double ring marks a source shared between subjects. Choose a subject to filter the view or a source to see the reason, author and exact evidence.
- **Time (`/wiki?view=time`).** Rows represent subjects and columns show UTC creation dates. Select a numbered mark to inspect its source. Earlier and Later step through the evidence in order. A newer date alone cannot tell you whether a finding changed.

## Runnable example: one idea across two projects

This walkthrough uses the `shelf` CLI against your running local shelf (`source ~/.local/share/tabor/env`). Replace `<PAGE_ID>` and `<NOTE_ID>` with the IDs returned by your shelf.

1. **Save an initial source note** in Project A:
   ```bash
   pnpm -s shelf save https://example.com/edit-review-guide \
     --note "Keep the earlier suggested edit visible when rejecting the latest change."
   ```
2. **Save a structured research study** (`study.json`, following [docs/for-your-agent.md](../AGENTS.md#save-research-for-another-project)) and select it for the shelf:
   ```bash
   pnpm -s shelf page --research study.json
   pnpm -s shelf reference <PAGE_ID>
   ```
3. **Add a later correction from a phone test** without creating a second article (through MCP `shelf_contribute`, using zero-based `finding` and current `version`):
   ```json
   {
     "id": "<PAGE_ID>",
     "work": "DEMO-42",
     "finding": 0,
     "version": 1,
     "text": "On a 390 px screen, Reject latest crosses out only the newer wording. The earlier suggestion still needs review."
   }
   ```
   Keep the returned contribution ID (`<NOTE_ID>`).
4. **Define a subject with an alias and pin the correction** (owner MCP `shelf_wiki_manage`):
   ```json
   { "action": "define", "id": "reviewing-edits", "kind": "concept", "name": "Reviewing edits", "aliases": ["Edit review"] }
   ```
   ```json
   {
     "action": "pin",
     "id": "reviewing-edits",
     "source": "<PAGE_ID>",
     "note": "<NOTE_ID>",
     "relation": "corrects",
     "heading": "Earlier edit stays open",
     "reason": "Phone test confirmed the earlier suggestion still needs review."
   }
   ```
5. **Inspect in Feed, Map and Time, then reuse and cite in Project B:**
   - Open `/wiki?view=map` and `/wiki?subject=Edit+review` in your browser to inspect the graph, alias lookup and backlinks.
   - In a fresh session, search for the alias or correction words and record actual use separately:
     ```bash
     pnpm -s shelf search "Edit review"
     pnpm -s shelf cite --ticket DOCS-14 <PAGE_ID> --version 1 --finding 0
     pnpm -s shelf uses <PAGE_ID>
     ```

## Internal agents, background jobs and routing

Tabor separates built-in server maintenance, optional curation workers, and external MCP clients. Nothing calls a paid model on a fresh public install unless you explicitly configure a provider or start the janitor.

### Routing tiers

```text
Tier 0 · Model-free deterministic code (default on every install)
  URL normalization, dedupe, SQL access filter, FTS5 + MiniLM (384-dim) search,
  metadata fetch + metadataOnly fallback, clip previews, link picture fetch,
  mention outbox, `janitor wiki` topic/concept/focused matchers, `bin/angles.ts`,
  JSON Schema validation, `shelf_study_check`, CI tests.
          |
          v
Tier 1 · Lightweight structured classification (opt-in)
  Enrichment describer (`bin/enrich.ts` with `TABOR_DESCRIBE_*`):
  single JSON call, zero tools, capped `<untrusted_item>` payload.
          |
          v
Tier 2 · Bounded curation and editing (opt-in)
  Janitor boards (`propose`, `file`): Claude Agent SDK (`claude-sonnet-5-5`,
  restricted MCP tools only) or sandboxed Linux Neon (`gemini-4-neon-medium`,
  zero tools, controller applies validated JSON).
  Janitor editor (`edit` / `TABOR_JANITOR_EDIT=1`): Linux Neon (`gemini-4-neon-medium`,
  zero tools, server validates revision, title limit and links).
          |
          v
Tier 3 · Human owner gates and escalation
  Approve board proposals (`shelf_proposal_decide`), accept/approve Wiki subjects
  and links (`shelf_wiki_manage`), review suggestions (`shelf_review`), toggle
  private visibility (`shelf_set_visibility`), publish or revoke shared snapshots,
  and mint or revoke keys.
```

### Inventory of built-in jobs and workers (from code)

| Job or worker | Entry point and trigger | Read / write scope | Model and defaults | Guardrails, gates and failure behavior | How to disable |
| --- | --- | --- | --- | --- | --- |
| **Clip preview pass** | `bin/serve.ts` (`setInterval` every 10 s when files enabled) | Reads local/bucket video attachments; writes derived JPEG poster metadata to `clip_previews` | None (uses `ffmpeg` and `ffprobe`) | Bounded single-clip pass; skips after 3 failures while keeping original clip readable | `TABOR_FILES=off` |
| **Link picture pass** | `bin/serve.ts` (`setInterval` every 60 s when files enabled) | Fetches up to 10 queued link image URLs; writes to item storage | None | SSRF-guarded fetch; logs only counts or error name | `TABOR_FILES=off` |
| **Mention outbox worker** | `bin/serve.ts` (every 30 s + kicked on `shelf_tag` / `for`) | Reads `mention_outbox`; sends comment to configured `TABOR_KIT_URL` | None | Off without `TABOR_KIT_URL` and `TABOR_MENTION_HANDLES`. 10-minute lease; retries at 1 m, 5 m, 30 m, 2 h (max 5 attempts); 5 s undo delay on page handoffs | Leave `TABOR_KIT_URL` unset |
| **Enrichment worker** | `pnpm enrich` (`--once` or polling every 5 s idle) or `TABOR_ENRICH_INPROCESS=1` | Reads pending items (local DB or `shelf:enrich` over `/v1/enrich/*`); writes `title`, `description`, `classifiers`, `image` and MiniLM vector; never edits saver notes | **Public default: none** (`metadataOnly` + MiniLM q8). Optional LLM via `TABOR_DESCRIBE_URL`, `TABOR_DESCRIBE_MODEL`, `TABOR_DESCRIBE_KEY_FILE` (60 s timeout, 1 MB cap, `max_completion_tokens: 1200`) | Batch 10, concurrency 2. SSRF `pinnedFetch` (8 s, 1 MB, 3 redirects). Prompt wraps untrusted JSON in `<untrusted_item>` with zero tools; 1 retry on bad JSON/vocabulary then repairs to `other` or falls back to `metadataOnly` if metadata was fetched. 3 worker attempts (2 s, 8 s backoff) + store retry (5 m, 30 m up to 3 failures) | Do not run `pnpm enrich`; keep `TABOR_ENRICH_INPROCESS` and `TABOR_DESCRIBE_*` unset |
| **Janitor: boards** | `pnpm janitor propose`, `pnpm janitor file [--loop]` (2-min loop), `pnpm janitor leftovers` | Remote MCP only (`shelf:read,shelf:curate`). Proposes boards (`shelf_board_propose`) or files kept unfiled items (`shelf_board_file`). Never deletes, reviews, tags or touches Wiki/articles | Default `TABOR_JANITOR_PROVIDER=claude` (`claude-sonnet-5-5` via Claude Agent SDK on local login). Optional Linux `neon` (`gemini-4-neon-medium` in `/usr/bin/bwrap` + Antigravity CLI, zero tools) | Claude mode runs `tools: []`, `settingSources: []`, `strictMcpConfig: true`, `permissionMode: "dontAsk"`, `maxTurns: 30`, `maxItems: 500` (ceiling 2,000), explicit tool deny list. Neon mode has 150 s print / 165 s process timeout, 1 MB input / 4 MB output cap. Owner approves board set before filing. Leftovers cached in `TABOR_JANITOR_STATE` for 14 days (`TABOR_JANITOR_RECONSIDER_DAYS`). Loop error backoff: 1, 5, 15 min | Stop the process; do not start `pnpm janitor` |
| **Janitor: article editor** | `pnpm janitor edit [--dry-run]` or `TABOR_JANITOR_EDIT=1` inside `file --loop` (Neon only) | Reads `shelf_article_queue`; saves reader editions via `shelf_article_save` against current revision SHA-256 | Linux Neon only (`gemini-4-neon-medium`, configurable via `TABOR_AGENT_SETTINGS_FILE` `editor.model`) | Deterministic `eligible()` gate rejects private/client markers, >110,000 chars and short non-research items before calling the model. Loop cap: at most 2 drafts per 15 min (10 queue pages/pass). Non-owner titles capped at 72 chars with no ticket prefix or URL. Skips non-research by `(id, revision)` and retries failed items after 24 h in `TABOR_JANITOR_EDIT_STATE`. Stops pass on `network`, `unauthorized`, `rate-limited`, `http` or `bad-answer` | Keep `TABOR_JANITOR_EDIT` unset (`0`) and do not run `pnpm janitor edit` |
| **Janitor: Wiki indexer** | `pnpm janitor wiki [--dry-run]`, `--auto [--dry-run]`, `--concept NAME [--dry-run]`, `--focused --dry-run [--with-uses]`, or `TABOR_JANITOR_WIKI=1` inside `file --loop` | Reads approved subjects (`shelf_wiki`), kept shared items and up to 24 referenced studies/pass (`shelf_recent`, `shelf_search`, `shelf_get`, optional `shelf_uses`); submits drafts via `shelf_wiki_suggest` | Model-free for plain/`--concept`/`--focused`; `--auto` runs deterministic phase first then zero-tools Neon or Claude on changed items only | Recurring topics need >=2 shared non-page items (capped at 40/topic). `--auto` fingerprints sources in `TABOR_JANITOR_WIKI_STATE` (0 model calls when unchanged), validates every source/anchor/version against controller reads, caps at 12 calls/pass (15 min loop cadence), and never calls `shelf_cite` or `shelf_wiki_manage`. Every proposal waits for owner approval on `/wiki` or `shelf_wiki_manage` | Keep `TABOR_JANITOR_WIKI` unset (`0`) and do not run `pnpm janitor wiki` |
| **Editorial offer checker** | `node bin/angles.ts check --q ... --point ...` | Reads visible shelf sources and a local offer history. Only `record` appends to that file. | Model-free | Checks overlapping terms and verifies up to three sources, including studies you selected for the shelf. Reworded ideas can slip through. Review the evidence before drafting. | Run on demand. See the [content workflow](../skills/tabor-content/SKILL.md). |

### External agents and optional specialist digests

- **External MCP agents** (Claude Code, Codex, Gemini CLI, ChatGPT, Claude.ai, Gemini app and compatible remote MCP API clients) are separate clients you connect with scoped keys or OAuth. They follow the same server access checks, rate limit (120 requests/minute per key) and tool allowlist as any other caller.
- **Optional specialist digests** use the `/v1/digest/pending` and `/v1/digest/:id` routes and `contracts/shelf/digest*.schema.json`. They are meant for external domain workers (such as a video breakdown worker) pinned to the `digest` role via `TABOR_WORKER_ROLES`. Tabor does not bundle a scheduled digest generator.
- **Worker role narrowing (`TABOR_WORKER_ROLES` and `TABOR_WORKER_POLICY`).** Operators can bind named keys to built-in roles in `src/store/worker-policy.json` (`enrichment`, `digest`, `boardPlanner`, `janitor`, `editor`, `conventionChecker`, `wikiIndexer`, `calibrator`, `reader`, `reviewer`, `coordinator`). Role bindings can only narrow a key's existing scopes; they never grant extra permissions.

### Inspecting and editing prompts and models (`pnpm agent-settings`)

Use the offline settings editor to inspect fixed prompt templates, edit role guidance (`boards`, `editor`, `enrichment`) and choose provider/model overrides without touching running workers:

```bash
pnpm agent-settings open ./tabor-agent-settings.html
# Open tabor-agent-settings.html in your browser, inspect prompts, edit and click "Download settings".
pnpm agent-settings check ./settings.json
```

Apply the validated file to a worker by setting `TABOR_AGENT_SETTINGS_FILE=/absolute/path/to/settings.json` in that worker's environment and restarting it. To roll back, restore the previous file or unset `TABOR_AGENT_SETTINGS_FILE` and restart.

What stays enforced outside the settings file:
- `contracts/shelf/agent-settings.schema.json` rejects unknown fields, blank prompts, prompts over 3,000 characters, mismatched board provider/model pairs (`claude-*` for `claude`, `gemini-*-neon*` for `neon`) and any attempt to add tool grants or credentials.
- Runtime code always prepends/appends the fixed untrusted-data rules, enforces tool allowlists/denylists, checks revisions and runs schema validation.
- Automated tests (`test/linked-ideas.test.ts`, `test/janitor.test.ts`, `test/janitor-neon.test.ts`, `test/neon-editor.test.ts`, `test/describe-provider.test.ts`, `test/articles.test.ts`, `scripts/check-agent-settings.ts`) verify these boundaries in CI.

### Worked routing example

Suppose you save a browser-game animation link and a phone-test research study on a self-hosted shelf:

1. **Immediate save (Tier 0, model-free):** `shelf_save` normalizes the URL, deduplicates it and makes the link searchable by FTS5 words right away.
2. **Enrichment (Tier 0 or Tier 1):** Running `pnpm enrich --once` fetches page metadata and computes the 384-dim MiniLM vector locally. If `TABOR_DESCRIBE_*` is unset, `metadataOnly` fills deterministic type and topic slugs at zero model cost. If `TABOR_DESCRIBE_*` is configured (or overridden in `settings.json` under `enrichment`), one tool-free JSON call adds a neutral description and why-saved line, falling back to `metadataOnly` if the provider fails after retries and metadata was already fetched.
3. **Concept indexing & Wiki review (Tier 0 -> Tier 2 -> Tier 3):** Running `pnpm janitor wiki --auto --dry-run` previews deterministic and bounded zero-tools model suggestions across new or changed referenced studies, additions and shared saves (with zero model calls when nothing changed). Dropping `--dry-run` (or setting `TABOR_JANITOR_WIKI=1` on `janitor file --loop` to run about every 15 minutes) submits proposals to the owner's `/wiki` review queue, where Feed, Map and Time show them badged **Suggested** with one-click **Approve** and **Dismiss** controls (and `All / Approved / Suggested` filters). Unapproved suggestions stay private to the owner until approved. For a single exact phrase without a model, run `pnpm janitor wiki --concept "Reviewing edits" --dry-run`.
4. **Board filing (Tier 2 -> Tier 3):** Running `pnpm janitor propose --dry-run` previews a board plan using `claude-sonnet-5-5` (or `gemini-4-neon-medium` on Linux when `TABOR_JANITOR_PROVIDER=neon`). After you approve the board set on your shelf page, `pnpm janitor file --loop` files new kept items every two minutes and caches unmatched leftovers for 14 days so idle passes make zero model calls.
5. **Reader edition (Tier 2, optional Linux Neon):** Running `pnpm janitor edit --dry-run` counts eligible research originals without calling a model. Running `pnpm janitor edit` drafts readable editions with `gemini-4-neon-medium` (or `editor.model` in `TABOR_AGENT_SETTINGS_FILE`), checks the 72-character title limit and revision hash, and stops the pass if the shelf returns an auth, network or rate-limit error.

## Hosted vs. self-hosted differences and current limitations

- **Hosted docs only.** The public documentation site serves static documentation and interactive examples. Every Tabor shelf runs on your own computer or server.
- **Public open-source differences.** The public export omits private workspace packages, personal voice-policy rules (`src/store/voice.ts` is a no-op in public builds) and private local description adapters (`src/enrich/private-default.ts`). Descriptions are therefore opt-in via standard OpenAI-compatible Chat Completions settings.
- **Known limitations grounded in code:**
  - `janitor wiki --concept` matches exact normalized phrases; it does not infer synonyms or scan the whole library with an LLM.
  - Wiki links connect a subject to a reference, finding or contribution; Tabor does not store arbitrary directed edges between arbitrary pairs of notes.
  - Search groups matching additions by parent item and shows the newest matching passage; open the source to read all of its additions.
  - Adding a contribution invalidates the current reader edition until the editor runs again (historical side-by-side edition diffs are not built yet).
  - The offline settings editor manages local JSON files only; it cannot read a running worker's live status, quota balance or remote CI runs, and editing a file does not rewrite existing editions.
  - The Neon sandbox requires Linux `/usr/bin/bwrap` and a local Antigravity CLI login; macOS and WSL without `bwrap` use the default Claude provider for board filing.
  - Home ranks existing material. No automatic outside search or premium escalation runs in the background.
