---
name: total-recall
description: Operate Total Recall memory, instructions, plugin discovery and runtime; route auth/secrets, OpenWiki, CRM and mesh work to their owning plugins.
metadata:
  version: "3.39.1"
  source: total-recall-brain
---

# Total Recall

Use Total Recall for every task in every session.

## Start

Run `total-recall tr-preflight --ack --task "<task>" --action read,edit,test` alone. Read every capsule part and require `ready:true`. Never trim rules. Refresh on new instructions, action, repository, rules or skill changes, compaction, clear or expiry (30 minutes per session and repository). Load pending rules with `total-recall context --skill <id>`. Follow denial repairs. Keep consult, preflight and search commands standalone. Never bypass gates or edit control files.

## Work efficiently

- Define an observable result. Reproduce bugs. Measure optimizations against the same baseline, including retries and tool output. Minimize total cost per verified outcome.
- Start with `total-recall project-manager status` and the tracker. Use `total-recall recall "<topic>" --local` before decisions. Reuse current evidence. Consult before broad searches. Use `total-recall fs grep "<text>" [paths]` and `total-recall fs read <path> --lines A-B`. Read only relevant symbols, callers and tests. Expand for gaps, conflicts or risk.
- Prefer the owning Total Recall CLI and plugins. Before building check `total-recall --help`, `total-recall plugin library` and owner help. Reuse commands. Register repeated workflows with `total-recall composable-cli create` and verify with `total-recall composable-cli test`.
- Make the simplest complete change. Inspect the diff. Run focused checks then required gates in background on the sanctioned node. Verify source, exit status and actual results. Read summaries first, retain full failures and investigate before retrying. Clean up owned jobs.
- Use plain, ASD-STE100-inspired English for replies, prompts, CLI summaries and rules. Name the actor. Use active voice, short sentences and one term per concept. Put conditions before actions. Preserve exact identifiers, negations, warnings and uncertainty. Lead with result, proof and limits. Skip narration and log dumps. Use a small example or diagram if it explains more clearly than prose.

## Ownership

Use `total-recall project-manager run` for jobs. Work directly when paused. Read and maintain AUDIT, PRD, ARCHITECTURE, DEVELOPMENT_PLAN and PROJECT_TRACKER before edits. Record evidence with `total-recall project-manager log`. Flag problems from the owning checkout with `total-recall flag "<problem and evidence>"`. Verify review, release and deployment separately. Respect authorization and recheck stale reviews against current HEAD.

Use only the CLI for canonical SSSS memory. Save durable learning with `total-recall remember`, correct with `total-recall edit` and rebuild with `total-recall compile`. Keep brains separate. Never expose credentials or substitute providers. Core owns memory and loading. Plugins own features, settings, UI and tests. Check cached official harness docs with `total-recall meta-harness docs-search` and docs-read, then verify missing or stale facts online.

Read only the relevant reference and keep changes synchronized through Skill Manager and the authorized scaffold release.
[Memory](references/memory.md) · [Auth and secrets](references/auth.md) · [OpenWiki](references/openwiki.md) · [Mesh](references/mesh.md) · [Plugins](references/plugins.md) · [Security](references/security.md) · [Operations](references/operations.md)
