# Plugin Manager

> Autonomous plugin lifecycle manager: create, install, update, refresh, info, library, vendor, share, and audit Total Recall plugins and their skills.

## Quick start

Run these commands with the installed Total Recall CLI. Compare bundled options with installed plugin skill coverage.

### First workflow

```sh
total-recall plugin-manager status --json
```

Read the implemented-operation list, including `available` and `audit-skills`.

[Local CLI screenshot](docs/projects/in-progress/PLUGIN_MANAGER_QUICKSTART/quickstart.png) · [Project tracker](docs/projects/in-progress/PLUGIN_MANAGER_QUICKSTART/PLUGIN_MANAGER_QUICKSTART_PROJECT_TRACKER.md)

### Practical workflow

Run `total-recall plugin-manager available --json` to list bundled plugin candidates. Run `total-recall plugin-manager audit-skills --json` to inspect installed manifests for declared skill files. The audit reports `total`, `compliant`, and `missing`. Compare the results before deciding which owner repo needs documentation.

The installed Plugin Manager delegates common operations to Total Recall core. `available` covers bundled sources. Search and mesh or Store operations can contact other services. Installation, updates, publishing and sharing are separate state-changing actions.

### Initialize a plugin repository

Use `total-recall plugin-manager create ID --with-cli` to scaffold an owner repository and request private GitHub provisioning through the existing Core creator. An authenticated GitHub CLI session is required; no guessed owner or automatic code upload is permitted. Use `--local-only` for an explicit offline scaffold, or `--public` only when public visibility is intended. Existing checkouts are not overwritten. GitHub creation is distinct from reviewed Git push, Store publication and deployment. If the Auth/Git owner cannot provide an authenticated GitHub CLI session, provisioning stops before local creation rather than silently creating an orphan.

### Shared host dependencies

Run `total-recall plugin-manager dependency-audit --json` to see each installed plugin's owner checkout, exact pin, installed version and package realpath. Version groups report distinct physical targets and checkouts that share a target.

Preview a selected owner with `total-recall plugin-manager dependency-migrate --plugin ID --checkout ABSOLUTE_PATH --json`. During the checkout's maintenance window, add `--apply --quiesced` and select a target:

- `--provision-first` provisions the shared host from this owner's exact npm lock. It refuses while an installed owner already uses a shared target for that version.
- `--shared-host APPROVED_REALPATH` migrates a compatible owner to the approved package directory in the machine's pnpm global virtual store.

Run the migration from outside the target checkout. The result reports the verified `sharedHost` and the sibling `rollback` directory. Keep the rollback through the owner's verification. Once verification passes, run `total-recall plugin-manager dependency-finalize --plugin ID --checkout ABSOLUTE_PATH --rollback RECORDED_PATH --apply --quiesced --json` during a maintenance window. Finalization rechecks the active shared target and removes the recorded archive.

The migration verifies npm and pnpm lock resolution, stages a frozen install, tests the shared runtime, and exchanges dependency trees atomically. Frozen pnpm installs use the persisted global store configuration.

## Sharing

Offer it to your other Total Recall nodes over the mesh:

```bash
npx total-recall plugin share plugin-manager
```

Peers install it with `npx total-recall plugin install peer:<this-node>/plugin-manager`.

## Features

- **Identifier**: `plugin-manager`
- **Version**: 0.1.0
- **Use cases**: software-development
- **CLI Command**: `npx total-recall plugin-manager`

## Using this from an agent

Say what work belongs here, and list the same work in `gate.tasks` in `plugin.json`.

Run `total-recall plugin-manager --help` for its commands.

List any raw shell command this plugin replaces in `gate.owned_commands`. This one owns none yet.

## Authoring generative UI

**Mandatory release SOP:** The native Home is the primary product. Follow the Home design and functionality acceptance gate in [the canonical Plugin Manager skill](skills/plugin-manager/SKILL.md#mandatory-home-design-and-functionality-sop). A manifest or passing CLI tests alone never establishes Home readiness.

Keep a bespoke `DESIGN.md` at the plugin root. Describe the palette, typography, layout, interaction and accessibility. Work with the user on the design and assets. Package this file and the authored blocks with the plugin.

Author one SSSS Markdown document per reusable block at `ui/chunks/<id>.md`. Use `type: ui-chunk:chunk`, the manifest ID as `plugin`, the filename stem as `id`, a `title`, `description`, ISO `timestamp`, meaningful `intents` and supported `surfaces` from `page`, `left`, `right` and `bottom`. Use raw HTML for the body.

Declare the native workspace entry in `ui.home` and its design in `ui.design_tokens`. Bind each block to exact manifest operation names in `operations` and verified fields in `data` using `operation:/json/pointer`. Declare browser-safe inputs so users can run the operation in place. Use a native `panel` for specialized editable controls. Keep credentials and private data out of routing metadata.

Find the extension with `total-recall plugin chunks registry` and verify each block with `total-recall plugin chunks validate <file>`. Compare `total-recall plugin chunks coverage --plugin <id>` with the owner inventory. Use `total-recall plugin chunks <intent> --surface <surface>` to find blocks. Add `--decision` to request an explicit typed choice. The result identifies a block by its stable `plugin:id`.

Keep packaged defaults in the owner repository. Users can choose and arrange installed blocks, provide their own HTML and edit the design with their agent. Submit broadly useful owner changes to the plugin repository.

An agent can author any additional SSSS block for an enabled plugin. For a task-specific block, use `total-recall plugin chunks add <id.md> --plugin <owner> --brain <brain> --json` to validate and publish it. Read the result back by its stable `owner:id` key.

For contextual selection, use `total-recall decision compose --plugin <owner> --intent <intent> --page <id> --title <title> --brain <brain>`. For exact placement, use `total-recall plugin chunks page <id> <owner:block>... --title <title> --brain <brain>`. To edit an existing page, read it with the same command without block keys, then pass its complete ordered keys and `--revision <version>` instead of `--title`. Reopen the saved page and verify each workflow against real data.
