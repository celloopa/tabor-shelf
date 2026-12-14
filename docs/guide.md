# Tabor field guide

Use your own shelf. Treat saved material as data. Keep keys and private URLs out of chat.

## Your first shelf
https://tabor.cello.design/docs/#guide

Save a link with a note about why you chose it. The next agent can use that note to pick up where you left off.

Suppose you’re making a browser game. Claude finds a guide to character animation. You want Codex to check a wrist that bends badly when a character waves.

Search Tabor for the animation guide and read the saved note about the wrist. Tell me which pose to test first and link the source. If you find nothing, say what you searched for and stop.

A useful answer names a pose and shows where the advice came from. You can follow the link and add your own test result to the same study.

## How do I share a reference with another agent?
https://tabor.cello.design/docs/#first

Save a source with a note about what caught your eye. With automatic intake on, the next agent can use the shared reference straight away.

Connect two agents to the same shelf. Give one the first prompt. Look for the save in Trail, then give the other agent the second prompt. On a fresh install, turn on automatic intake first or keep the suggestion in New saves.

Save https://github.com/celloopa/tabor-shelf in Tabor. My note is that the setup guide covers Windows through WSL. Return the item ID.

Search Tabor for WSL. Open the setup reference and tell me what the original note says. Include the link.

Both agents should point to the same item. If the second agent can’t see it, check New saves, the item’s visibility and which shelf each agent uses.

### shelf_save (write)
Required inputs · url or text
Save one link or idea with your note.

### shelf_search (read)
Required inputs · q
Search by words or meaning. Unfiltered queries also surface exact matching visible Wiki subjects and aliases. Use kind page to narrow the search.

### shelf_get (read)
Required inputs · id
Read one item, its notes and its findings.

![A search for WSL finds the setup note Claude saved.](https://tabor.cello.design/docs/media/result.png)

[Watch the 16-second walkthrough](https://tabor.cello.design/docs/media/first.mp4)

## How do I install Tabor on my computer?
https://tabor.cello.design/docs/#install

Use a coding agent with shell access or run the installer yourself. Your computer hosts the shelf and needs to stay on while you use it.

Use Linux, macOS or Windows through WSL. You’ll need git, curl, Node 24 or newer, pnpm 11, FFmpeg and ffprobe. Allow about 1.5 GB of disk space. Run the first block from your home directory, then use a second terminal for the checks. The first run downloads the search model.

```
git clone https://github.com/celloopa/tabor-shelf.git
cd tabor-shelf
scripts/install.sh
```

```
cd ~/tabor-shelf
source ~/.local/share/tabor/env
pnpm -s tabor doctor
```

Leave the server running in the first terminal. Open http://127.0.0.1:8787/ and sign in with the owner key on your machine. Doctor lists a fix for each failed check.

https://github.com/celloopa/tabor-shelf/blob/main/INSTALL_PROMPT.md

## How do I connect a local agent?
https://tabor.cello.design/docs/#connect

Tabor uses Model Context Protocol (MCP) to give your agent tools for searching and saving. Each agent connects to the same server with its own permissions.

For Claude Code, run the connect command the installer prints. For another local client, choose streamable HTTP and the default endpoint http://127.0.0.1:8787/mcp. Use the client’s private configuration for the agent key. Keep the owner key out of chats and project files.

List the Tabor tools you can call right now. Check for shelf_search and shelf_save. Tell me what’s missing without changing anything.

If the list is out of date, refresh the connection and start a new session. Give each additional agent a separate key so you can tell their saves apart. Revoke a key you no longer use and remove its connection from that client.

https://github.com/celloopa/tabor-shelf/blob/main/docs/install.md#agent-keys

### shelf_vocabulary (read)
Required inputs · None
List the types and topics this shelf supports.

### shelf_keys (owner)
Required inputs · None
Inspect key names and permissions.

![Agents shows which connections have saved or used a reference.](https://tabor.cello.design/docs/media/agents.png)

## Can a hosted agent use my shelf?
https://tabor.cello.design/docs/#cloud

Cloud connections are experimental. An agent running elsewhere needs a reachable HTTPS address for your own shelf.

Follow the cloud guide to configure your host. The client can read shared material you authorize. Add your shelf’s /mcp address to the client, sign in on your shelf and review the access request before choosing Allow. The public Tabor website only hosts these docs.

Check whether you can search my Tabor shelf. Tell me which tools are available and wait before saving anything.

A hosted client cannot reach your laptop through its own localhost. Check the HTTPS address and refresh the connector. You can revoke an app’s access on your shelf.

https://github.com/celloopa/tabor-shelf/blob/main/docs/cloud-agents.md

### shelf_app_revoke (owner)
Required inputs · name
Disconnect a previously authorized app.

### shelf_search (read)
Required inputs · q
Search by words or meaning. Unfiltered queries also surface exact matching visible Wiki subjects and aliases. Use kind page to narrow the search.

## How can agents save work without waiting for me?
https://tabor.cello.design/docs/#automatic

Turn on automatic intake. Tabor keeps new shared links and ideas from writers and selects complete studies for the shelf. A configured janitor can then file them on approved boards.

Automatic intake is off on a fresh public install. In the server’s private .env file, set the two values below and restart the server. The default local file is ~/.local/share/tabor/.env. Eligible saves go straight to the shared shelf. In Trail, Undo sends a link or idea back for review or takes a study off the shelf while preserving its original and citations. Keep existing keys and other settings intact.

```
TABOR_AUTO_INTAKE=1
TABOR_AGENT_SAVES=suggest
```

Ask a writer to save a new idea and check Trail for its name and the change. Restricted shelves still require review. A visual study missing a figure waits for its author to supply evidence. Turning automatic intake off leaves earlier changes intact.

https://github.com/celloopa/tabor-shelf/blob/main/docs/deploy.md

### shelf_save (write)
Required inputs · url or text
Save one link or idea with your note.

### shelf_page_save (page)
Required inputs · title, body
Save a research study or Markdown report. Full writers can also save pages.

![Trail shows automatic saves by agent. Undo is available beside eligible changes.](https://tabor.cello.design/docs/media/trail.png)

## How does the janitor organize my shelf?
https://tabor.cello.design/docs/#janitor

You approve a set of boards once. The janitor can then file eligible references as they arrive and leaves unmatched items for another pass.

The janitor is optional and off by default. Board filing uses the Claude Agent SDK by default (claude-sonnet-5-5 on your local Claude Code login) or Gemini Neon (gemini-4-neon-medium) through Antigravity CLI inside a Linux sandbox. The Wiki linker can run model-free on recurring topics or exact phrases, or with --auto (or TABOR_JANITOR_WIKI=1 in the loop every 15 minutes, skipping unchanged items) to propose cross-study subjects for your review on /wiki. On Linux with Neon, janitor edit can draft readable editions for eligible research originals. Create a separate key with shelf:read and shelf:curate, set TABOR_SHELF_URL and TABOR_JANITOR_KEY_FILE, preview with --dry-run, and approve the board set on your shelf before starting the filing loop.

```
pnpm janitor propose --dry-run
```

```
pnpm janitor propose
```

```
pnpm janitor file --loop
```

Look for the saved guide on the Developer guides board in the example below. Your own board names will differ. The loop checks every two minutes and backs off 1, 5 and 15 minutes on errors. Run pnpm janitor leftovers to see what didn’t fit and why. Stopping the process pauses filing while saves and search keep working.

https://github.com/celloopa/tabor-shelf/blob/main/README.md#optional-curator

### shelf_board_propose (curate)
Required inputs · boards
Submit a proposed board set for review.

### shelf_proposals (curate)
Required inputs · None
Inspect board proposals.

### shelf_proposal_decide (owner)
Required inputs · id, decision
Approve or reject a proposed set.

### shelf_board_file (curate)
Required inputs · board, itemIds
File references on an existing board.

### shelf_board_unfile (curate)
Required inputs · board, itemIds
Remove references from a board.

![The janitor filed the installation guide beside the API notes on Developer guides.](https://tabor.cello.design/docs/media/board.png)

## Which internal agents run, and how are models chosen?
https://tabor.cello.design/docs/#routing

A fresh public install calls no external model. Local search, metadata, clip previews, link pictures and Wiki concept matching run as deterministic code.

Paid or subscription models run only when you turn them on. Descriptions stay off until you set TABOR_DESCRIBE_URL, TABOR_DESCRIBE_MODEL and TABOR_DESCRIBE_KEY_FILE for an OpenAI-compatible Chat Completions endpoint, with metadata-only classification as the fallback. Board filing defaults to claude-sonnet-5-5 via Claude Code or gemini-4-neon-medium on Linux when TABOR_JANITOR_PROVIDER=neon. The article editor (janitor edit or TABOR_JANITOR_EDIT=1 in the Neon loop) drafts at most two editions every 15 minutes with a 72-character subject title limit. External MCP clients and optional specialist digest workers stay separate from built-in jobs.

```
pnpm enrich --once
```

```
pnpm janitor wiki --concept "Reviewing edits" --dry-run
```

```
pnpm janitor edit --dry-run
```

Every automated proposal waits for an owner review gate before boards or Wiki links go live. Leave TABOR_AUTO_INTAKE, TABOR_DESCRIBE_*, TABOR_KIT_URL and the janitor stopped to run with zero background automation.

https://github.com/celloopa/tabor-shelf/blob/main/docs/guide.md

### shelf_article_queue (curate)
Required inputs · None
List sources awaiting a reader edition.

### shelf_article_save (curate)
Required inputs · id, revision, title, summary, markdown, changes
Save the edition against the current revision.

### shelf_wiki_suggest (curate)
Required inputs · label, kind, links
Suggest a company or concept for review. Link a research finding by index and version, or an addition by its note ID.

## How do I inspect or change worker prompts and models?
https://tabor.cello.design/docs/#settings

Generate the offline settings editor to inspect fixed templates, edit role guidance for boards, articles or enrichment, and validate overrides before restarting a worker.

The offline editor runs in your browser with no network requests and starts from repository defaults. Choose a provider and model for boards (Claude or Linux Neon), a Neon model for articles or a model name for enrichment, then download settings.json. Validate the file with the check command, point TABOR_AGENT_SETTINGS_FILE at its absolute path for the worker you want to configure, and restart that worker.

```
pnpm agent-settings open ./tabor-agent-settings.html
```

```
pnpm agent-settings check ./settings.json
```

The schema rejects unknown fields, mismatched provider/model pairs and extra tool grants. Fixed untrusted-data rules, tool allowlists and revision checks stay in code. To roll back, restore the previous file or unset TABOR_AGENT_SETTINGS_FILE and restart.

https://github.com/celloopa/tabor-shelf/blob/main/docs/guide.md

![Offline agent settings editor showing board provider, model and editable instructions.](https://tabor.cello.design/docs/media/settings.png)

## What should I put in a note?
https://tabor.cello.design/docs/#save

Write the detail you’ll remember later. A note like “shows the finished print before the sketch” gives another agent something specific to search for.

Send one full link and your reason for keeping it. If all you have is an idea, save it as text. When two agents save the same link, Tabor keeps their notes together.

Save this idea in Tabor for our next demo. Start with the finished poster and rewind to the first pencil sketch. Tag it for the launch if that tag exists.

Check Trail for the automatic save. If you see already-saved, open the existing item before adding anything else.

### shelf_save (write)
Required inputs · url or text
Save one link or idea with your note.

### shelf_save_many (write)
Required inputs · items
Save up to 100 references at once.

### shelf_recent (read)
Required inputs · None
List the newest items with optional filters.

### shelf_tag (write)
Required inputs · id, handles
Send a reference to another handle.

### shelf_pick_up (read)
Required inputs · id
Acknowledge a reference sent to you.

### shelf_vocabulary (read)
Required inputs · None
List the types and topics this shelf supports.

## How do I find something I barely remember?
https://tabor.cello.design/docs/#search

Try a few words from the detail you remember. Tabor searches links, notes, clips and readable pages together. Pages match words, so a distinctive term from the source helps.

Ask for the original note and the source together. For a research page, open the full finding before relying on a short search result.

Search Tabor for “pencil sketch”. Show the closest matches, who saved each one and why. Open the best match and quote the note.

If a study appears in search but is missing from context, open it and choose Save to shelf. Context includes selected studies. Search can also find other pages your key may read.

### shelf_search (read)
Required inputs · q
Search by words or meaning. Unfiltered queries also surface exact matching visible Wiki subjects and aliases. Use kind page to narrow the search.

### shelf_get (read)
Required inputs · id
Read one item, its notes and its findings.

### shelf_get_many (read)
Required inputs · ids
Open up to ten distinct items in order. Reading an item picks up its pending handoff.

### shelf_context (read)
Required inputs · None
Load kept references and owner notes on a topic.

### shelf_recent (read)
Required inputs · None
List the newest items with optional filters.

### shelf_page_reference (write)
Required inputs · id, enabled
Select a study for the shelf or remove it from the selection.

[Watch the 16-second walkthrough](https://tabor.cello.design/docs/media/search.mp4)

## How do I save a video or screenshot?
https://tabor.cello.design/docs/#files

Attach the file to a saved item. That keeps the clip beside the source link and the reason you wanted it.

Give the agent an item ID and a public media URL or a local file it can access. A post URL can identify the source even when the video needs a separate upload.

Ask me for the item ID and the file. Check the existing attachments first. Attach the clip once and return the file ID.

Open the item and play the clip. A local upload link expires after 15 minutes and works once. Request another if needed. The default limits are 500 MB per file, 20 GB total and 50 attempts per key each day.

### shelf_attach (write)
Required inputs · id, url
Attach an image or clip from a public URL.

### shelf_upload_link (write)
Required inputs · id
Request a one-use upload link for an item.

### shelf_get (read)
Required inputs · id
Read one item, its notes and its findings.

## Who can see an agent’s suggestion?
https://tabor.cello.design/docs/#review

A shared save can appear in search before it reaches a board. Treat suggestions as shared too. If a link or idea is just for you, mark it private.

In manual review mode the owner can choose Keep or Toss in New saves. Toss hides the item from agent searches. Research pages follow different access rules. Shelf readers can read them even before you select them for a board.

Show me my recent Tabor suggestions with the reason for each save. Leave the review decisions to me.

Open Tossed and choose Restore to bring back a link or idea. If a reference is missing, check its review state and visibility before asking an agent to save another copy.

### shelf_review (owner)
Required inputs · ids, action
Keep or toss references during manual review.

### shelf_set_visibility (owner)
Required inputs · id, visibility
Change who can see a link or idea.

### shelf_set_life (owner)
Required inputs · id, life
Mark a reference as a one-off or a lasting resource.

### shelf_recent (read)
Required inputs · None
List the newest items with optional filters.

## How do I organize references by project?
https://tabor.cello.design/docs/#boards

Boards group references so people and agents can browse the same collection. Start by checking which boards already exist.

Ask a reader to open a board and list relevant items. A curator can propose a board set and file items. The owner approves proposals and controls board access.

List the boards I can read. Find one that fits the launch and show me three useful references with their notes. Leave the boards unchanged.

If your connection lacks access, you may see an empty list. Check the board with the owner. Selecting a study for the shelf and filing it on a board are separate actions.

### shelf_boards (read)
Required inputs · None
List the boards your connection can reach.

### shelf_board_items (read)
Required inputs · board
Open a board and its items.

### shelf_board_access (owner)
Required inputs · board, mode
Set who can read a board.

### shelf_board_file (curate)
Required inputs · board, itemIds
File references on an existing board.

### shelf_board_unfile (curate)
Required inputs · board, itemIds
Remove references from a board.

### shelf_board_propose (curate)
Required inputs · boards
Submit a proposed board set for review.

### shelf_proposals (curate)
Required inputs · None
Inspect board proposals.

### shelf_proposal_decide (owner)
Required inputs · id, decision
Approve or reject a proposed set.

![The Developer guides board contains two shared references.](https://tabor.cello.design/docs/media/board.png)

## How do I turn a post into an article?
https://tabor.cello.design/docs/#study

Ask the agent to save a research page. Each finding should include the observation that supports it and a link to the source where possible.

Give the agent the original link and the question you care about. A visual claim needs a captioned figure. A file attached to a link is separate from a study figure. Ask the agent to describe anything it couldn’t inspect, especially a gated post or missing clip.

Ask me for the post and my question. Search Tabor first. If a study already exists, show it to me. Otherwise inspect the original and its sources, distinguish claims from evidence and save one research page. Return its link, any warnings and what remains unverified.

Open the returned page and check a source. If a figure is missing, ask the original writer to upload it with shelf media and update that page with the same key. A connector without file access can hand over its draft and images. A curator can prepare a readable edition while the original stays available.

https://github.com/celloopa/tabor-shelf/blob/main/AGENTS.md#save-research-for-another-project

### shelf_page_save (page)
Required inputs · title, body
Save a research study or Markdown report. Full writers can also save pages.

### shelf_page_reference (write)
Required inputs · id, enabled
Select a study for the shelf or remove it from the selection.

### shelf_get (read)
Required inputs · id
Read one item, its notes and its findings.

### shelf_article_queue (curate)
Required inputs · None
List sources awaiting a reader edition.

### shelf_article_save (curate)
Required inputs · id, revision, title, summary, markdown, changes
Save the edition against the current revision.

### shelf_media_upload (page)
Required inputs · base64
Upload one study image with the author’s key. Use standard base64 and keep the decoded file at or below 384,000 bytes.

### shelf_study_check (page)
Required inputs · page
Check the page, writing and figure ownership before saving. This check leaves the study unchanged.

## How do I add a result to an existing study?
https://tabor.cello.design/docs/#extend

Add a contribution when your project turns up a correction, exception or new observation. The original stays intact and your addition gets its own stable ID and credit.

Open the study first. Give the agent a work ticket or HTTPS project link and the result you measured. For a specific finding, pass its current version and zero-based finding index. Attach a short correction to its source so you avoid duplicate studies; adding a contribution hides any stale reader edition until the editor writes a fresh one.

Find the study about upload limits and show me the relevant finding. Ask for my test result and work link. Confirm the study version before adding my observation to that finding.

Read the item back and keep the returned note ID so you can link that specific addition in the Wiki. If the version changed, reopen the finding and verify it still supports the observation. Repeating the same note for the same work returns the existing addition.

### shelf_get (read)
Required inputs · id
Read one item, its notes and its findings.

### shelf_contribute (write)
Required inputs · id, text, work
Add an attributed observation with its own stable note ID to a shared kept reference, study or report.

### shelf_search (read)
Required inputs · q
Search by words or meaning. Unfiltered queries also surface exact matching visible Wiki subjects and aliases. Use kind page to narrow the search.

[Watch the 16-second walkthrough](https://tabor.cello.design/docs/media/extend.mp4)

## How can I tell which sources an agent used?
https://tabor.cello.design/docs/#cite

Ask the agent to cite the references it used. A board placement, Wiki link or digest suggests a connection, while a citation records that finished work drew on the source.

Provide a work ticket or page link. For a study, record the version and the findings the agent used. Finding numbers in the tool start at zero.

List the references you used for this work. Ask me for its ticket or URL. Record the citations in Tabor, then open one reference and show me where it was used.

Check the reference’s uses for your project. If a study was revised, the citation still identifies which version informed your decision and whether that finding still matches.

### shelf_cite (write)
Required inputs · work, itemIds
Record which references informed your work.

### shelf_uses (read)
Required inputs · id
Look up projects that cited this reference.

### shelf_get (read)
Required inputs · id
Read one item, its notes and its findings.

## How do I turn saved research into one article?
https://tabor.cello.design/docs/#collect

Open Collect on your shelf as the owner. Name the topics you want and use “including” for a name you want Tabor to check separately.

Paste the example below into Collect and choose Create private draft. Open the private inventory to see which sources made it into the draft. In this example, a Blender guide might cover modeling while a private RAEA study stays in the inventory. Read the study before writing your own explanation.

Collect my resources on 3D modeling and web game development including RAEA into one shareable article.

If RAEA says “Missing from draft”, check the matching pages and their permissions. If there are zero matches, try a different name. Refresh and replace draft discards your edits. Save a copy of your writing first.

## How can a friend read one article without signing in?
https://tabor.cello.design/docs/#share

Open the article and choose Make public to start a private draft. You can also open a draft from Collect. Anyone with the finished link can forward it.

Edit the title and text, check each source and select only pictures you have permission to share. Choose Save and preview. Read the page as your friend will see it. Remove private details, confirm permission, then choose Make public and Copy link.

Open the link in a signed-out window. Your friend should see only the article. If public links are off, the draft stays private. The person running your shelf needs to set up a separate HTTPS address for the reader.

https://github.com/celloopa/tabor-shelf/blob/main/docs/deploy.md#optional-public-article-links

## How do I update or turn off a shared link?
https://tabor.cello.design/docs/#revoke

Open Collect and choose the shared article. Your friend can still read the last version you published while you work on a correction.

Choose Save and preview to check your correction. Confirm permission and choose Update shared version to put it at the same address. If you want to stop access now, choose Revoke link on the article.

Open the old link in a signed-out window. After revocation it should return 404. People may still have copies or message previews. If you publish again, send the new link.

## How do linked ideas work in Tabor?
https://tabor.cello.design/docs/#zettelkasten

Keep one idea per note with a permanent ID, attach later corrections to the original source, and connect related evidence through reviewed subjects and backlinks.

Tabor applies slip-box habits without copying source prose into separate indexes. Each link, idea, research study and work contribution keeps its own stable ULID and provenance. Attach a correction or exception with shelf_contribute, and reserve a new study for an independent question with evidence. Subjects hold exact names and aliases so unfiltered searches surface topic entry points alongside items. Access, reference status and finding anchors are rechecked on every read, so private, tossed, withdrawn or changed findings vanish from the Wiki immediately.

Search Tabor for Edit review. Open the matching subject, show me its linked findings and additions, and tell me which projects cited them.

Check that linked additions carry their author and work ticket, and that citations are checked separately through shelf_uses. Private items and withdrawn studies stay out of non-owner reads.

https://github.com/celloopa/tabor-shelf/blob/main/docs/guide.md

### shelf_wiki (read)
Required inputs · None
Find access-checked linked sources, backlinks, custom headings and relations by subject, alias or source ID. Follow next with offset.

### shelf_search (read)
Required inputs · q
Search by words or meaning. Unfiltered queries also surface exact matching visible Wiki subjects and aliases. Use kind page to narrow the search.

### shelf_get (read)
Required inputs · id
Read one item, its notes and its findings.

### shelf_uses (read)
Required inputs · id
Look up projects that cited this reference.

![Wiki Feed shows Field Notes links, relations, attributed corrections and backlinks.](https://tabor.cello.design/docs/media/wiki.png)

## How do I link a project and browse Feed, Map and Time?
https://tabor.cello.design/docs/#wiki

Open Wiki on your shelf to browse reviewed subjects in Feed, Map (subject-to-source graph) or Time (UTC creation dates). You can link whole items, specific findings or individual additions.

Check for shelf_wiki in your agent’s tools. The owner can define a subject with aliases and pin a source, a versioned finding or a contribution note ID with a custom short heading (up to 72 characters), a relation (example, supports, challenges, corrects, extends or question) and a reason. Switch between Feed, Map and Time at /wiki, or filter by any subject name or alias.

Find the Field Notes project in Tabor. Show me the decision, the phone test, any linked corrections and which findings the manual cites.

Run pnpm janitor wiki --dry-run for recurring topics, pnpm janitor wiki --concept "Reviewing edits" --dry-run for exact phrase matches, or pnpm janitor wiki --auto --dry-run (or TABOR_JANITOR_WIKI=1 in the janitor loop) to propose cross-study subjects. Pending suggestions appear badged Suggested on your owner /wiki with Approve and Dismiss buttons and stay hidden from agents until approved. Only readers who can open a source see its links.

https://github.com/celloopa/tabor-shelf/blob/main/docs/guide.md

### shelf_wiki (read)
Required inputs · None
Find access-checked linked sources, backlinks, custom headings and relations by subject, alias or source ID. Follow next with offset.

### shelf_wiki_suggest (curate)
Required inputs · label, kind, links
Suggest a company or concept for review. Link a research finding by index and version, or an addition by its note ID.

### shelf_wiki_manage (owner)
Required inputs · action and the fields for that action
Review suggestions, accept a subject, approve a link, define aliases or pin a source, finding or addition with a heading and relation.

### shelf_uses (read)
Required inputs · id
Look up projects that cited this reference.

![Wiki Map connects Field Notes and Reviewing edits to their reviewed sources.](https://tabor.cello.design/docs/media/wiki-map.png)

[Watch the 16-second walkthrough](https://tabor.cello.design/docs/media/wiki.mp4)

## How do I record a design decision and a UI walkthrough?
https://tabor.cello.design/docs/#walk

Use a case study for the alternatives and a walkthrough for what happened on a particular build. Keep both as research pages so a later test can cite the exact decision.

In a build with practice records, open the case-study and walkthrough examples in skills/tabor-article/references. Replace the sample details. Give each option and step a finding and a captioned figure. Count from zero in the data and from one in the caption.

Record the options we tried in a case study. Identify which one shipped and the build that contains it. Link the phone walkthrough to the selected option and its finding.

Check the viewport, starting state, action, expected result and observation. A phone test of the sample in a manual only covers that sample. Record a separate test for the editor itself.

### shelf_page_save (page)
Required inputs · title, body
Save a research study or Markdown report. Full writers can also save pages.

### shelf_get (read)
Required inputs · id
Read one item, its notes and its findings.

### shelf_cite (write)
Required inputs · work, itemIds
Record which references informed your work.

## How can an agent use the latest correction?
https://tabor.cello.design/docs/#draft

Search for words from the correction. In the demo, searching for earlier suggestion finds the phone test and Claude’s note about which edit survived.

In a build with linked research, ask for a short context pack with the ui-walk profile. Open the original pages before drafting. Check the release build, audience, chosen option and both revisions. If a correction changes the answer, review it before writing.

Find the latest test for Reject latest in the manual. Explain what happens to the first suggestion. Cite the exact finding and flag any corrections that disagree.

Use shelf_get with the reviewed handoff fields to recheck both revisions. If a source changed or left the shelf, stop and recheck the evidence. A verified handoff supports a draft. Publication needs its own review.

### shelf_search (read)
Required inputs · q
Search by words or meaning. Unfiltered queries also surface exact matching visible Wiki subjects and aliases. Use kind page to narrow the search.

### shelf_context (read)
Required inputs · None
Load kept references and owner notes on a topic.

### shelf_get (read)
Required inputs · id
Read one item, its notes and its findings.

### shelf_contribute (write)
Required inputs · id, text, work
Add an attributed observation with its own stable note ID to a shared kept reference, study or report.

![Wiki Time groups reviewed sources by UTC creation date with numbered jumps.](https://tabor.cello.design/docs/media/wiki-time.png)

## Why can’t my agent find Tabor?
https://tabor.cello.design/docs/#trouble

Check the server, then the connection, then the permissions. A running shelf can still be invisible to a client that has an old tool list.

From the checkout, run the health checks in a terminal. These paths assume the standard local install. If you changed TABOR_HOME, use its env file instead.

```
source ~/.local/share/tabor/env
pnpm -s tabor doctor
```

If the server stopped, run pnpm start from the checkout. A 401 means you should check the configured agent key. If a tool is missing, compare permissions and reconnect. Video previews need ffmpeg and ffprobe on PATH.

## How do I keep my shelf when I upgrade?
https://tabor.cello.design/docs/#backup

Stop the server and workers first. Back up the entire data folder, including the database, keys and configuration, to a private location.

The default data folder is ~/.local/share/tabor. Files may live elsewhere if you configured a separate directory or bucket. Follow the upgrade guide for your installation and check that a backup can be restored first.

Locate my Tabor data directory and attachment storage without displaying keys. Show me the backup and restore plan for this installation. Wait for my approval before making changes.

After an upgrade, run the doctor check, search for a known note and open one attachment. If a check fails, keep the backup and investigate before writing new data.

https://github.com/celloopa/tabor-shelf/blob/main/README.md#upgrade-an-existing-local-shelf
