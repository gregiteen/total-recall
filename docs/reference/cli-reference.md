# Total Recall — CLI Reference Guide

Comprehensive reference manual for all `npx total-recall` commands, parameters, environment overrides, and configuration files in the AI OS.

---

## 🌐 Global Options

- `--help, -h`: Print command-specific usage guides and available flags.
- `--version, -v`: Display the installed version of the Total Recall CLI.

---

## 🛠️ CLI Command Catalog

### `flag`

Hand a problem you found mid-task to the lesson reviewer's fix queue instead of derailing the task.

```bash
total-recall flag "<problem>" [--fix "<how>"] [--json]
```

- Run from the owning registered checkout so the daemon can find the project after a temporary worktree is removed. The command queues a `lesson-fix` task. Metaharness runs the follow-up through that repository's review and publication process.
- Lesson reviews queue the same fixes for problems a session left unresolved; a problem already queued is not queued again.

### `prune`

Run the brain cache policies now. The daemon runs the same policies at most every six hours; `system-monitor cleanup` calls this on its hourly run.

```bash
total-recall prune [--dry-run] [--json] [--global | --all-brains]
```

- Removes only policy caches: logs over their limit, old snapshots, session logs whose entries are in the vault, and lesson review windows no review still needs.
- `--dry-run` reports what would be freed; `--all-brains` covers the global brain and every registered project brain that exists.

### `init`
Configure and provision the initial local virtual file system schemas.
- **What it does**: Prompts for model preferences, issues authorized Bearer PAT tokens, builds setup configs, and copies master control skills into place.
- **Usage**:
  ```bash
  npx total-recall init [options]
  ```
- **Options**:
  - `--project`: Initialize a project-local brain layer inside your active repository (`<repo>/.agent/skills/total-recall/`) instead of the default global layer.

---

### `setup`
Interactive terminal-based setup wizard.
- **What it does**: Welcomes the developer, guides you through provider authentication keys (AES encrypted), configures domain and port variables, and registers IDE integrations and first-time security tokens interactively in the terminal.
- **Usage**:
  ```bash
  npx total-recall setup
  ```
- **Note**: For a premium graphical browser-based installation experience, use the `deploy --ui` command instead.

---

### `deploy`
Deploy and configure system service layers, platform autostart files, or launch the Browser Setup Wizard.
- **What it does**: Registers daemon startup plists (macOS launchd) or services (Linux systemd), configures Caddy for auto-managed Let's Encrypt TLS, structures the VFS folders, and schedules backups. If `--ui` is specified, it bypasses terminal prompt loops and starts a local Express server to host the graphical HTML Setup Wizard.
- **Usage**:
  ```bash
  npx total-recall deploy [options]
  ```
- **Options**:
  - `--backup-repo <git-url>`: Configures an automatic daily remote backup git URL.
  - `--ui`: Launches the premium **Browser Setup Wizard** (`wizard.html` served by `deploy-ui.mjs`). This serves a visual dashboard at `http://localhost:3000` (or next free port) and automatically opens it in your default macOS/Linux web browser. Features a glassmorphic multi-phase setup for deployment locations (Local, Network, Vast.ai GPU Cloud, VPS), SSL, PAT keys management, automatic private GitHub backup configurations, and checkboxes for Claude Code, Cursor, Codex, etc., with live logs. Now includes an integrated **CLI Agents Setup & Installer** card supporting dynamic local/remote programmatic agent installations and linking (`npm install -g`, `npm link`, and OAuth credentials onboarding) via secure `/api/install-cli` API dispatches. To ensure absolute reliability, the wizard integrates **resilient dual-layer state persistence** (saving to browser `safeStorage` and syncing securely to server disk in `wizard-config.json` via `/api/save-wizard-config`), a **floating persistent status bar** (`#persistent-install-bar`) with dynamic SSE log reconnection, and **fully interactive clickable sidebar step navigation** (`#step-nav li`).
  - `--ui-port <number>`: Manually specify the port for hosting the browser setup wizard server (default: 3000, increments dynamically if occupied).

---

### `connect`
Wire an IDE editor or client application to your remote brain.
- **Usage**:
  ```bash
  npx total-recall connect <client> [options]
  ```
- **Clients**: `claude-code`, `cursor`, `codex`, `antigravity`, `gemini`, `grok`, `replit`, `lovable`, `windsurf`, `devin`, `trae`, `goose`, `aider`, `pi`, `hermes`, `dsh`, `openclaw`, `http-api`, `obsidian`, `generic`, `dot`
- **Options**:
  - `--brain <url>`: remote brain API base URL.
  - `--token <pat>`: Personal Access Token to embed in generated config targets.
  - `--vault <path>`: Obsidian vault target directory path.
  - `--force`: Overwrite existing projection and rules files.

For a manual Dot handoff, use `total-recall connect dot --from <file.md> --out <new-file.md> [--json]`. See the [Dot handoff guide](../IDE_INTEGRATION.md#6-dot-manual-markdown-handoff).

*Symlink clients (`claude-code`, `codex`, `antigravity`, `gemini`, `grok`, `replit`, `lovable`, `windsurf`, `devin`, `pi`, `dsh`, `openclaw`) create a platform symlink linking editor shims (such as `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, or `replit.md`) to the compiled rules. File-based clients (`cursor`, `cline`, `hermes`, `aider`) write standard rule and memory files directly.*

---

### `remember`
Autonomously learn and save a new memory node to the vault.
- **What it does**: Accepts facts or instructions and writes a canonical SSSS Markdown file with semantic Zod-conforming frontmatter. Re-compiles shims automatically.
- **Usage**:
  ```bash
  npx total-recall remember <category> "<content>" [options]
  ```
- **Categories**: `invariant`, `preference`, `anti-pattern`, `pattern`, `decision`, `concept`, `fact`, `lore`
- **Options**:
  - `--global`: Force-write to the global brain layer vault (`~/.agent/skills/total-recall/`).
  - `--project`: Force-write to the project brain layer vault (`<repo>/.agent/skills/total-recall/`).
  - `--brain <name|path>`: Write to this brain instead: a name from `brain list`, a repository path, a brain path or `global`. Repeat for several brains. The write is validated, logged and compiled exactly as if `remember --project` had been run inside that repository. Not combined with `--global` or `--project`. `edit` and `forget` take the same option. An unknown or switched-off brain fails before anything is written, and the selection saved by `brain select` never redirects a write.
  - `--tags, -t <list>`: Comma-separated list of tags.
  - `--importance, -i <1-5>`: Weighting score (default: 3).
  - `--priority <normal|high|absolute>`: Rule priority level (default: normal).
  - `--modality <must|must_not|should|should_not>`: Rule enforcement modality.
  - `--confidence <0.0-1.0>`: Initial confidence value.
  - `--slug <name>`: Custom kebab-case slug descriptor.

*If no layer flag is provided, the CLI auto-detects resolution targeting based on the category (e.g. invariants and preferences map globally; facts and decisions map locally to active projects).*

---

### `compact`

Rank applicable rules by task relevance. Ranking uses vault embeddings with a
lexical fallback. Each rule appears as its independently verified concise wording
or its full original. The default reporting target is 4,000 estimated tokens.

```sh
total-recall compact "task description" --budget 2000 --action edit,test
total-recall compact "task description" --expand some-rule-slug
```

### `context`

```sh
total-recall context "task description" --action edit,test
```

Context, preflight and harness capsules serve the same required rules. Budgets
report size. A capsule stays ready and keeps every applicable rule when it exceeds
its target. The CLI reports rule coverage and estimated wire size, including
headings, separators and JSON encoding. Task evidence is included by default.
Use `--rules-only` (API `include_knowledge: false`) for rules alone and
`--debug --format json` (API `debug: true`) for diagnostic inventories.

Validated tags `context:universal` and `context:action:<action>` govern
applicability. Unknown actions activate rules conservatively. Supported actions
are read, edit, test, build, publish, deploy, secrets, network, memory, skills and
project. Refresh on task, action, project, rule or skill changes.

### `rules`

```sh
total-recall rules concise --status --global
total-recall rules concise --run --project
```

The worker asks the configured included-plan harness to rewrite each rule and
then makes a separate call to verify that every operative constraint remains.
The review is stored on the source rule with its fingerprint. Pending, stale
and rejected reviews deliver the original. The daemon picks up writes and
backfills active rules. Use `--brain NAME` to select a registered brain.

`audit` reports rule sizes and policy health. `draft --out policy.json` and
`apply policy.json` manage explicit local applicability. A project policy maps a
`project:<slug>` or `global:<slug>` to its `source_hash` and `actions`. An
explicit exclusion requires `enabled: false`, a reason and `--allow-exclude`.
Older hand-written directives have no effect on capsule wording.
`verify` checks policy integrity and warns about growth. With an explicit
`--budget` it also checks size. `prune` lists maintenance candidates.

`rules check "<draft>" --json` compares a proposed rule with active rules visible
in the current scope. It reports likely equivalents, conflicts, narrower
exceptions and related wording using local text. The command writes no rules.

Before activating a rule, `remember` checks related active rules and the text
of routed skills. Use `--routes-to-skills <ids>` to set the routes at creation.
When a contradiction is confirmed, the command reports the conflicting text
and rule IDs. To replace a conflicting rule, pass `--supersedes <slug>` for each
rule you intend to archive. Resolve a skill contradiction in its owning skill
or revise the proposal. `edit` and `rules sort` run the same review when they
change an active rule.

When review is unavailable, a proposal with nearby rules or a skill route
stays a draft and an existing active rule stays in place. For lesson conflicts,
`lessons status` shows the operator question and `lessons placement <id>` shows
the evidence.

### `recall`
Search local metadata and indexed full text across enabled memory layers.
- **What it does**: Searches a disposable local index and reads only selected Markdown documents. Semantic enrichment is opt-in and exact hits bypass providers.
- **Usage**:
  ```bash
  npx total-recall recall "<query>" [options]
  ```
- **Options**:
  - `--global`: Query the global layer only.
  - `--project`: Query the local project layer only.
  - `--brain <name|path>`: Query this brain. Repeat for several. Takes a name from `brain list`, a repository path, a brain path or `global`. Combines with `--global` and `--project`, and replaces the default and the saved selection for this call.
  - `--all-brains`: Query every brain on this machine that is switched on.
  - Without these, recall reads the selection saved by `brain select`, or else the global brain and this directory's project brain. Every result names its brain: `[name]` in text, `brain` and `brain_path` in JSON. A brain that is switched off is never read. Another repository's brain is read from its existing local index and nothing is written to it; `--semantic` applies only to the global and this directory's brain.
  - `--top-k, -k <number>`: Number of results to return (default: 5).
  - `--no-sessions, -ns`: Exclude ingested session archives from search results.
  - `--local`: Indexed metadata and body text (default), without a provider. A query word also matches its other endings (`decommission` finds `decommissioned`), ranked below an exact word.
  - `--fast`: Metadata matches and selective hydration only.
  - `--semantic`: Request semantic enrichment for non-exact queries.
  - `--timings`: Report local index, matching and hydration timing on stderr.
  - `--category <name>`: Filter results by SSSS category.
  - `--tags <list>`: Filter by comma-separated tags list.

---

### `compile`
Rebuilds `INSTRUCTIONS.md` and managed client shims from the canonical memory vault. Task-specific rule delivery uses `total-recall context`. Skill packages hold authored workflow instructions. See [the skill manifest specification](../SSSS.md#34-skill-manifest-specification-type-skill).
- **Usage**:
  ```bash
  npx total-recall compile [options]
  ```
- **Options**:
  - `--force`: Force overwrite immutable invariants and shims.

---

### `rebuild`
Performs a deep, cold-start re-compilation of the surface projection.
Rebuilds the graph and memory-layer indexes and instruction surfaces from canonical memory. It keeps the incremental embeddings database and CLI semantic index, waits for compilation, then checks for drift and verifies the instruction surface.
- **Usage**:
  ```bash
  npx total-recall rebuild
  ```

---

### `dream`
Run a memory consolidation cycle, including phase 4 decay.
- **Usage**: `total-recall dream [--global | --project | --all-brains] [--vault <path>] [--dry-run] [--json]`
- `--all-brains` selects the global brain and registered project brains on this node. It uses project-registry and `TR_SYNC_REPOS` discovery. Brains run one at a time with separate state. It cannot be combined with a layer flag or `--vault`.
- `--dry-run` lists brains and decay candidates without changes or runtime calls. `--json` prints an array of results. Failures do not stop later brains; exit 1 indicates a failed brain. Invalid options exit 2.

### `server`
Repair this package's macOS LaunchAgent.
- **Usage**: `total-recall server ensure [--dry-run]`
- Dry run prints the plist diff without changes. Secret environment values are redacted.
- Apply renders the shipped template, preserves operator environment settings, repairs foreign checkout paths and selects the stable PATH node executable. It reloads launchd and verifies the new process before reporting success.
- Systemd hosts report that server-release owns the server and change nothing.

---

### `help`
Read offline documentation shipped with the CLI.
- **Usage**: `total-recall help [daemon|server|startup|architecture|ssss|settings] --json`
- `startup-check` selects `startup`.
- Experimental natural-language discovery: `total-recall help --language "show disk capacity on my computer" --json`. Add `--semantic` for the opt-in loopback embedding hybrid and `--adaptive` for a five-to-fifteen candidate shortlist. Results are previews only, never authorization or dispatch. Weak/ambiguous/negative requests report clarification required. A fresh process reuses the selected canonical CLI index when its provider, model revision and command text match. Prepare that disposable index with `total-recall compile --cli-index-local [--project|--global] [--force]` (no vault or surface rebuild, no `--all` or `--check`). Missing or legacy unstamped vectors require initial embedding; long-lived processes reuse a bounded content cache. If local embeddings are unavailable, the result explicitly labels lexical fallback.
- Missing reference files are a package installation failure. Repair from the matching canonical package, then verify installed help; do not invent commands.

### `lint`
Validate all vault Markdown nodes against SSSS v2 Zod schema constraints, or check for OKF metadata compliance.
- **Usage**:
  ```bash
  npx total-recall lint [options]
  ```
- **Options**:
  - `--strict`: Treat warnings as errors (exit 1 on any issue).
  - `--okf`: Inspect title, description, tags and timestamps through the active OKF plugin. This is metadata lint, not complete specification conformance.
  - `--json`: Output results as JSONL.
  - `--vault <path>`: Override vault directory (default: ~/.agent/memory-vault).

---

### `ingest`
Ingest external data sources or IDE conversation logs into Total Recall.
- **Usage**:
  ```bash
  npx total-recall ingest [options]
  npx total-recall ingest google-takeout <path> [options]
  npx total-recall ingest chatgpt <export-path> --project [--apply]
  npx total-recall ingest okf <bundle-path> [options]
  ```
- **Ingestion sources**:
  - IDE conversation histories are scanned from Claude Code, OpenAI Codex, Gemini CLI, Antigravity, and Cursor.
- **Options for `chatgpt`**:
  - Select exactly one destination: `--project`, `--global`, or `--repo <registered-name>`.
  - Preview by default; use `--apply` for create-only native SSSS writes.
  - `--max-age 90d`: include conversations updated within the specified days.
  - Import the visible user/assistant branch as quoted historical lore. Identical snapshots are skipped; changed snapshots never overwrite older imports. Invalid branch references and conflicting paths are refused.
  - No network access or automatic browser capture.
- **Options for `okf`**:
  - `<bundle-path>`: Path to the OKF bundle directory.
  - `--dry-run`: Pre-flight check and validate concepts without writing.
  - `--category <name>`: Override and force category for all imported concepts.
  - `--importance <1-5>`: Override default importance level (default: 3).
  - `--on-conflict <skip|warn|overwrite>`: Strategy for duplicate slugs (default: warn).
  - `--type-map <mapping>`: Custom type mappings. Format: "Type A=facts,Type B=concepts".
  - `--global`: Target the global brain.
  - `--project`: Target the project brain.

---

### `export`
Export a Total Recall knowledge base to external formats.
- **Usage**:
  ```bash
  npx total-recall export <output-path> --okf [options]
  ```
- **Options**:
  - `--okf`: Export as an Open Knowledge Format (OKF) bundle (required).
  - `--format <dir|tar.gz>`: Output format: directory or compressed tarball (default: dir).
  - `--strip-ssss`: Remove all SSSS-specific metadata fields, leaving only pure OKF.
  - `--global`: Source from the global brain.
  - `--project`: Source from the project brain (default).

---

### `backup`
Create local encrypted archives or push diffs to a remote private git repository.
- **Usage**:
  ```bash
  npx total-recall backup [options]
  ```
- **Options**:
  - `--global`: Back up global brain layer.
  - `--project`: Back up project brain layer.
  - `--push-git <remote-url>`: Initiates a secure diff git commit and pushes to the designated repository remote.
  - `--obsidian <path>`: Runs rsync mirroring memory vault directly to your Obsidian directory.
  - `--no-encrypt`: Skips GPG symmetric password encryption (saves as standard `.tar.gz` instead of `.tar.gpg`).

---

### `restore`
Restore your virtual file system from a password-encrypted tarball backup.
- **Usage**:
  ```bash
  npx total-recall restore <path-to-archive>
  ```

---

### `sync`
Pull compiled instruction shims and master files from a remote brain.
- **Usage**:
  ```bash
  npx total-recall sync --brain <url> --token <pat>
  ```

---

### `status`
Verify system health, connected clients registry, and daemon loops.
- **Usage**:
  ```bash
  npx total-recall status [options]
  ```
- **Options**:
  - `--json`: Emit machine-readable system metrics.

---

### `mesh`
Control-server (Headscale) mesh administration, cluster capability auditing, and remote execution.
- **Usage**:
  ```bash
  npx total-recall mesh <command> [options]
  ```
- **Commands**:
  - `status`: Show control-server reachability and credentials.
  - `doctor [--json]`: Concurrently audit reachability, runtimes (`node`, `docker`, `git`), and AI harnesses (`agy`, `claude`, `codex`, `gemini`, `ollama`) across all cluster nodes.
  - `nodes`: List registered mesh nodes and resolved network endpoints.
  - `ssh <node> [cmd…]`: Open an interactive or command-bound SSH session using recorded access.
  - `exec <node> [--json] <cmd…>`: Execute non-interactive remote commands over SSH with standardized `$PATH` export and structured exit code output.
  - `access <node>`: Show or configure recorded login account, SSH port, and key path.
  - `access import [--apply]`: Propose and optionally save access configs from `~/.ssh/config`.
  - `preauthkey [--reusable] [--ephemeral]`: Mint enrollment pre-authentication keys for new tailnet devices.
  - `policy <get|set|init-ssh>`: Manage Headscale ACL policies and initialize mesh-wide Tailscale SSH.

---

### `harness`
Metaharness orchestration across connected external IDEs, CLI tools, and local neural models.
- **Usage**:
  ```bash
  npx total-recall harness <command> [options]
  ```
- **Commands**:
  - `list`: Inspect all supported developer harnesses (`agy`, `claude`, `codex`, `grok`, `gemini`, `ollama`) with availability, versions, currency, and authentication status.
  - `usage [--json]`: Query harness account APIs for remaining 5-hour rolling session window and weekly quota percentages, version currency against upstream registries, and authentication freshness.
  - `dispatch <id> [--node <node>] "<task>"`: Headlessly invoke a specific harness with task instructions. Supports cross-mesh execution via `--node` and non-interactive `pipe_stdin` for Ollama models (such as `gemma4:latest`).
  - `council "<task>"`: Execute multi-harness consensus deliberations concurrently across all available engines and compare responses.

---

### `agent`
Lightweight process controller for background subagent tasks across local and remote mesh nodes.
- **Usage**:
  ```bash
  npx total-recall agent <command> [options]
  ```
- **Commands**:
  - `list [--json]`: List all running, completed, or failed agent processes from `sessions/agents.json`.
  - `spawn <harness> [--node <node>] [--name <label>] "<task>"`: Spawn an agent task detached in the background with stdout/stderr automatically redirected to session logs.
  - `status [id]`: Display execution state, PID, runtime harness, and log file path.
  - `logs <id> [--tail <n>]`: Stream recent log lines from local storage or over mesh SSH for remote nodes.
  - `kill <id|pid>`: Terminate an active agent process locally or across the mesh.

---

### `key`
Issue labels and grant scoped Bearer Personal Access Tokens (PATs).
- **Usage**:
  ```bash
  npx total-recall key create <name> [options]
  npx total-recall key list
  npx total-recall key rotate <id>
  npx total-recall key revoke <id>
  ```
- **Options for create**:
  - `--scope <list>`: Comma-separated access scopes (e.g., `chat:read,memory:write`). Default: `*`.
  - `--expires <date>`: ISO date (`2026-06-01`) or relative days (`30d`).

---

### `secret`
Manage API keys and credentials (stored in `secrets.enc`, not in the memory vault).
- **Usage**:
  ```bash
  npx total-recall auth secret set <key> <value> [options]
  npx total-recall auth secret generate <key> [--bytes 32] [--format hex|base64url]
  npx total-recall auth secret get <key>
  npx total-recall auth secret list
  npx total-recall auth secret rotate <key> <value>
  npx total-recall auth secret delete <key>

  # Executed rotation (3.22.0+)
  npx total-recall auth secret rotation-status [--json]
  npx total-recall auth secret rotate-auto <key> [--export-env]
  npx total-recall auth secret rotate-browser <key> [--headless] [--print-only]
  npx total-recall auth secret browser-logout
  ```
- **Options for set**:
  - `--provider <name>`: E.g., openai, anthropic.
  - `--scope <global|project>`: Scope the secret.
- **Rotation classes**: every key resolves to `self_generated` (TR mints it, no
  human), `provider_browser` (TR drives the console), `provider_api`, or
  `manual` (human-only, with a stated reason). `rotation-status` reports
  coverage across the whole vault.
- **`rotate-auto`** picks the method from the key's class. `self_generated`
  keys — `JWT_SECRET`, `DB_PASSWORD`, `*_WEBHOOK_SECRET` and friends — rotate
  fully unattended with no browser at all.
- **Console rotation** uses a persistent Chromium profile at
  `<brain>/browser-profile` (mode `0700`). It holds live provider sessions and is
  as sensitive as `secrets.enc` — never sync it; clear it with `browser-logout`.
  Values are captured from the browser clipboard inside TR's process, shape-checked,
  and verified against the provider API before replacing the old credential.

---

### `daemon`

Lifecycle commands and local `startup check` share canonical entry identity for the PID lock. A live different installation reports `conflict`; unreadable locks, liveness or entry paths report `unknown`. Both states block `start`, `ensure` and `stop` before direct or managed lifecycle changes. They never count as running. `status --json` retains its daemon string and adds `daemon_observation` with status, reason, PID, expected entry and observed entry when available. `daemon status` prints this observation separately from service-manager registration. An unresolved matching filename suffix does not verify an installation. Missing daemon source fails explicitly.

Manage the background worker independently of the REST server. `status` reports its PID and recent activity; restarting the REST server does not reload the worker.
- **Usage**:
  ```bash
  npx total-recall daemon <start|stop|status>
  ```

---

### `relay`
Manage the background local workstation session watch relay.
- **Usage**:
  ```bash
  npx total-recall relay <start|stop|status|once|install|uninstall>
  ```
- **Commands**:
  - `start`/`stop`: Run or kill the process manually.
  - `status`: Show process IDs and last sync execution timestamps.
  - `once`: Perform a single session scan and push pass.
  - `install`/`uninstall`: Register or remove launchd plist auto-start entries.

---

### `config`
Read, write, or hot-reload configurations dynamically in-process.
- **Usage**:
  ```bash
  npx total-recall config <get|set> <key> [value]
  ```
- **Examples**:
  ```bash
  npx total-recall config set daily_cap_usd 10.0
  npx total-recall config get yolo_mode
  ```

---

### `skill`
Search, install, security audit, and remove packages from the skills.sh registry.
- **Usage**:
  ```bash
  npx total-recall skill <command> [options]
  ```
- **Commands**:
  - `find <query>`: Query skills.sh sorted by installs rating.
  - `install <pkg>`: Download a skill, run static security analysis, and scaffold directories.
  - `scan <skill-name>`: Trigger a static security vulnerability audit.
  - `list` (or `ls`): Enumerate all active parent skills and sub-skills.
  - `remove <name>` (or `rm`): Safely delete a skill and re-compile rules.
  - `optimize [paths...]`: Audit skill ownership and entrypoint size. Explicit
    `--apply` performs verified lossless extraction; original instructions and
    references are retained. Ambiguous ownership requires review.

### `skill-manager` (installed plugin)

`configure <file>` selects a mesh node and authorized roots from JSON on that
node. `status` reports configuration and the last SSSS report. `audit` reads
packages under the configured roots and prints its findings without changing
skill files or saving a report. `optimize` follows the configured `autoApply`
preference. The daemon runs daily at 03:00 local time and processes changed
packages only.

If `total-recall skill-manager audit --help` lists `--config`, use
`total-recall skill-manager audit --config <file> --json` for a one-run scope.
Use the same JSON format as `configure`. To audit a checked-out skill, use an
absolute skill root with `scope: "repository"` and set `repoRoot` to the
absolute checkout path. The audit runs on the selected node and preserves the
saved scope and report. See the Skill Manager README for the configuration
fields.

---

### `command`
Manage custom project-local CLI commands dynamically.
- **What it does**: Writes or removes executable `.mjs` scripts in your project's local brain (`.agent/commands/`), allowing you to extend `total-recall` with project-specific orchestration logic.
- **Usage**:
  ```bash
  npx total-recall command <create|remove> <name> ["<code>"]
  ```
- **Commands**:
  - `create <name> "<code>"`: Instantiates a new executable CLI subcommand within the active project.
  - `remove <name>`: Deletes a previously instantiated project-local subcommand.

---

### `uninstall`
Completely purge background services, configurations, and shims.
- **What it does**: Stops background Relays and Daemons, unregisters macOS launchd plists/Linux systemd user units, removes editor shims, and deletes global configs.
- **Usage**:
  ```bash
  npx total-recall uninstall
  ```
> [!IMPORTANT]
> **Git Preservation Boundaries:**
> The uninstaller **preserves** local `.agent/skills/` and `.agent/memory-vault/` directories inside active git-tracked repositories to prevent instructional memory loss.

---


### `brain`
List, inspect or register brain layers. `total-recall brain status` shows the current project brain, physical global storage and the brains recall reads from here.

`total-recall brain list [--json]` lists the global brain and every registered project brain with its name, repository path, brain path, on/off state and whether recall reads it from the current directory. `total-recall brain select <brain> [<brain>…]` chooses the brains recall reads, by name, repository path, brain path or `global`; `--all` selects every brain that is switched on, `--clear` returns to the default (the global brain and this directory's project brain), and with no argument it shows the selection. A selection is saved for the project it is made in and does not change recall in other repositories. `brain off <brain>` excludes a brain everywhere, selected or not; ON only means it is not excluded. For a single call use `recall --brain` or `--all-brains`.

Use `total-recall brain relocate-global <dir>` to preview moving the home skills tree. Add `--apply` to perform the move. Choose a new local directory outside Git on the same filesystem as home. The command creates an owner-only destination and preserves the home skills path as a link. The move includes the global brain, skill catalog and shared plugins. Project brains stay in their own directories.

### `chat`
Launch an interactive CLI agent session connected to the active brain.
- **Usage**: `npx total-recall chat`

### `deploy-ui`
Build and deploy the React frontend dashboard locally.
- **Usage**: `npx total-recall deploy-ui`

### `doctor`
Run comprehensive health checks on the agent environment and repair broken symlinks or missing configurations.
- **Usage**: `npx total-recall doctor`

### `forget`
Delete a specific memory node from the vault.
- **Usage**: `npx total-recall forget <slug>`

### `friction`
Record a developer friction event or annoyance for the agent to optimize later.
- **Usage**: `npx total-recall friction "The build takes too long"`

### `generate-pat`
Generate a new Personal Access Token (PAT) for API usage.
- **Usage**: `npx total-recall generate-pat`

### `hash-password`
Hash a plaintext password for manual entry into `security.yml`.
- **Usage**: `npx total-recall hash-password <password>`

### `import-rules`
Import legacy markdown rules or `.cursorrules` into the structured memory vault.
- **Usage**: `npx total-recall import-rules <path>`

### `map`
Generate a visual CLI tree map of the current memory vault structure.
- **Usage**: `npx total-recall map`

### `migrate`
Run schema migrations to upgrade older SSSS layouts to the current specification.
- **Usage**: `npx total-recall migrate`

### `reset-password`
Reset the admin UI dashboard password interactively.
- **Usage**: `npx total-recall reset-password`

### `share`
Export a specific memory node to a shareable markdown format.
- **Usage**: `npx total-recall share <slug>`

### `snapshot`
Create a point-in-time archive of the current memory vault state.
- **Usage**: `npx total-recall snapshot`

### `startup`
Check the configured shared runtime or start missing managed local services.
- **Usage**: `total-recall startup check|ensure --json`
- `check` observes server health, authenticated instructions, daemon identity and SSSS tooling separately.
- `ensure` starts only missing configured managed local services. It never restarts a running, unknown or foreign process.
- Health and instructions probes each allow ten seconds and retry a transport failure once. HTTP authorization failures are not retried.
- `--app-check <registered-command>` and optional `--app-start <registered-command>` apply only to explicitly declared commands in the current repository.
- Older packages may use the registered `total-recall startup-check check|ensure --json` compatibility command.
- Use `total-recall status --json` and `total-recall daemon status` for follow-up diagnosis. `doctor` checks installation prerequisites and port availability; an occupied port alone does not prove an unhealthy running service.

### `start`
Start the primary REST API daemon process in the foreground.
- **Usage**: `npx total-recall start`

### `task`
Manage background CLI agent tasks.
- **Usage**: `npx total-recall task [list|kill]`

### `upgrade`
Pull the latest Total Recall system version and run self-update routines.
- **Usage**: `npx total-recall upgrade`

---

## ⚙️ Environment Variables (Env Overrides)

| Env Variable | Type | Default | Subsystem / Purpose |
| :--- | :--- | :--- | :--- |
| `AGENT_DIR` | String | `~/.agent` | Scaffolding directory root holding IDE shims and skills. |
| `TR_CLI_AGENT` | String | `antigravity` | Preferred CLI reasoning agent (`antigravity`, `gemini`, `claude`, `codex`). |
| `TR_CLI_MODEL` | String | `null` | Explicit model string override passed to the dispatched subagent. Supports `agent:submodel` format (e.g. `gemini:gemini-3.5-flash`) to specify both the agent and model dynamically. |
| `TR_CLI_TIMEOUT` | Integer | `300` | Process execution timeout threshold in seconds. |
| `GOOGLE_API_KEY` | String | `null` | Key for high-fidelity Gemini embedding generations. |
| `TR_EMBED_MODEL` | String | `gemini-embedding-2` | Preferred embedding model target. |
| `SESSION_SECRET` | String | `null` | Secret utilized to sign admin authentication cookies. |
| `PORT` | Integer | `3000` | Binding port for the Express REST server. |
| `HOST` | String | `127.0.0.1` | Loopback bind address configuration. |
| `TR_BRAIN` | String | `null` | Overrides active project local brain path detection. |
| `TR_PAT` | String | `null` | Authenticates remote REST commands directly. |
| `TR_DAILY_SEARCH_LIMIT`| Integer | `50` | Maximum daily outbound Google/Brave web search limit. |
| `XDG_CONFIG_HOME` | String | `~/.config` | Alternative configuration path pointer. |

---

## 📁 System Configuration Files

All JSON and YAML files reside securely under the consolidated meta-skill config path:  
`~/.agent/skills/total-recall/config/` (Global) or `<repo>/.agent/skills/total-recall/config/` (Project).

### `budget.yml` (USD Cost Caps)
Enforces outbound token caps. Updates reload dynamically:
```yaml
daily_cap_usd: 5.00     # Daily USD spending limit
weekly_cap_usd: 25.00   # Weekly USD spending limit
```

### `security.yml` (Sandbox & Access Control)
```yaml
dashboard:
  password_hash: $2b$12$R9...   # bcrypt-cost: 12 password hash
  session_timeout_seconds: 86400
sandbox:
  enabled: false                 # Hardened Sandbox defaults off for maximum safety
network:
  allowed_origins:
    - http://localhost:5173
```

### `agents.yml` (Prioritized CLI Agents Registry)
Defines the headless cognitive execution pipeline:
```yaml
agents:
  - name: gemini
    binary: gemini-cli
    enabled: true
    priority: 10
    flags: ["--non-interactive"]
  - name: claude
    binary: claude-code
    enabled: true
    priority: 20
```

### `secrets.enc` (AES Encrypted Credentials)
- Secure, GPG symmetrically password-encrypted binary container enclosing environment tokens (`google_api_key`, `github_token`, `openai_api_key`) with owner-only `0o600` access modes. Plaintext keys are never written to disk.

### What a server runs after an update

`total-recall update --defaults` provisions the package's default plugins in the machine's shared installation. `doctor` and `plugin list` identify missing or invalid shared defaults. Affected rows in `plugin list --json` include `default_installation` with the status, error and repair command. `update --status` reports the live `default_plugin_gaps` array so fleet maintenance can retry a peer whose install has drifted.

Files moving does not replace a running process. `total-recall update --status` and each `update --automatic` report list what the server on this host runs against the release (`current`, `stale`, `ahead`, `down`, `none` or `unknown`). `total-recall release verify total-recall-brain` fails while it lags. Automatic maintenance never rewrites a checkout a live server runs from: it reports `serving` and leaves the files alone.

`total-recall release verify <package> --version <version>` checks the requested version and its tarball even after npm's `latest` tag has advanced. The result also reports whether consumer packages resolve that exact version. `release all` runs these same checks after propagation. A failed `release propagate --json` also returns a nonzero exit status.

Where a per-user service (a LaunchAgent or a systemd user unit) runs the server from the global install, `update --automatic` replaces a stale server itself, after everything else in the run. It restarts through that service, which is a short gap, and counts it done only when `/health` reports the release. It waits for a moment with no open connection and gives up waiting after 6 hours, reporting `held` until then. A hold or a failed attempt counts as that machine's own failure, so peers dispatch maintenance to it again. A server that runs any other way is reported and left running. `TR_SERVER_AUTO_RESTART=0` opts a host out. A checkout under a LaunchAgent stays with `update --install-autopull`.

Where systemd serves the brain as a system service, replace it with no gap through the deploy plugin:

```bash
total-recall deploy release <version> --adapter-secret <DEPLOY_MESH_REFERENCE>
```

The binding names the node and the runner, `total-recall-server-release`, which ships with the package. It needs Linux with systemd, iptables and connection tracking active, and the node's global install at that exact version. It starts the release on the next port, checks it, moves new connections with one kernel rule, replaces the unit behind the rule, then moves traffic home and removes the rule. A failure leaves traffic on a healthy server, and `deploy retire` tries again. `update --install-autopull` refuses such a host, because a restart there has a gap.

### `update --all-brains`

Plan a uniform SSSS and Total Recall release across registered brains, installed plugin owners and nested package consumers.

- `total-recall update --all-brains`: read-only plan.
- `total-recall update --all-brains --apply --json`: pin published releases, use npm/pnpm, replace shared node_modules links with local installations and verify actual versions.
- `--repo <path>` (repeatable) and `TR_SYNC_REPOS` include extra roots.

Import aliases and dependency sections are preserved. Failed installs restore changed manifests, owner lockfiles and detached links; verification failures produce a nonzero exit. Existing newer previews require explicit resolution rather than a silent downgrade. This command changes local dependencies only.

## Optional developer invoke API

Ordinary `remember`, `recall` and `context` run locally without HTTP or cloud hosting. The full server additionally mounts `POST /v1/invoke` and `GET /v1/invoke/capabilities`; the memory-only server does not mount these routes. Use the server's actual configured loopback, private-mesh or hosted binding. Installing Total Recall does not publish an internet endpoint.

### Explicit key migration

Invoke uses the shared auth plugin's named PATs, roles, expiry, revocation and issuer records. Discover its current interface with `total-recall auth --help`; key management uses `auth key list`, `auth key issue <name> --scopes <csv> [--role <name>] [--expires <date>]`, `auth key revoke <id>` and `auth key role-set <name> --scopes <csv>`. Keep credentials in the auth owner's secure store and out of command arguments and logs.

An existing `*` or `sandbox:run` key does **not** opt into invoke execution. Dashboard cookies do not opt in either. Issue a deliberately named replacement with one of the following literal mode grants, then revoke the old key when its consumers have migrated. Existing keys keep their behavior on other routes; this policy describes invoke only.

| Mode | Required grants | Authority |
| --- | --- | --- |
| Restricted local retrieval | `invoke:restricted,ssss:read,brain:server` | Dedicated local search adapter against this server's brain only; no provider credentials or spending |
| Restricted fact creation | `invoke:restricted,ssss:write,brain:server` | Create descriptive facts in the server brain with generated identities; no instruction editing, credentials or provider spending |
| Restricted project memory | `invoke:restricted,brain:project-<uuid>` plus `ssss:read` and/or `ssss:write` | The same local read/fact adapters, bound to the registered and enabled project with that UUID |
| Full host developer | `invoke:full` plus the operation scope (or `*`) | Trusted host administration, including target files, auth-owned credentials, plugins, composed workflows and nested child operations |

`invoke:full,*` is an intentional full-administrator grant. It is unsuitable when command, file or provider-spending confinement is required. Full mode permits host credential operations when requested, and is not an operating-system sandbox or a per-provider spending quota. Child processes receive an allowlisted environment: ordinary API keys, `NODE_OPTIONS` and preload settings are removed; full mode retains the host identity and auth owner's credential-store configuration. The child carries caller/mode/target metadata for attribution, not a bearer token.

Role ceilings and the current issuer chain apply at every request. Full mode requires the literal `invoke:full` grant on every ancestor; a restricted or legacy wildcard issuer cannot manufacture a full-mode descendant. Delegation through auth must stay within the issuer's scopes and expiry. Invoke additionally denies work when an ancestor is unavailable, revoked, expired or no longer grants the requested scopes; cycles fail closed. A revoked/expired key cannot start another invoke. Running child processes are rechecked every 250 ms and their process groups are terminated when authority ends. Effects already committed, including external provider requests, are not rolled back.

### Request and discovery

Send a PAT in the Authorization Bearer header, and JSON such as:

```json
{"operation":"ssss.read","params":{"query":"project architecture","target":"server","limit":5}}
```

Restricted retrieval accepts only `query`, `category`, `limit`, `target` and `timeoutMs`. Omitted target means `server` and requires `brain:server`. A project-only key must specify `project:<uuid>` and carry the matching `brain:project-<uuid>` grant. Arbitrary paths, names and scope-changing flags are denied. The adapter searches the selected brain's local full-text index, verifies selected canonical Markdown and returns up to 20 snippets. A missing or corrupt full-text index fails explicitly; compile that authorized brain with the local CLI before retrying.

Register a project with the existing `total-recall brain register <project-path>` CLI. Registration creates and records a stable UUID automatically; in that project, `total-recall project-id --json` reports it. `total-recall project-id --all --json` remains available to reconcile older registrations and report repair counts. Malformed identity metadata is preserved and provisioning failure stops registration. Issue project scopes through the existing auth key CLI. For example, a project with UUID `aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa` uses scope `brain:project-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa` and target `project:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`. `brain:server` alone does not grant that project. Wildcard grants remain broad grants; use exact scopes when project confinement is required.

Project resolution uses the server's existing global project registry, verifies that `config/brain.json` carries the same UUID and that the brain occupies its canonical project location, and honors `brain off/on` state. Corrupt registry/toggle metadata fails closed; missing, ambiguous, unsafe or identity-mismatched project bindings cannot execute. No new project is registered by an API caller. Discovery lists only available granted target IDs, without host paths or project names. The server pins the selected canonical brain and rechecks its binding every250ms and before dispatch; unregistering, disabling, moving or changing its identity cancels running continuation. Host administrators and package source remain trusted.

Use `GET /v1/invoke/capabilities` or the `capabilities` operation to discover only executable operation families for this key. Restricted keys expose discovery and authorized `ssss.read`/`ssss.write`. Generic CLI/plugin/composed execution and decisions still have no confined owner adapter: they are denied even with broad family scopes and omitted from discovery. Do not migrate a restricted consumer to full mode just to bypass that denial.

Restricted writes accept only `content` (nonblank, at most 12,000 bytes), optional `category` equal to `fact`, optional `title` (1–200 characters), up to 16 plain lowercase letter/digit/hyphen `tags` (each 1–64 characters), an authorized `target` as above, and a positive numeric `timeoutMs`. Routing tags, `universal`/`absolute`, scope selectors, caller slugs/paths and all other metadata are denied. Text is stored as a Markdown body, never interpreted as CLI options or frontmatter. The memory owner fixes descriptive modality and generates a unique create-only identity; it cannot overwrite a prior record or edit rules. For example:

```json
{"operation":"ssss.write","params":{"category":"fact","title":"Local test result","content":"The glacier sample contains blue ice.","tags":["research"],"target":"server"}}
```

Successful results include `slug`, a relative `path`, `committed:true` and `indexed:true`. The canonical SSSS write uses a memory:create principal attributed to the caller, then rebuilds the local search projection without surface compilation, plugin generators or provider imports. The same owner is exposed locally as `total-recall remember fact "content" --confined-fact [--project|--global] [--title "title"] [--tags tag,tag]`. This mode deliberately accepts only those fact options. Instruction surfaces are not changed; ordinary remember behavior is unchanged.

Confined child filesystem permissions cover trusted package source/dependencies and the selected canonical brain, with writes limited to its vault/audit and derived directories. The adapter rejects symlink destinations. These controls execute trusted package code and do not isolate malicious host administrators or arbitrary plugins. This server serializes confined writes per canonical brain; another server or a full host administrator can still modify canonical state concurrently, and search remains a snapshot.

Full mode supports `cli.run` with a registered `verb` and separate string `args`, `ssss.read`, `ssss.write`, `composable.list`, `composable.run`, `decision.run` and `decision.predict`, subject to the operation's family scope. An optional absolute `target` selects a full-mode working directory; it does not confine a trusted host administrator to that directory. CLI names must exist in the built-in, active plugin or executable composed registry. Composed commands share the CLI's selected brain and resolve project commands, exact-member groups, then global commands; nested working directories, `.agents` brains and explicit root selection follow the existing brain owner. Composed names must not be shadowed by a built-in or active plugin. Discovery parses metadata without importing command code. Shell strings are never executed by the invoke dispatcher; full-mode owner code may intentionally execute nested commands.

### Resource and outcome contract

Parameters are limited to 16 KiB. The server allows four active requests total and one per key. CLI, restricted memory and both decision operations run in child processes with a 60-second ceiling, shortened by a positive finite `timeoutMs`, and a combined stdout/stderr cap of 256 KiB. Discovery reports the configured ceilings. Restricted memory children have a 128 MiB JavaScript heap ceiling and require a Node runtime supporting the permission flags; unsupported runtimes fail explicitly. Process-group enforcement requires POSIX. Client disconnect, ended authority, timeout and output overflow terminate the child group. A full administrator can intentionally run owner code with broader host effects; these controls do not establish malicious-code isolation or bound arbitrary external spending.

Mutation failures preserve known `committed` and `indexed` state. If the process is killed before it reports, `committed` is `"unknown"`. A failed response can therefore represent an already committed fact. Check canonical state before retrying; generated identities do not deduplicate retries. Revocation or outcome-audit failure after a reported commit preserves the mutation result but still returns failure. Canonical writes cannot be rolled back by cancellation.

Responses use `{ok,operation,result,error,scope,latency_ms}` for execution. Nonzero exit, signal, timeout and truncated output produce failed envelopes. CLI failures retain the real child exit/signal/termination fields; decision failures expose curated error codes without child diagnostics. Requested full-mode command output may itself contain sensitive data; routine audit records contain caller identity, operation, authorized target and outcome, never argv, memory text, tokens, stdout or stderr. Decision children resolve credentials through their existing auth owner and return structured typed answers or prediction results. Missing credentials, provider refusal and malformed owner output fail explicitly. A prediction abstention remains a valid advisory result; provider failure is not an abstention. Local cancellation closes in-flight connections but cannot reverse provider work already accepted or guarantee a refund. Provider spending ceilings remain open before the complete API resource contract can be called delivered.

Source verification covers focused dispatch/resource regressions, actual restricted fact write/read requests with disposable auth-owned keys, and the earlier independent agent's loopback round trip. This is staged hardening. Broader mutation/owner adapters, provider quotas and the complete packaging/upgrade/launch journey remain open; these checks do not certify a deployed endpoint.

Invoke authorization and outcome records are appended through the validated SSSS event operation in the `invoke` workspace. If the pre-execution audit cannot persist, work does not start. If outcome persistence fails after an owner completed, the response reports audit failure; it does not claim success or roll back the owner's effects. Check the owner state before retrying a mutation.
