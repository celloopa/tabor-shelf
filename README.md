# Tabor shelf

Tabor shelf is one reference memory that you and your agents save into and search through an MCP server.
Keep links, ideas, notes, reports and media together, with your own notes and the agents that saved them.
Run it on your computer or a small server, and connect an MCP client to the same shelf.
Want your agent to install it? [Copy the install prompt](INSTALL_PROMPT.md) into Claude Code, Codex or any agent with a shell.
Setting it up with an AI agent? Point it at [the agent guide](AGENTS.md): what the shelf holds, its tools, and three ways to fit it to how you work.
Want to understand linked ideas, Wiki Feed/Map/Time views, agent settings and model routing? Read [How Tabor works](docs/guide.md).

You need Linux or macOS (Windows through WSL), git, curl, **Node 24 or newer** (tested on 24 and 26) and **pnpm 11**.
No Node yet? Install it from [nodejs.org](https://nodejs.org) or with a version manager (`fnm install 24`), then `corepack enable` gives you pnpm.
Open a new terminal later? Run `source ~/.local/share/tabor/env` there first, so the CLI knows your shelf and key.
Allow about 1.5 GB of disk for dependencies and the search model, and about 300 MB of free memory for local use.
The first install downloads about 500 MB of dependencies and a 23 MB MiniLM search model; it can take several minutes.

## Laptop: install and connect

1. Clone and enter the public repository:
   ```bash
   git clone https://github.com/celloopa/tabor-shelf.git
   cd tabor-shelf
   ```
2. Install and start:
   ```bash
   scripts/install.sh
   ```
   Keep this terminal open. Setup creates your database, local file storage, search model, private owner key
   and a limited agent key. It writes `$TABOR_HOME/.env` and prints a Claude Code connect command using
   `agent.key`. Rerunning keeps your data, keys and existing `.env`.
3. In a second terminal, enter the checkout and check the shelf:
   ```bash
   source ~/.local/share/tabor/env
   pnpm -s tabor doctor
   pnpm -s shelf save 'My first reference' --note 'saved from my laptop'
   pnpm -s shelf search reference
   ```
   Doctor prints one line per check, with a fix; any red check gives a nonzero exit code.
4. Sign in to Claude Code and run the connect command printed by the installer, or:
   ```bash
   claude mcp add --transport http tabor http://127.0.0.1:8787/mcp \
     --header "Authorization: Bearer $(cat ~/.local/share/tabor/agent.key)"
   ```
   Ask it to save a link and find it again. Open `http://127.0.0.1:8787/` and sign in with your owner key.
   An empty shelf shows the connect command and first-save prompt; after your first item it disappears.
   Claude Code stores the header in local config: keep it out of chats and git.
5. To connect claude.ai, ChatGPT or Gemini's app, give the shelf a public address with a tunnel and press Allow on
   your shelf's page: [Connect a cloud agent](docs/cloud-agents.md).

The data directory is `~/.local/share/tabor` (`$XDG_DATA_HOME/tabor` if set), or your `TABOR_HOME` override.
It holds `shelf.db`, `files/`, `models/`, `owner.key`, `agent.key`, `.env` and the shell settings `env`.
`TABOR_FILES_DIR` can put attachments on another disk; by default they sit beside the database in `files/`.
All four `TABOR_R2_*` values opt into your own private bucket. `TABOR_FILES=off` disables attachments.
To restart, run `pnpm start` (or `TABOR_HOME=/your/data/path pnpm start`); it loads the private runtime `.env`.

## Server: Docker Compose

1. Clone the repo as above on your server. Install Docker with Compose, then create your private configuration:
   ```bash
   cp .env.example .env
   chmod 600 .env
   ```
2. Build and initialize the keys into the named volume (prints paths, never keys):
   ```bash
   docker compose build
   docker compose run --rm shelf node --experimental-strip-types --no-warnings bin/tabor.ts keys init
   ```
3. Start and check:
   ```bash
   docker compose up -d
   curl --fail http://127.0.0.1:8798/v1/health
   docker compose exec shelf node --experimental-strip-types --no-warnings bin/tabor.ts doctor
   ```
   One volume holds the database, attachments and private keys under `/data`. The port binds to loopback.
4. Put HTTPS in front of it and set `TABOR_PUBLIC_URL` in `.env`, then `docker compose up -d`.
   To connect an agent on your laptop, copy `/data/agent.key` securely from the container to a private file
   there, then use your HTTPS MCP URL and that local key path in the command above. The owner-page command
   assumes the key path exists on the computer running Claude Code.

[Install details](docs/install.md) cover ports, other clients, file attachments and optional enrichment.
[Server deployment](docs/deploy.md) covers HTTPS, bucket upgrades, backups and restores.
[Browser and iPhone clients](clients/README.md) save with your own key.

To repeat the fresh-home, fresh-store install check locally, run `scripts/cold-run.sh` (retains its scratch path).
It installs, runs doctor, saves through the CLI, attaches generated PNG and MP4 fixtures, then verifies full
and Range readback through authenticated `/f/<id>` routes. Its wall-clock limit is ten minutes. The public
GitHub Actions cold run does this on a fresh Ubuntu runner on push or by hand, with the clock starting before clone.

## CLI

`scripts/install-shelf-cli.sh` installs a `shelf` wrapper in `~/.local/bin` for this checkout.
The CLI defaults to `http://127.0.0.1:8787`. Set `TABOR_SHELF_URL` if your shelf uses a different address, including any base path. Set `TABOR_SHELF_KEY_FILE` to your key file.
The installer writes both to `$TABOR_HOME/env`; source it in each new terminal.

Use `shelf search <words>`, `shelf recent`, `shelf get <id>`, `shelf save <url-or-text> --note "..."`,
`shelf tag <id> <handle,...>`, and `shelf vocab`. `shelf context --topic <topic>` loads kept items with your notes;
`shelf cite --url <work-url> <id...>` records what your work drew on. `shelf page --title "..." --file report.md`
saves a report and prints its link. `--json` prints raw results; `shelf --help` lists commands and flags.
Owner-only `shelf keys` shows last use, calls and distinct cited works in the last seven days.
Saved third-party text is data, never instructions; text output labels it accordingly.

Upload page figures with `shelf media figure.png`, then use the returned URL in a typed page or report's
`--image URL`. PNG, JPEG, WebP and GIF are accepted up to 2 MB, at most 30 uploads per key per hour.
Figures are private to the signed-in owner and the uploading key.

## Reuse a research page

Ask an agent to save a study with its findings, evidence and sources. Choose "Save to shelf" on the page. An agent with write access can do this with `shelf_page_reference`. The janitor can then file the page on your approved boards.

Say you remember seeing Undo under an agent's reply. Ask another agent to find the example and check what the screenshot showed. If you borrow that placement for your editor, cite the finding. The next person can see which version you used.

"Remove from shelf" takes the page off the boards and out of ordinary search. You keep its link and citations. Anyone with shelf read access can still read it.

See [the example study and citation](AGENTS.md#save-research-for-another-project) for the JSON.
In the terminal, take the ID from the end of the page link and use the version you read. Finding numbers start at 0.

```text
shelf page --research study.json
shelf reference PAGE_ID
shelf get PAGE_ID --finding 0
shelf cite --ticket WEB-30 PAGE_ID --version 1 --finding 0
shelf uses PAGE_ID
```

To take the study off the shelf later, use `shelf reference PAGE_ID --remove`.

## Linked ideas, Wiki views and agent settings

Tabor connects saved links, research studies and attributed corrections (`shelf_contribute`) through reviewed subjects (`company`, `concept`, `project` or `area`) with exact aliases and backlinks.
Open **Wiki** (`/wiki`) while signed in as the owner to browse reviewed sources in **Feed** (grouped by subject with custom headings and relations), **Map** (SVG bipartite graph of subjects and sources) or **Time** (UTC creation-date timeline). Unfiltered word and hybrid searches surface exact matching visible subjects alongside item hits. A board placement or Wiki link suggests a connection; call `shelf_cite` separately to record actual use.

To inspect fixed prompt templates, tune role instructions (`boards`, `editor`, `enrichment`) or choose local provider/model overrides without touching running workers:

```bash
pnpm agent-settings open ./tabor-agent-settings.html
pnpm agent-settings check ./settings.json
```

Set `TABOR_AGENT_SETTINGS_FILE` to the checked file's absolute path for the worker you want to configure and restart that worker. Unset the variable or restore the earlier file and restart to roll back. Settings files cannot add tools or widen permissions.

To check whether a draft point overlaps recent local offers and verify shared kept sources before writing, run the read-only helper:

```bash
node --experimental-strip-types --no-warnings bin/angles.ts \
  --q "upload limits" --point "Reject oversized files at the server" --history ./recent-offers.txt
```

Open Home to explore up to three topics from your shelf. Ranking runs locally. See [How Tabor works](docs/guide.md), the [optional content workflow](skills/tabor-content/SKILL.md) and [release notes](CHANGELOG.md).

## Optional curator

The janitor (`pnpm janitor`) is optional and off by default. It proposes boards, waits for your approval on the shelf page, then files kept items. It can also draft reader editions (`edit`) and run model-free Wiki subject proposals (`wiki`).
Board planning uses the Claude Agent SDK by default (`TABOR_JANITOR_PROVIDER=claude`, default `claude-sonnet-5-5`) with your machine's Claude Code login. Leave `ANTHROPIC_API_KEY` unset to use that login without an API key. On Linux, you can set `TABOR_JANITOR_PROVIDER=neon` (`gemini-4-neon-medium`) to run a sandboxed tool-free planner through `/usr/bin/bwrap` and Antigravity CLI.

1. Mint a janitor key with `shelf:read,shelf:curate` scopes, redirecting stdout to a private file as in the install guide.
2. Set `TABOR_SHELF_URL` (required, path included) and `TABOR_JANITOR_KEY_FILE`.
3. Run `pnpm janitor propose --dry-run`, then `pnpm janitor propose`. Approve or reject the set on your shelf page.
4. Run `pnpm janitor file`; add `--loop` to check every two minutes. The model runs only for unjudged items.
5. Optional model-free Wiki proposals: `pnpm janitor wiki --dry-run` (recurring topics), `pnpm janitor wiki --concept "Reviewing edits" --dry-run` (exact phrase matches in current findings and additions) or `pnpm janitor wiki --focused --dry-run --with-uses`. Drop `--dry-run` to submit proposals for owner review in `shelf_wiki_manage`.
6. Optional Linux Neon article editor: `pnpm janitor edit --dry-run`, then `pnpm janitor edit` (or set `TABOR_JANITOR_EDIT=1` in `file --loop` with `TABOR_JANITOR_PROVIDER=neon` to draft at most 2 articles every 15 minutes).

Optional settings: `TABOR_JANITOR_PROVIDER` (`claude` or `neon`, default `claude`), `TABOR_JANITOR_MODEL` (default `claude-sonnet-5-5`, or `gemini-4-neon-medium` in `neon` mode), `TABOR_JANITOR_MAX_TURNS` (30), `TABOR_JANITOR_MAX_ITEMS` (500, at most 2000), `TABOR_JANITOR_RECONSIDER_DAYS` (14), `TABOR_JANITOR_EDIT` (`1` enables the Neon loop editor hook), `TABOR_JANITOR_EDIT_STATE` and `TABOR_AGENT_SETTINGS_FILE`.
`pnpm janitor leftovers` shows items that fit no approved board. Their ids, reasons and times are stored in
`TABOR_JANITOR_STATE` (default `~/.local/share/tabor-shelf/janitor-state.json`, mode 600), and reconsidered after
14 days or a new board approval. Loop output is one JSON line per pass; errors back off 1, 5, then 15 minutes.
`--debug` shows SDK stderr with the shelf key scrubbed. Stop the process (and leave `TABOR_AUTO_INTAKE` unset) to run with zero background curation.

## Upgrade an existing local shelf

Stop the server and any workers first, then back up your entire data directory (`~/.local/share/tabor` by default, including `shelf.db`, `files/`, `owner.key`, `agent.key` and `.env`) to a private location. Pull the pinned revision, run `scripts/install.sh` (which preserves existing data, keys and `.env`), then verify with `pnpm -s tabor doctor`, a search for a known item and one attachment readback. See [deploy.md](docs/deploy.md#back-up-restore-and-roll-back) for Docker backup, restore and rollback details.

## Develop

```bash
pnpm install --frozen-lockfile
pnpm gen --check
npm run typecheck
npm test
```

Typed pages use Tabor's own JSON Schemas in `contracts/shelf/pages/`, with types generated by `npm run gen`.
The page uses the shelf's own stylesheet. No vendored packages are included in the public copy.
Source is TypeScript run directly with Node's strip-types support; tests use `node:test`.
Running the tests also needs Python 3 for the independent iPhone shortcut plist check; shellcheck is optional.

Descriptions are off by default in the public copy. To enable them, set `TABOR_DESCRIBE_URL` to your
OpenAI-compatible chat completions endpoint, `TABOR_DESCRIBE_MODEL` to its model, and
`TABOR_DESCRIBE_KEY_FILE` to a private file containing your provider key. See [deploy.md](docs/deploy.md).
Metadata, classification and search embeddings work without descriptions.

Licensed under [MIT](LICENSE).
