# Deploy on your own server

Use a small Linux server with persistent storage and a reverse proxy or tunnel for HTTPS.
The Dockerfile defaults to Node 24, port 8798, `/data/shelf.db`, a baked MiniLM search model and a 384 MB V8 heap.
Start with a 512 MB container memory limit and monitor it as your collection grows.
Local measurements with 5,000 items used about 231–263 MiB at peak while searching; bulk embedding used about
791 MiB, so keep bulk embedding in a separate worker. These are measurements, not capacity guarantees.

## Build and run

Docker Compose is the supported server path. From your checkout:

1. `cp .env.example .env && chmod 600 .env`. Adjust the port or public URL there if needed.
2. `docker compose build`.
3. Initialize private owner and agent keys on the named volume:
   ```bash
   docker compose run --rm shelf node --experimental-strip-types --no-warnings bin/tabor.ts keys init
   ```
   This prints `/data/owner.key` and `/data/agent.key`, never their contents. Repeating keeps live keys.
4. `docker compose up -d`, then `curl --fail http://127.0.0.1:8798/v1/health`.
5. `docker compose exec shelf node --experimental-strip-types --no-warnings bin/tabor.ts doctor`.

One named volume at `/data` keeps `shelf.db`, `files/` and the private key files. The baked model is `/app/models`.
The service binds to `127.0.0.1` by default; publish it through an HTTPS proxy. Keep the default port in `.env`
or change `TABOR_PORT` consistently (Compose uses it for both ends of the mapping). `TABOR_BASE_PATH` is
included in the health check. Health returns the package version and `TABOR_COMMIT` (default `unknown`).
Pin a known source commit for upgrades and back up before rebuilding. Docker itself must be verified on your server.

The image installs production dependencies without build scripts, downloads MiniLM, and runs as uid 1000.
The named volume is initialized with uid 1000 ownership. It needs package registries and Hugging Face at build
time, with no private registry or GitHub credentials: the public copy has no private workspace dependencies.

## Address and configuration

Keep the port bound to loopback and proxy it through your own HTTPS address, for example
`https://shelf.example.com`. Preserve the public `Host` header and forward the browser's `Origin` unchanged.
Check sign-in in a browser and confirm the session cookie has `Secure` and the expected path.
For a shared host, set `TABOR_BASE_PATH=/shelf`: the proxy must preserve that prefix, so health is
`/shelf/v1/health`, MCP is `/shelf/mcp`, saves use `/shelf/v1/save`, and the page is `/shelf/`.
Routes outside the prefix return 404, except two OAuth discovery paths that apps look for at the host's root:
`/.well-known/oauth-authorization-server/shelf` and `/.well-known/oauth-protected-resource/shelf/mcp`. To connect a cloud
agent (claude.ai, ChatGPT, Gemini's app), route the first one, at least, to the shelf unchanged
([Connect a cloud agent](cloud-agents.md)). Without a base path, everything is served from `/`.

| Environment variable | Purpose |
|---|---|
| `TABOR_HOST`, `TABOR_PORT` | Listen address and port; image defaults `0.0.0.0`, `8798` |
| `TABOR_DB`, `TABOR_MODEL_DIR` | Persistent SQLite path and model cache; defaults `/data/shelf.db`, `/app/models` |
| `TABOR_BASE_PATH` | Optional path prefix, leading slash and no trailing slash |
| `TABOR_PUBLIC_URL` | Your public HTTPS base URL, including the prefix |
| `TABOR_AGENT_SAVES` | `suggest` by default; `direct` keeps agents' saves immediately |
| `TABOR_AUTO_INTAKE` | Off by default. Set to `1` with `TABOR_AGENT_SAVES=suggest` for reversible automatic saves from writers. Trail lists recent changes and missing figures. Unset it to resume manual review. Existing changes remain available for Undo. |
| `TABOR_DENY_HOSTS` | Hosts you do not want the shelf to save |
| `TABOR_CORS_ORIGINS` | Explicit browser origins if needed; the extension uses granted host permissions |
| `TABOR_KIT_URL`, `TABOR_KIT_KEY_FILE`, `TABOR_KIT_TAG_TICKET`, `TABOR_MENTION_HANDLES` | Optional compatible ticket-service mention integration; leave unset without that service |
| `TABOR_SEARCH_ALIASES` | Optional JSON object mapping exact names to arrays of 1 to 40 Shelf ULIDs |
| `TABOR_WORKER_ROLES`, `TABOR_WORKER_POLICY` | Optional JSON map binding key names to built-in worker roles (narrows grants only) and optional policy file path |
| `TABOR_AGENT_SETTINGS_FILE` | Absolute path to a checked local JSON file overriding worker models or prompt guidance for `boards`, `editor` or `enrichment` |

## Keys and enrichment

The initialization step creates `owner.key` and a limited `agent.key` in the volume.
Read the owner key only in your own terminal when signing into the browser. To use a client on another machine,
copy the appropriate key file securely there (for example `umask 077; docker compose cp shelf:/data/agent.key ./agent.key;
chmod 600 ./agent.key`), then use its local file path and your HTTPS URL in the connect command.
Use the owner key only for owner access. The first-run page command uses the server's key path, so run it on
the host where that path is accessible, or substitute the private client-side copy.

Mint additional keys with the CLI from [install.md](install.md#agent-keys), redirecting stdout to a private file.
`keys list` shows names and scopes. Connect clients using [install.md](install.md) and [clients/README.md](../clients/README.md).

Run enrichment on a separate computer with your own optional description provider and set
`TABOR_ENRICH_URL=https://shelf.example.com` (include your base path) and `TABOR_ENRICH_KEY_FILE` to its key file,
then run `pnpm enrich`. Descriptions are off without a configured provider in the public copy; metadata,
classification and embeddings still run. Set all of `TABOR_DESCRIBE_URL` (the full OpenAI-compatible chat completions
endpoint), `TABOR_DESCRIBE_MODEL` and `TABOR_DESCRIBE_KEY_FILE` (a private file containing your API key) to enable them.
The endpoint receives only the existing capped, untrusted-item prompt and has no tools. Keep these credentials on the
worker. Leave `TABOR_ENRICH_INPROCESS` unset on the server unless you deliberately want in-process enrichment.
Set `TABOR_MENTION_HANDLES` to your comma-separated service handles; the default list is empty. Without
`TABOR_KIT_URL` the mention sender stays off.

For optional board filing, Linux Neon article editing, model-free Wiki indexing, `pnpm agent-settings` overrides and how to disable automation completely, see [How Tabor works](guide.md#internal-agents-background-jobs-and-routing).

## Back up, restore and roll back

```bash
docker compose exec shelf node --experimental-strip-types --no-warnings scripts/backup-db.ts --keep 14
```

Schedule this yourself if needed. It makes a consistent SQLite copy with `VACUUM INTO`, verifies integrity,
then retains the newest 14 backups under `/data/backups`. Copy backups off the server too: copies on the same
volume do not protect against losing that volume.

To restore, stop the app, move the current database and its `-wal`/`-shm` files aside, copy a verified backup to
`/data/shelf.db`, give uid 1000 ownership, then start the app. Check health, recent items and item counts.
Restoring loses saves made after the backup; enrichment completed later returns to pending.

Migrations run once at startup and are forward-only. Additive changes can usually roll back code alone.
If a change affects data older code reads, restore the pre-deployment database as well as the previous image.
Keep the moved-aside data until the restore is verified. Stopping the app preserves its volume.

## Local files and backups

Attachments default to `files/` beside the database, or `TABOR_FILES_DIR`. In Compose this is `/data/files`.
`TABOR_FILES=off` disables every file route without deleting files or metadata. Back up the SQLite database
and the local files together: pause uploads, run the database backup above, and copy that backup plus `files/`
and private key files off the volume. A database backup alone does not contain attached file bytes.
Restores need the matching files directory and uid 1000 ownership as well as the database.

## Optional private bucket upgrade

Provision your own private S3-compatible bucket (for example Cloudflare R2), with no public access or lifecycle rule.
Use credentials scoped to that bucket and set all four variables in private runtime configuration:

| Variable | Meaning |
|---|---|
| `TABOR_R2_ENDPOINT` | HTTPS S3 API endpoint |
| `TABOR_R2_BUCKET` | Your private bucket name |
| `TABOR_R2_ACCESS_KEY_ID` | Bucket-scoped credential id |
| `TABOR_R2_SECRET_ACCESS_KEY` | Its secret |

With none set, new attachments use local disk. With all four set, new attachments use the existing S3/R2 path,
including ten-minute signed read redirects. A partial or invalid bucket configuration fails closed with 503 and
logs missing variable names only. `TABOR_FILES=off` overrides both drivers. Removing bucket configuration never
moves bucket bytes back to disk: bucket-backed files need those credentials to remain readable.

Test a bucket before changing runtime configuration (credential files should be private, mode 600):

```bash
pnpm -s tabor storage connect --endpoint https://s3.example.com --bucket my-shelf \
  --access-key-file /private/access-id --secret-key-file /private/secret
```

This tests a random object with write/read/delete, then prints four environment assignments. Credential assignments
reference your files, never print credentials. You can instead supply the four `TABOR_R2_*` variables through the
existing private environment; the command tests them and tells you to retain those private values.
Apply the tested settings only after the check succeeds, then restart. Generic S3 endpoints can set `TABOR_R2_REGION`
(e.g. `us-east-1`); R2 defaults to `auto`.

To migrate local files, stop uploads, keep the same database and local files directory, and run with tested bucket
configuration (in Compose use `docker compose run --rm shelf node --experimental-strip-types --no-warnings bin/tabor.ts`
as the command prefix):

```bash
pnpm -s tabor storage move --to s3
```

Each copy streams through a temporary file, checks the source SHA-256, then reads back and checks the bucket SHA-256
before updating that file's location. Resume by running the same command; verified files are skipped. Local copies
remain for backup until you choose to remove them. Existing local attachments remain readable during the upgrade;
legacy bucket files keep their existing location. Restart after migration and recheck doctor and file readback.

Limits are 500 MB per file, 20 GB total (decimal bytes, retained files included; active uploads reserve capacity),
and 50 upload attempts per key per UTC day. Failed attempts still count; deletion frees space, not daily attempts.
Signatures identify MP4/MOV/WebM, PNG/JPEG/WebP/GIF. The service streams uploads and computes SHA-256 incrementally,
with no transcoding or ffprobe. Local reads stream through the server with stored MIME, no-store and byte Range (206); both drivers
require an owner session or a key allowed to see the item, otherwise 404. Configure your proxy for 500 MB streaming requests and long upload times, without
whole-body buffering.

For attachments written directly to the bucket, the bucket holds the only copy. Database backups cover metadata, source URLs, upload-link
hashes and quota records, **not file bytes**. URL attachments retain their source URL for possible recovery;
local uploads cannot be recovered from a database backup. Tossing an item retains files; only explicit owner
file deletion removes the object and row. A database restore cannot resurrect a deleted object.

Failed uploads attempt cleanup. Crashes or bucket outages may leave unreferenced objects and conservative byte
reservations in `file_uploads`; there is no automatic destructive sweep. Stop active uploads and reconcile upload
ids against the bucket and `item_files` before manually reclaiming reservations. Verify upload, playback and proxy
limits on your own deployment before relying on attachments.

### Clip previews

The runtime image installs FFmpeg. For a direct install, make both ffmpeg and ffprobe available to the service user and run `pnpm tabor doctor`. The service needs temporary space for one additional clip up to 500 MB during backfill. The database backup includes derived JPEGs. After migration 17, inspect aggregate counts with the query below. New uploads must yield a timed stream and a decoded frame. Existing attachments that fail three times remain available from the item. Check disk space and object availability before retrying a failed file.

```sql
SELECT CASE WHEN p.duration_ms IS NOT NULL THEN 'ready'
            WHEN p.failures >= 3 THEN 'failed' ELSE 'pending' END AS state,
       count(*) AS clips
FROM item_files f JOIN items i ON i.id=f.item_id
LEFT JOIN clip_previews p ON p.file_id=f.id
WHERE f.mime LIKE 'video/%' AND i.state <> 'tossed' GROUP BY 1;
```

### Optional public article links

Set `TABOR_SHARE_URL` to a dedicated HTTPS origin with no path, for example `https://read.example.com`. Keep `TABOR_PUBLIC_URL` pointed at your private shelf. The reader uses `TABOR_HOST` and `TABOR_SHARE_PORT` (default 8799). Leave the share URL unset to disable the listener and publication. Private drafts and previews still work.

Route only GET and HEAD on `/s/<token>` to the reader port. Keep the main port private. Disable request URL logging, analytics and caching at every proxy. Do not set domain-wide cookies. Anyone with the link can read or forward the article. Link previews may retain text after revocation. Test with a disposable article from outside your network, revoke it and verify the same link returns 404. Check the main shelf, media and API routes return 404 on the reader.

Protect backups. Restoring an older database could restore a revoked link. Reconcile or clear published snapshots and tokens before reconnecting the reader.
