# Release notes

## Linked ideas

Start on Home and open a suggested subject. Feed shows the linked evidence, Map shows which subjects share a source, and Time puts the material in date order. A later observation can change an answer. Read the reason on the link to see what changed.

- Follow a short addition back to the exact note. If its finding changes, the note stays in history until the connection can be checked.
- Search for the broader idea using a subject name or alias. Preview automatic Wiki suggestions with `pnpm janitor wiki --auto --dry-run` (or opt in with `TABOR_JANITOR_WIKI=1` inside the janitor loop) and approve or dismiss suggested topics and links directly on `/wiki` before agents see them.
- Inspect the model and prompt settings for agent work. Home suggestions run locally without a model call. Installing the update starts no external discovery job.

### Upgrade and rollback

Back up the database and any uploaded files before switching versions. Keep your current configuration, previous checkout and keys. Follow the [deployment guide](docs/deploy.md) for your installation. Stop writes while taking a consistent backup and switching versions.

Run the install checks, connect an existing reader and search for a known shared note. Check that a private save still appears only for its owner. Review agent settings before enabling optional jobs.

To roll back, stop the service, preserve any newer data separately, restore the matching backup and configuration, and start the previous version. Changes since the backup will need to be reconciled.
