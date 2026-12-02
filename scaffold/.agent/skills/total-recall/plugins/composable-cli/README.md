# tr-plugin-composable-cli

Total Recall composable CLI plugin: create, compose, register, test and safely run custom verbs; every command listed in the instruction surfaces.

## Quick start

Run these commands with the installed Total Recall CLI. Inspect available operations before composing or running a saved command.

### First workflow

```sh
total-recall composable-cli status --json
```

Read implemented operations and the current project and global command scope.

[Local CLI screenshot](docs/projects/in-progress/COMPOSABLE_CLI_QUICKSTART/quickstart.png) · [Project tracker](docs/projects/in-progress/COMPOSABLE_CLI_QUICKSTART/COMPOSABLE_CLI_QUICKSTART_PROJECT_TRACKER.md)

### Practical workflow

Run `total-recall composable-cli library --plugin code-quality --json` to inspect the installed operation declarations for `code-quality`. For an existing trusted custom command, `total-recall composable-cli test-path COMMAND_NAME --json` locates its registered test. Only run `total-recall composable-cli test COMMAND_NAME --json` after reviewing the test source.

Installed operations and custom commands use distinct metadata. The test runner executes code in a bounded subprocess. Creating, updating, promoting or rolling back a command changes its authorized scope.

## Status — Implementation in progress

See `docs/projects/in-progress/` for the audit, PRD, architecture, development plan and tracker.

## Architecture

```
src/
  command.mjs      — Core CRUD for command files (create/read/update/remove/list)
  contract.mjs     — Standard CLI contract: --help, --json envelope, exit codes 0/1/2/3, --background
  compose.mjs      — tr() composition helper (in-process for native custom commands, subprocess + --json for built-ins)
  risk.mjs         — Risk classes (read/write/money/dns-cert/production-deploy/secret-revoke), dry-run gate
  registry.mjs     — cli_command SSSS documents, version history, rollback
  resolve.mjs      — Scope search (project→group→global), shadow detection, group membership
  store.mjs        — Metadata-based discovery in the shared command store
schemas/
  cli_command.schema.json  — SSSS document schema for registered commands
cli.mjs                   — Plugin CLI entry point (composable-cli create|read|update|...)
```

## Key Concepts

### v2 Command Format
Commands export both `meta` (name, description, risk class, version) and a default function receiving `(args, context)` with `tr`, `json`, `dryRun`, and `log`:

```js
export const meta = { name: 'my-cmd', description: '...', risk: 'read', version: 2 };
export default async function main(args, { tr, json, dryRun, log }) { ... }
```

### Risk Gate
Commands of class `money`, `dns-cert`, `production-deploy`, or `secret-revoke` require `--yes` to execute. Without `--yes`, they print a plan and exit 3.

### Registry
The command store is `<global agent directory>/skills/total-recall/plugin-state/composable-cli/commands/`. Each command has a sibling `cli_command` SSSS document (`<name>.md`) with its project or group, risk, version, and optional node targets. Add a repeatable `--node <id>` when creating or updating a command. Without node targets, the command is eligible everywhere. Tests, history, background reports and SSSS state live in the store.

Project commands match the Git origin, then the `package.json` repository, then the Total Recall project ID, then the project's canonical path. A deployed package can match commands from its Git checkout through the repository field. Background reports live in the command owner's `reports/` directory.

Set the plugin's `homeNode` configuration to the home node ID. Registrations on other nodes remain locally available and carry `released: false`.

Within each scope the plugin resolves local store entries first, followed by released entries and legacy folders. Core dispatch and compiled catalogs require the core adoption tracked in the [command store project](docs/projects/in-progress/COMPOSABLE_CLI_COMMAND_STORE/COMPOSABLE_CLI_COMMAND_STORE_PROJECT_TRACKER.md). Keep legacy commands available through that rollout.

- `total-recall command migrate --dry-run` previews legacy imports. Run `migrate` to import and report conflicts. After core adoption, `--remove-legacy` can remove eligible folders once the store resolves every source with a matching hash.
- `total-recall command rekey [--from <previous-identity>] [--json]` moves local registrations from the current brain ID and path to the active project identity and records each move in history. Use `--from` for an additional prior identity. Conflicts leave both entries intact.
- `total-recall command release --json` builds a local SHA-256 bundle and reports its path and digest. Mesh distribution is a separate rollout step.
- `total-recall command sync <bundle> [--node <id>] [--sha256 <digest>]` verifies every hash and installs the applicable commands read-only. The node defaults to `TR_NODE_ID` or the hostname. Pass the digest from `release` to pin the bundle independently.

## Install

Into a Total Recall brain: `total-recall plugin install <git url of this repo>`.

## Tests

```bash
node --test test/*.test.mjs
```

Existing test files cover: CRUD operations, shadow detection, risk gate, native-only command validation, registry round-trip, history, composition contract, and scope resolution.

## Current readiness

The [Composable CLI tracker](docs/projects/in-progress/COMPOSABLE_CLI_CARD/COMPOSABLE_CLI_CARD_PROJECT_TRACKER.md) holds the current backend and card work. The earlier [extraction project](docs/projects/archived/COMPOSABLE_CLI_PLUGIN/COMPOSABLE_CLI_PLUGIN_PROJECT_TRACKER.md) is historical. The current rollback code recomputes the restored source digest. Test discovery, promotion registration, scope/effects and native state still require end-to-end verification.

## Install in Total Recall

Install with `total-recall plugin install <git URL of this repository>`. The manifest declares Total Recall commands and does not declare an independent application brick.

`composable-cli test-path <name> --json` locates a test in the selected scope. `composable-cli test <name> --json` executes the test in a bounded Node subprocess and returns its exit status and output. Tests are executable code. `composable-cli promote <name> --to-plugin <dir>` registers a digest-matching inline read or write command in the target manifest. Gated commands require a destination integration that preserves their confirmation boundary.

## Using this from an agent

Send work here when you repeat a sequence and it should become a command, or to list, test or roll back one that exists.

```bash
total-recall composable-cli library --json
total-recall composable-cli create <name> "<code>"
total-recall composable-cli test <name>
total-recall composable-cli rollback <name>
```

This plugin owns no raw commands.
