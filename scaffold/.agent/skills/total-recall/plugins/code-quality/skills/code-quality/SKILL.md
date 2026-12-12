---
name: code-quality
description: "Check fleet quality status, triage repository anomalies and run deterministic code-quality gates."
version: 0.4.6
repo_scoped: false
---

# Code Quality

Inspect quality evidence across the repositories registered on this node. Run deterministic gates and review lint or test findings in their owning repository.

## When to Use

Use the `code-quality` Total Recall plugin (`total-recall code-quality`) for fleet triage and repository gate work.

Every active repository must have a Total Recall project brain, SSSS and configured code-quality gates; passing tests alone is no substitute for gates. Creating or ensuring a project brain through `init --project`, `new` (it runs `init --project`), `brain ensure`, `brain register` or `plugin create` configures gates from the repository while this plugin is enabled, and never overwrites an existing gate list. Plain `init` without `--project` sets up no gates. At session start, report every repository without gates (`coverage`, `gate-status`) and set them up with `ensure`. When a repository cannot be covered, improve this shared plugin or the scaffold instead of working around it locally.

## Commands

```bash
total-recall code-quality --help
total-recall code-quality report  # Read the latest gate report or --review-diagnostics, with --json for machine output. Never starts a check
total-recall code-quality report --runs --json  # Read up to 20 private, durable gate run receipts
total-recall code-quality run --tier full  # Run every configured gate in the current checkout and persist the report
total-recall code-quality snapshot  # Copy the exact source under test (git file lists of this repo and linked plugin repos, secrets refused) to the test node, with a SHA-256 manifest
total-recall code-quality gate  # List, add or remove this repository's gates (validated, recorded in the project vault)
total-recall code-quality config  # Get, set, validate, check, rebuild or import the repo-layer config
total-recall code-quality detect  # Propose gates from the repository (--apply to record them)
total-recall code-quality init  # Create the repo-layer config from defaults, detection and prompts
total-recall code-quality ensure  # Set up gates where a repository has none (--all for active projects); never replaces a list
total-recall code-quality coverage  # Which registered repositories have gates, and how old their reports are
total-recall code-quality status --json  # Versioned node-local receipt with counts and anomaly totals
total-recall code-quality status --findings --json  # Authorized local triage with project names and report revisions
total-recall code-quality status --inventory --json  # Redacted Mesh sample with owner plugin inventory
total-recall code-quality fleet-watch --dry-run --json  # Probe Mesh without persisting or sending alerts
total-recall code-quality fleet-report --json  # Read the collector's saved SSSS status
total-recall code-quality repair --repo <path> --json  # Validate a repository's current repair eligibility
total-recall code-quality repair-watch --json  # Advance the authorized automatic repair queue
total-recall code-quality plugin-check  # Validate the plugin in this repository; exits 1 on a problem
total-recall code-quality gate-status  # One line: does this repository have gates, and did the last run pass
```

Use focused tests for the changed behavior and nearby regressions while you work. Run full suites and full gates through `total-recall code-quality run --tier full` whenever they are needed, without asking the operator: the plugin monitors the run. Reuse an existing passing full receipt when it matches the current clean revision, gate configuration, and sanctioned host.

The default `fast` tier runs only fast gates. Use `full` to run every configured gate. Start the one-shot gate in the background on the repository’s sanctioned machine and join it before using the result. The runner acquires its machine-wide lock before checks start. Leave an active lock to its owning run.

The runner monitors every gate itself. It counts as Metaharness managed load while it runs, so Metaharness admits fewer agent jobs. It stops a gate that prints nothing for `stallSeconds` (default 300) and reports it as stalled. It stops a gate when the one-minute load per core that the gate's own process tree does not account for stays above `monitor.maxLoadPerCore` (default 2) for `monitor.overloadSeconds` (default 120), and reports it as overloaded. Process-group attribution is an estimate, not an exact decomposition of the kernel load average. Load the gate's own children create is discounted: a full suite raises host load by design, and judging the raw host figure stops the very gate being measured. A gate whose own tree still drives the host past `monitor.maxHostLoadPerCore` is stopped anyway, so a runaway gate cannot take the host down. A stalled or overloaded gate exits 2 and is never a pass; read the reason and `overloadCause` in `report --json`, fix the cause and rerun.

A configured `remoteNode` or `TR_CODE_QUALITY_NODE` requires a matching local OS or Mesh identity for full gates. Read the tier, executing host, revision, skipped gates and verdict with `report --json`. Verify that the current checkout matches the recorded source and that the report is current. Use `report --runs --json` to retrieve the exact run receipt.

`plugin-check` compares the manifest release with the explicit version of the declared skill whose ID matches the plugin ID. It reads `metadata.version` first and falls back to top-level `version`. Legacy primary skills without either version still pass this check. Declare an imported skill under a distinct skill ID to preserve its upstream version. Every declared skill file must exist.

An empty active scope is `unobserved`. Missing paths or active evidence gaps yield `degraded`. A degraded receipt can be read successfully. A failed inventory operation exits nonzero. A failure may also carry stale evidence. Recheck the current source before using a stale failure to authorize repair. Keep the findings view private. The status operation reads cached reports and starts no gates.

The fleet collector uses authenticated Mesh access and the Plugin Manager inventory. It probes declared read-only status operations every 15 minutes. A valid structured reply records `responded`. A failed command records `failed`. An unsupported operation stays `unobserved`. Only Code Quality reports a versioned quality verdict in this sample. A cached row keeps its age and transport state after contact fails.

Set the expected always-on hosts with `fleet-watch --expect <host[,host]>` from the collector node. Place the task through Total Recall Automations. The selected task observes each minute and marks a required heartbeat missing at five minutes. Sleeping or unselected hosts retain explicit coverage states. `--notify` uses Operator Alerts for a missing heartbeat or its verified return.

Run gates on the sanctioned node before opening a repair case. Add `--execute` to dispatch a verified failure to Codex through Metaharness in an isolated worktree. One case reserves each failing revision and set of gates. After Metaharness finishes, run `repair --verify <case-id> --json` on that node. The command reruns the original tier and requires passing results for each originally failed gate on a new clean revision. Verified worktrees remain available to the repository owner for integration.

For automatic repair, use `repair-watch --allow <path[,path]>` on the sanctioned node and place the separate repair watcher task through Automations. The watcher uses one active case per collector and starts at most one case per hour. Only explicitly listed active registered checkouts are eligible. An empty allow list disables new repair dispatches. An uncertain launch requires operator reconciliation before the watcher advances.
