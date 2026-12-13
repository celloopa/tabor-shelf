# Tabor shelf

Save a reference with a note about why you liked it. Later, ask another agent to find it, show the evidence and cite the exact finding it used. Tabor keeps the link, your note and the work that came from it together on your computer or server.

**Try it with an agent.** [Copy the install prompt](INSTALL_PROMPT.md) into Claude Code, Codex or another agent with a shell. For manual setup, follow the steps below. The [agent guide](AGENTS.md) includes a sample study and three ways to use the shelf.

## What you can try

- Browse your boards by picture, open a clip with its duration and preview, or read an illustrated study alongside its sources.
- Search once across links, notes, clips and every page your key can read. Save a study to a board to use it again.
- Open Agents to see who saved a reference and who picked it up. Check the Trail to review automatic saves and undo eligible changes. [Automatic intake](docs/deploy.md) is off by default.

## Before you install

You need Linux or macOS (Windows through WSL), git, curl, **Node 24 or newer** (tested on 24 and 26) and **pnpm 11**.
No Node yet? Install it from [nodejs.org](https://nodejs.org) or with a version manager (`fnm install 24`), then install pnpm with `npm install -g pnpm@11` if needed.
Install FFmpeg for video previews and the doctor check. Both `ffmpeg` and `ffprobe` must be on PATH. See [install details](docs/install.md).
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
5. **Experimental cloud connections.** [OAuth setup](docs/cloud-agents.md) requires a public HTTPS address. The local setup works without a tunnel. End-to-end checks with hosted clients are still pending.

The data directory is `~/.local/share/tabor` (`$XDG_DATA_HOME/tabor` if set), or your `TABOR_HOME` override.
It holds `shelf.db`, `files/`, `models/`, `owner.key`, `agent.key`, `.env` and the shell settings `env`.
`TABOR_FILES_DIR` can put attachments on another disk; by default they sit beside the database in `files/`.
All four `TABOR_R2_*` values opt into your own private bucket. `TABOR_FILES=off` disables attachments.
To restart, run `pnpm start` (or `TABOR_HOME=/your/data/path pnpm start`); it loads the private runtime `.env`.

## Upgrade an existing local shelf

Stop the server and any workers. Back up the entire data directory, including keys, configuration and files, to a private location. Back up any separate file store too. Record the old commit with `git rev-parse HEAD`. In a clean checkout on the public main branch, run:

```bash
git pull --ff-only
scripts/install.sh --no-start
pnpm start
```

Use the same `TABOR_HOME` as before. The installer reuses your keys and applies pending database migrations. In a second terminal, source the same `env` file, run `pnpm -s tabor doctor`, then find an old save and play a clip. [Existing clips](docs/deploy.md#clip-previews) can take time to acquire previews. To roll back, stop the new server and restore the previous code and matching backup together. Saves made after the backup stay in the newer data directory.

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
Set `TABOR_SHELF_URL` to your shelf's address, including any base path, and `TABOR_SHELF_KEY_FILE` to your key file.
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

"Remove from shelf" takes the study off boards, out of ordinary recent results and out of context. Anyone with read access can still find it in search and open it. Its link and citations stay intact.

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

## Tell us how it went

If you try Tabor, open an issue on GitHub with your operating system, agent, time to first save and the first step where you had to guess. If it worked, tell us what you could find again. Leave out keys, private links, saved material and configuration files.

## Optional curator

The janitor (`pnpm janitor`) proposes boards, waits for your approval on the shelf page, then files kept items.
It uses the Claude Agent SDK and your machine's Claude Code login. Sign in with `claude`; leave
`ANTHROPIC_API_KEY` unset to use that subscription rather than an API key.

1. Mint a janitor key with `shelf:read,shelf:curate` scopes, redirecting stdout to a private file as in the install guide.
2. Set `TABOR_SHELF_URL` (required, path included) and `TABOR_JANITOR_KEY_FILE`.
3. Run `pnpm janitor propose --dry-run`, then `pnpm janitor propose`. Approve or reject the set on your shelf page.
4. Run `pnpm janitor file`; add `--loop` to check every two minutes. The model runs only for unjudged items.

Optional settings: `TABOR_JANITOR_MODEL` (default `claude-sonnet-5-5`), `TABOR_JANITOR_MAX_TURNS` (30),
`TABOR_JANITOR_MAX_ITEMS` (500, at most 2000), and `TABOR_JANITOR_RECONSIDER_DAYS` (14).
`pnpm janitor leftovers` shows items that fit no approved board. Their ids, reasons and times are stored in
`TABOR_JANITOR_STATE` (default `~/.local/share/tabor-shelf/janitor-state.json`, mode 600), and reconsidered after
14 days or a new board approval. Loop output is one JSON line per pass; errors back off 1, 5, then 15 minutes.
`--debug` shows SDK stderr with the shelf key scrubbed.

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
Running the tests also needs FFmpeg and Python 3 for the independent iPhone shortcut plist check; shellcheck is optional.

Descriptions are off by default in the public copy. To enable them, set `TABOR_DESCRIBE_URL` to your
OpenAI-compatible chat completions endpoint, `TABOR_DESCRIBE_MODEL` to its model, and
`TABOR_DESCRIBE_KEY_FILE` to a private file containing your provider key. See [deploy.md](docs/deploy.md).
Metadata, classification and search embeddings work without descriptions.

Licensed under [MIT](LICENSE).
