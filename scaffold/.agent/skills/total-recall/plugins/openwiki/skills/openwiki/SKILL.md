---
name: openwiki
description: "Multi-repo knowledge graph and documentation wiki engine for Total Recall."
version: 0.5.1
repo_scoped: false
---

# OpenWiki

Multi-repo knowledge graph and documentation wiki engine for Total Recall.

## When to Use

Use the `openwiki` Total Recall plugin (`total-recall openwiki`) instead of ad-hoc scripts or raw commands whenever working on openwiki tasks.

## How wikis are written

Wiki pages are written by background Metaharness jobs (`meta-harness dispatch --background`) on included Claude/Codex usage. The harness and model come from the ai-models profile `openwiki/wiki`; OpenWiki stores no model, provider or credential.

- `refresh --apply` (and the nightly `auto-refresh`) first collects finished jobs, then starts one job per stale wiki, two at a time.
- Incremental refresh jobs use a 3 million token limit in Metaharness. Failed and limited jobs retain their receipts and the last accepted pages.
- Before starting jobs the run reads the Metaharness circuit breaker (`meta-harness alerts check --dry-run`): while it is open nothing starts, and otherwise only as many jobs start as the hour's remaining background token budget covers at 3 million each. A job Metaharness refused before launch is collected as not started; it holds nothing and is selected again.
- A job's result is accepted only if it changed files under `openwiki/` alone, every changed page has `title` and `description` front matter, and an update deleted no page. Accepted pages and the markers are committed on their own (`Refresh OpenWiki pages …`); other uncommitted work in the checkout is left as it was. A rejected result stays on its `meta-harness/dispatch-*` branch.
- `generate --repo <name>` starts a job that creates a wiki; the next `refresh --repo <name> --apply` collects it.
- Change the model with `total-recall ai-models profile set --app openwiki --use wiki --provider <openai|anthropic> --model <model> --verify`. Change how long one job may run with `total-recall openwiki config set timeout_ms <ms>` (up to 5400000).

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
total-recall openwiki schedule  # Choose the node for the nightly refresh and show the job harness and model
total-recall openwiki exclude  # List, add or remove repositories the refresh never touches
total-recall openwiki config  # Show or set the wiki job timeout
```
