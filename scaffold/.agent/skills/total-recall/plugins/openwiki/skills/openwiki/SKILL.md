---
name: openwiki
description: "Multi-repo knowledge graph and documentation wiki engine for Total Recall."
version: 0.5.6
repo_scoped: false
---

# OpenWiki

Multi-repo knowledge graph and documentation wiki engine for Total Recall.

## When to Use

Use the `openwiki` Total Recall plugin (`total-recall openwiki`) instead of ad-hoc scripts or raw commands whenever working on openwiki tasks.

## Which repositories get a wiki

OpenWiki documents only repositories the user owns. Never generate a wiki for a third-party clone, a fork of an upstream project, a backup or a test probe. Put each of those on the exclude list with `total-recall openwiki exclude <name|absolute path>`. Refresh skips excluded repositories, and `generate` refuses them until `exclude <name> --remove`.

Registering a repository with Total Recall gives it a brain. To start generating its wiki, run `total-recall openwiki generate --repo <name>`. Refresh, including nightly and forced runs, starts update jobs only for finished wikis. It can collect the result of an initial generation started by `generate`.

## How wikis are written

OpenWiki uses Metaharness for all model tasks. `generate`, `refresh --apply`, and nightly `auto-refresh` all start jobs with `total-recall meta-harness orchestrate "<task>" --execute --background --json`. Metaharness chooses the harness and the model on the included plans; OpenWiki names neither and keeps no ai-models profile. The job's receipt and commit message record what Metaharness chose.

Source code and tests are the authority over a wiki page. A page is written from the repository's real files: a wiki job, and an agent asked to write or correct a page by hand, reads the files the page describes before writing and states only what they show.

`generate --repo <name>` starts an initial generation if the repository has no wiki or if you pass `--force`. Otherwise, it starts an update. Once the job finishes, `refresh --repo <name> --apply` can collect it. A job awaiting collection blocks another job for the same wiki.

`refresh` reports staleness by default. With `--apply`, it collects finished jobs before starting background updates for due wikis, with two concurrent jobs by default. Nightly `auto-refresh` uses the same apply path and stays idle until you choose its node with `schedule --node <mesh hostname|self>`. Ordinary refreshes wait six hours from the previous attempt's start, including after failures or interruptions. `refresh --force` bypasses that interval and the staleness check.

Update jobs have a 3 million token limit. Before dispatching updates, refresh checks the Metaharness circuit breaker with `meta-harness alerts check --dry-run --json`. An open breaker defers dispatch. When hourly token figures are available, refresh limits new jobs to the number that can fit at 3 million tokens each. A job refused before launch is recorded as `not-started` and can be selected again without a retry delay.

OpenWiki accepts a job's changes only under `openwiki/` and requires `title` and `description` front matter on changed Markdown pages. An update must preserve existing pages, and a new wiki needs `openwiki/quickstart.md`. A successful update with no changes marks the wiki current. OpenWiki commits accepted changes and its markers in a dedicated `Refresh OpenWiki pages …` commit. Failed jobs retain their receipts and the last accepted pages. Rejected changes remain on the job branch.

Set the per-job timeout with `total-recall openwiki config set timeout_ms <ms>`. The default is 30 minutes and the maximum is 90 minutes.

## Commands

```bash
total-recall openwiki --help
total-recall openwiki context  # Retrieve task-relevant wiki and explicitly linked source evidence with provenance and freshness
total-recall openwiki search  # Search evidence passages in workspace, registered-vault or mesh documentation hubs
total-recall openwiki graph  # Extract documentation link topology as JSON, Mermaid or DOT
total-recall openwiki generate  # Start a background wiki job for a registered repository or the current workspace
total-recall openwiki lint  # Inspect documentation links and orphaned hubs without rewriting files
total-recall openwiki status  # Show which OpenWiki subcommands are implemented and how wikis are generated
total-recall openwiki hubs  # List indexed OpenWiki hubs and page counts
total-recall openwiki ingest  # Ingest markdown documentation into the semantic knowledge graph
total-recall openwiki bootstrap  # Create missing OpenWiki documentation pages in explicit brain and project directories
total-recall openwiki probe  # Run HTTP 200 health verification probe
total-recall openwiki refresh  # Report stale wikis; --apply collects finished jobs and starts a job per stale wiki (openwiki/ only)
total-recall openwiki schedule  # Choose the node for the nightly refresh
total-recall openwiki exclude  # List, add or remove repositories the refresh never touches
total-recall openwiki config  # Show or set the wiki job timeout
```
