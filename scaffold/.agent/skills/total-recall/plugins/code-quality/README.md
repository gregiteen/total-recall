# Code Quality — a Total Recall plugin

One-shot, fail-closed code-quality gates for any repository. The plugin ships a shared **core** (gate runner, report reader, repo detector, config contract). Each repository keeps its own **gate list**, customized through the Total Recall CLI instead of hand-edited files.

## Quick start

Run these commands with the installed Total Recall CLI. Read an existing report, or run reviewed configured gates in the correct repository.

### First workflow

```sh
total-recall code-quality detect --json
```

Inspect a proposed gate list in `proposal.checks`. `valid` describes the proposal’s contract checks.

[Local CLI screenshot](docs/projects/in-progress/CODE_QUALITY_QUICKSTART/quickstart.png) · [Project tracker](docs/projects/in-progress/CODE_QUALITY_QUICKSTART/CODE_QUALITY_QUICKSTART_PROJECT_TRACKER.md)

### Practical workflow

Run `total-recall code-quality report --json` to read the current repository’s saved gate report. When the configured fast-tier commands are approved, run `total-recall code-quality run --tier fast --json` and inspect the result with `total-recall code-quality report --json`. The run executes repository commands and saves a report. Review the gate list first.

The detector proposes gates. The run needs a Total Recall project brain and configured gates. Gate commands can execute project code. `snapshot` copies source to the configured test node and is a separate cross-host operation.

## What it does

- Runs each configured gate once, as a background job, and writes `reports/latest.json`. There is no daemon.
- Gate kinds: a command (typecheck, lint, tests, conformance suites) with an output parser (`tsc`, `eslint-stylish`, `eslint-compact`, `biome`, `flake8`, `mypy`, `black`, `generic`), or `grep-forbid`, which turns a written repository invariant into a failing gate. A `grep-forbid` pattern can read its terms from a file with `patternFile`, for words a published config must not contain.
- `fast` is the default and runs the fast checks. `full` runs every configured check, including test suites. A bounded run lists the gates it skipped.
- Locking is fail-closed and machine-wide, so only one check runs per host. `--steal-lock` recovers a dead or unverifiable lock and refuses to take one from a verified running check.
- Reports record the tier, execution host, gate coverage, Git revision and source freshness. A gate that scans zero files, or a tool that fails without parseable output, is never reported as clean.

## Install into a repository

Requires Total Recall and a project brain in the target repository (`total-recall init --project`). There is no skill to deploy: the runner stays in this plugin and the repository keeps only its state.

```bash
total-recall plugin install https://github.com/gregiteen/tr-plugin-code-quality
total-recall code-quality detect            # review the proposal
total-recall code-quality detect --apply    # or: init (prompts for missing fields)
total-recall code-quality gate add id=types tier=fast cmd='["npx","tsc","--noEmit"]' parser=tsc
total-recall code-quality config check      # contract, drift, and gate-command checks
```

```bash
total-recall code-quality gate list
total-recall code-quality run --tier full   # run all configured gates once; background job
total-recall code-quality report            # latest report; never starts a check
total-recall code-quality report file src/  # findings for one path
```

The runner executes in the current checkout. When `remoteNode` is set, full gates require that machine's local hostname or Mesh identity. `TR_CODE_QUALITY_NODE` retains its role as the operator override. `remoteRepo` and `remotePath` remain available to pre-push callers that manage transport. Existing gate declarations and older invocations using `remote` are accepted as `full`. Existing configurations can be opened and run as they are.

## Gates in every repository

A repository gets its gates when Total Recall creates its brain (`init --project`, `new`, `brain ensure`, `plugin create`). Existing repositories are covered with:

```bash
total-recall code-quality coverage          # which registered repositories have gates
total-recall code-quality ensure            # set them up here
total-recall code-quality ensure --all      # every registered project with a commit in the last 30 days
total-recall code-quality ensure --all --dry-run
```

`ensure` proposes only commands the repository already declares, and adds one merge-conflict-marker check where it finds nothing else. It never replaces an existing list. It records an unrecorded `config.json`, rebuilds a missing one, and reports a list that has drifted or is invalid. It never runs a gate.

`total-recall startup check` and `brief` show `gate-status`, so a repository with no gates is visible when a session starts.

## Verify on the Mac mini

Run development gates in the existing checkout on the Mac mini. Start the one-shot check in a background job and read its final report and exit. The plugin's `snapshot` command is an optional transfer mechanism for installations that configure a separate test node. The owner workflow runs directly on the Mac mini.

## Where things live

| Path | Owner |
|:--|:--|
| `core/` (runner, report reader, detector, config contract) | this plugin |
| `.agent/skills/code-quality/config.json`, `reports/`, lock | the repository (state only, no skill content) |

The canonical gate list is a `skill_config` record in the repository's Total Recall project vault. `config.json` is regenerated from it, and hand edits are reported as drift.

## Data and network access

The core runs gates from the repository's own config with the repository as working directory. It reads tracked source files and any `patternFile` for `grep-forbid` gates and writes `reports/` and lock files. When needed, it queries local Mesh identity to verify the sanctioned host. Configured gate commands may use the network.

## Development

```bash
npm test
```

MIT licensed.


## Current readiness

The [Code Quality tracker](docs/projects/in-progress/CODE_QUALITY_CARD/CODE_QUALITY_CARD_PROJECT_TRACKER.md) owns the current runner/report fixes and the card. The old extraction project and September correction findings are historical. In current source the schema and detector live in `core/`, while gate configuration uses the installed host's native writer.

## Install in Total Recall

The plugin uses the installed Total Recall runtime for gate configuration. The standalone `core/check.mjs` runner reads a supplied repository state directory. This manifest does not declare an independently vendorable application brick.

For structured output, use `total-recall code-quality report --json`. The existing positional `report json` is equivalent. Use `report --review-diagnostics --json` for cached failed gates, locations and observed snippets. Missing, stale and non-clean reports exit nonzero. See the [Code Quality project tracker](docs/projects/in-progress/CODE_QUALITY_CARD/CODE_QUALITY_CARD_PROJECT_TRACKER.md).

## Using this from an agent

Send work here to run a repository's quality gates, read the last report, or set gates up. Each check is one run with a machine-wide lock, so run it in the background and read the report.

```bash
total-recall code-quality run --tier full
total-recall code-quality report
total-recall code-quality detect
total-recall code-quality config check
```

This plugin owns no raw commands. A repository's own lint and test commands stay its own.

### Concurrent isolated Cloudroom gates

Use `total-recall code-quality run --backend cloudroom --node <approved-core-mesh-node> --image sha256:<local-image-id> --tier full --include-path <reviewed-source-root> --json` (repeat source-root flags as necessary). Two independently admitted containers execute the configured gates, outside the local machine-wide lock. Reports retain the exact snapshot/config digests and complete gate coverage, without declaring a scoped source snapshot a release qualification. No network or agent access is available inside the container; toolchain and dependency preparation are explicit prerequisites.

For a clean revision gate, add `--committed` and explicitly include every tracked path without exclusions. The isolated worker receives only the reviewed commit/tree/blob objects, reconstructs a verified shallow checkout, and requires the exact clean revision before and after all gates. The private receipt distinguishes qualified committed runs from ordinary scoped tests. No ancestor history, host Git configuration or live runtime state is transferred.
