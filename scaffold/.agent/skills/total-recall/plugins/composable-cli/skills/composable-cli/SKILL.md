---
name: composable-cli
description: "Total Recall composable CLI plugin: create, compose, register, test and safely run custom verbs; every command listed in the instruction surfaces."
version: 0.4.6
---

# Composable CLI

Total Recall composable CLI plugin: create, compose, register, test and safely run custom verbs.

## Usage

This skill is provided by the `composable-cli` Total Recall capability plugin.

### Composable CLI
```bash
npx total-recall composable-cli status
npx total-recall composable-cli create <name> <code> [--description "..." --risk read|write|money|...]
npx total-recall composable-cli list [--json]
npx total-recall composable-cli show <name> [--json]
npx total-recall composable-cli history <name>
npx total-recall composable-cli upgrade <name>
npx total-recall composable-cli promote <name> --to-plugin <dir>
```

### Commands (via `total-recall`)
```bash
total-recall command create <name> "<code>" [--description "..."] [--risk <class>]
total-recall command list [--json]
total-recall command show <name> [--json]
total-recall command history <name>
total-recall command rollback <name> <version>
total-recall command migrate [--dry-run] [--remove-legacy] [--json]
total-recall command rekey [--from <previous-identity>] [--json]
total-recall command release [--json]
total-recall command sync <bundle> [--node <id>] [--sha256 <digest>] [--json]
```

The composable-cli plugin-state directory holds the shared store, including SSSS records, history and background reports. Project commands match the normalized Git origin, then the normalized package repository, then the brain's project ID, then the project's canonical path. Run `rekey` from the project to update prior local registrations and record the move in history. Set repeatable `--node <id>` flags on create or update to limit visibility.

When another plugin calls into Composable CLI, the caller's state directory does not select the command store.

### App CLIs

An app's CLI is built with Composable CLI, never as a hand-rolled script. Declare it in the app's `plugin.json`: its commands, which are registered into this command store and listed in `CLAUDE.md`/`AGENTS.md`; `app_cli`, from which `total-recall app cli` generates the runtime CLI for the app's HTTP API; `tasks` for the cron schedules the daemon runs; and `ssss_schemas` for its categories. Every UI or API action has a matching CLI command.

`total-recall composable-cli list --json` includes the source file for each match. `total-recall command list --json` returns one row per effective command with its shadowed scopes. Native command failures send diagnostics to stderr even when `--json` is set.

The plugin checks local store entries, released entries, and legacy folders within each scope. Preview imports with `migrate --dry-run`. Keep legacy folders until Total Recall core dispatch and compiled catalogs support the store. `release` builds the local bundle and `sync` verifies its hashes before replacing the read-only copy for the selected node.

### v2 Command Contract
Commands export `meta` and a default function:
```js
export const meta = {
  name: 'my-command',
  description: 'Does something useful',
  risk: 'read',
  version: 2,
  background: false,
};

export default async function main(args, { tr, json, dryRun, log }) {
  const id = await tr('project-id', ['--json']);
  return { data: { project: id.data?.project_id } };
}
```

### Risk Classes
| Risk | Default | --yes required |
|------|---------|----------------|
| read, write | runs | no |
| money, dns-cert, production-deploy, secret-revoke | dry-run (exit 3) | yes |

### Composition
```js
import { tr } from 'tr-plugin-composable-cli/src/compose.mjs';
const result = await tr('project-id', ['--json']);
// -> { ok: true, exitCode: 0, data: { project_id: '...' } }
```
