---
name: code-quality
description: "Check fleet quality status, triage repository anomalies and run deterministic code-quality gates."
version: 0.4.14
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

The default `fast` tier runs only fast gates. Use `full` to run every configured gate. Start the one-shot gate in the background on the repository’s sanctioned machine and join it before using the result. The runner always takes the per-repository lock; leave an active repository lock to its owning run.

The machine-wide lock is opt-in: set `"globalLock": true` in the repo config only when that checkout is the single shared runner for the host. It is off by default so full gates can run concurrently across several machines and Cloudroom workers without blocking each other. `--no-global-lock` forces it off for one run.

The runner monitors every gate itself. Local runners register advisory external load only with an active MetaHarness plugin. Cloudroom workers use their independent host admission and Docker limits and do not import MetaHarness capacity. This does not change any lock, resource limit or gate verdict. It stops a gate that prints nothing for `stallSeconds` (default 300) and reports it as stalled. It stops a gate when the one-minute load per core that the gate's own process tree does not account for stays above `monitor.maxLoadPerCore` (default 2) for `monitor.overloadSeconds` (default 120), and reports it as overloaded. Process-group attribution is an estimate, not an exact decomposition of the kernel load average. Load the gate's own children create is discounted: a full suite raises host load by design, and judging the raw host figure stops the very gate being measured. A gate whose own tree still drives the host past `monitor.maxHostLoadPerCore` is stopped anyway, so a runaway gate cannot take the host down. A stalled or overloaded gate exits 2 and is never a pass; read the reason and `overloadCause` in `report --json`, fix the cause and rerun.

A configured `remoteNode` or `TR_CODE_QUALITY_NODE` requires a matching local OS or Mesh identity for full gates. Read the tier, executing host, revision, skipped gates and verdict with `report --json`. Verify that the current checkout matches the recorded source and that the report is current. Use `report --runs --json` to retrieve the exact run receipt.

`plugin-check` compares the manifest release with the explicit version of the declared skill whose ID matches the plugin ID. It reads `metadata.version` first and falls back to top-level `version`. Legacy primary skills without either version still pass this check. Declare an imported skill under a distinct skill ID to preserve its upstream version. Every declared skill file must exist.

An empty active scope is `unobserved`. Missing paths or active evidence gaps yield `degraded`. A degraded receipt can be read successfully. A failed inventory operation exits nonzero. A failure may also carry stale evidence. Recheck the current source before using a stale failure to authorize repair. Keep the findings view private. The status operation reads cached reports and starts no gates.

The fleet collector uses authenticated Mesh access and the Plugin Manager inventory. It probes declared read-only status operations every 15 minutes. A valid structured reply records `responded`. A failed command records `failed`. An unsupported operation stays `unobserved`. Only Code Quality reports a versioned quality verdict in this sample. A cached row keeps its age and transport state after contact fails.

Set the expected always-on hosts with `fleet-watch --expect <host[,host]>` from the collector node. Place the task through Total Recall Automations. The selected task observes each minute and marks a required heartbeat missing at five minutes. Sleeping or unselected hosts retain explicit coverage states. `--notify` uses Operator Alerts for a missing heartbeat or its verified return.

Run gates on the sanctioned node before opening a repair case. Add `--execute` to dispatch a verified failure to Codex through Metaharness in an isolated worktree. One case reserves each failing revision and set of gates. After Metaharness finishes, run `repair --verify <case-id> --json` on that node. The command reruns the original tier and requires passing results for each originally failed gate on a new clean revision. Verified worktrees remain available to the repository owner for integration.

For automatic repair, use `repair-watch --allow <path[,path]>` on the sanctioned node and place the separate repair watcher task through Automations. The watcher uses one active case per collector and starts at most one case per hour. Only explicitly listed active registered checkouts are eligible. An empty allow list disables new repair dispatches. An uncertain launch requires operator reconciliation before the watcher advances.

For a private versionless workspace, `snapshot` uses the Git source inventory, not an npm package inventory. `--install` selects a supported matching frozen lockfile installer; pnpm requires an exact package-manager pin. `--source-only` explicitly excludes repository-root live brain config, logs, memory and plugin-state (including linked repository roots); the gate configuration and curated scaffold seeds remain included. Other selected secret-looking files still refuse the snapshot. Inspect `--dry-run --json` for byte/file counts and excluded live-state count before an authorized remote transfer. A snapshot receipt is not a passing test receipt.

`--omit-env` requires `--source-only` and omits every selected `.env`, `.env.*` and `tr.env` file, reporting their relative names in the receipt. It does not relax other secret-path denials. Tests needing environment values must provision safe fixtures or use the authorized Auth mechanism on the test node; never transfer live environment values.

For source-only transfer, review a dry-run with explicit repeatable `--include-path <relative-path>` roots and optional `--exclude-path <relative-path>` exclusions. Actual source-only transfer requires at least one inclusion. Only exact paths and descendants match; absolute/traversal paths and unmatched inclusion roots are rejected. Scoped installs require manifest, selected lockfile and pnpm workspace config if present. A fresh destination is required for source-only transfers. Receiving checksum verification precedes optional installation; do not run lifecycle scripts on a production/shared host without isolation. The snapshot command has an explicit bounded transport/installation deadline. A Git inventory is not a content-level secret audit.

## Cloudroom concurrency readiness
`total-recall code-quality cloudroom-check --json` runs two concurrent deterministic remote controls through the Cloudroom owner, validates independent workspaces, actual exit codes, overlap, and closure, and probes isolation runtimes. It never qualifies a repository gate or relaxes the host lock. `repositoryGatesReady:false` means exact source transfer and isolated execution admission remain required. Do not run repository code in the shared authenticated terminal or substitute local execution silently.

## Isolated Cloudroom repository gates
For concurrent real gates, use `total-recall code-quality run --backend cloudroom --node <approved-core-mesh-node> --image sha256:<local-image-id> --tier full --include-path <reviewed-source-root> ... --json`. Repeat include/exclude flags for the complete reviewed scope; the exact project gate config is added automatically. The backend verifies authenticated Cloudroom Core placement, transfers a fresh source-only SHA-256 manifest without env files, then runs the existing bundled gate runner in one of two resource-limited Docker workers on the operator's cloud host. Each worker has independent scratch, home and gate locks; the local machine-wide lock is neither acquired nor stolen. No agent, MetaHarness, network access, Docker socket or host brain is exposed to the worker. Busy slots, unavailable capacity, missing image, invalid evidence and dependency failures fail closed.
Receipts are saved as separate `cq-<uuid>.json` files in project reports; `sourceSnapshotOnly:true` and `releaseQualified:false` distinguish scoped snapshot evidence from a clean committed-release gate. Inspect the returned `worker.report`, actual exits and scope. The installed cloud runtime and runner digest are recorded; use a reviewed compatible image/runtime. Repositories requiring network, private packages, additional tools or larger dependency trees need a separately prepared compatible isolated image/dependency cache before routing; do not silently fall back to a shared terminal or alter their gate list.

### Saved policy and prepared npm workers
For repeated runs, save a reviewed `cloudroom` object (node, immutable image ID, includePaths and optional excludePaths) using the repository's Code Quality config command. Normal `run --tier full` uses the saved backend. Invalid settings must fail without local fallback. For a standalone public npm project, use `total-recall code-quality cloudroom-prepare --node <approved-node> --image sha256:<approved-base> --json`, then pin the returned image and include both package.json and package-lock.json in the reviewed source scope. Preparation disables lifecycle scripts; actual gates have network disabled and verify exact package and lock hashes. Large dependency workers currently reserve both admission slots and use a bounded private scratch filesystem. Projects with private dependencies, workspaces, other lock formats, install-script prerequisites, or larger resource needs require separately qualified preparation; never discard their lockfile or change the gate list to claim a pass.

### Clean committed release verification
Add `--committed` to an isolated Cloudroom full run with every tracked source path explicitly covered and no exclusions. The checkout and gate config must be clean and committed. The transport packs only the selected commit and its tree/blob objects (no ancestor history or live Git configuration), refuses private paths and escaping links, and reconstructs a shallow verified checkout inside the private worker. A passing receipt sets `releaseQualified:true` only when the worker reports the exact clean revision, all gates pass, and the local commit and configuration remain unchanged. Do not mistake ordinary scoped receipts for release qualification. Inspect the exact receipt and raw gate output before publication. For new successful committed runs, the CLI records the source-bound receipt digest in the owner SSSS ledger and fails qualification if persistence or readback fails. Release consumers must invoke `total-recall code-quality report --release-receipt <cq-uuid> --json` in the clean owner checkout and require exit 0, recorded:true and exact revision/tree/configuration. Legacy JSON-only receipts are not accepted by this reader. Local ledger integrity does not establish independent remote signing or artifact attestation.
