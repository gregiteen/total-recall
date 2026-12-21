## 3.52.42 — 2026-12-21

- Converge server release home swap only after listeners bind every configured mesh address, and recognize matching-version source checkouts in daemon health observations.
- Route `total-recall flag` to the configured remote cloud leader with local-queue fallback, skip `ensureDependencies` on `--rules-only` preflight calls, and report Lesson Review inactive when Metaharness is paused.
- Bound CLI semantic-index embedding concurrency (`TR_CLI_INDEX_CONCURRENCY`, default `2`), skip false per-node offline claims when the mesh control plane does not answer, skip hot SSD cache hydration on disk pressure instead of failing dependency verification, and ignore metadata-only `ctime` bumps in plugin router freshness checks.
- Sync bundled default plugins (`auth` `1.3.21`, `automations` `1.4.20`, `code-quality` `0.4.14`, `decision` `0.4.6`, `meta-harness` `0.5.83`, `openwiki` `0.5.10`, `operator-alerts` `1.1.21`, `plugin-manager` `0.1.5`, `project-manager` `0.2.10`, `security` `0.4.9`).

## 3.52.41 — 2026-12-19

Follow the [all-node rollout checklist](RELEASE.md) for this and future releases.

- Rank owner commands by intent and show incomplete or inactive operations in the compact catalog. Validate generated command effects before replacement.
- Report the operator pause separately from adapter checks. Reduce unrelated skill matches and repeated lookups. Size Antigravity pages for the encoded output.
- Verify scaffold copies against the pinned inventory and support targeted native dependency repair.

- Include the global Total Recall skill before task rules even when the task selects another skill. Use the packaged entrypoint when the global source is unavailable.
- Pin Skill Manager 1.2.16 and verify the public scaffold against its manifest.
- Reject redirected owner searches in the preflight gate.

## 3.52.27 — 2026-12-15

- Fix context-capsule & CLI-discovery gaps: surface `total-recall plugin list` / `total-recall help "<topic>"` pointers in preflight without bloating capsules, auto-include `git`/`code-quality` skills for matching actions, exclude `SUPERSEDED:` rules from capsules, filter archived/snapshot docs in task context while boosting `in-progress` plans, and improve semantic CLI index ranking.
- Harden plugin lifecycle, CLI cold-start, and daemon stability: lazy-load Auth secrets store and CLI curator so `plugin --help` and CLI commands work when Auth is locked; filter `plugin library --plugin <id>` capabilities; guard `vault-cache` against caching when `fs.watch` fails in long-lived mode; fix fail-closed rule-contradiction safety; add embeddings index OOM prevention and `>100 MB` size warnings; and raise `publishedBrainPackageVersions` `npm view` timeout to 60s.
- Rebuild dashboard bundle with missing onboarding client brand SVGs, sync bundled `tr-plugin-meta-harness@0.5.79` (env-driven `TR_BLOCKED_WORKSPACES` hygiene fix), and clear all remaining `R7` quality gate baseline failures (9/9 gates, 505/505 test files).

## 3.52.26 — 2026-12-11

- Ship a restricted memory-only daemon that ingests sessions, syncs repository memory, and compiles without semantic inference. Skip task dispatch, cron, plugin services, and automatic updates in this mode.
- Persist the daemon mode outside the package with `total-recall daemon mode memory-only`; an upgrade or a full-mode environment variable cannot clear the stored restriction. Explicitly set `daemon mode full` and restart when ready to resume.

## 3.52.25 — 2026-12-11

- Align the Core engine and all default plugin dependencies on SSSS 0.15.0; pin Skill Manager 1.2.9 and its exact public skill projection.
- Preserve repository-bound lesson evidence when pruning queues; retire superseded synthetic batches and refuse unsafe apply on older Core.
- Consolidate contiguous lesson reviews and require revision/evidence for CLI curation to reduce unnecessary background work.
- Ship same-session Codex rule acknowledgments, authenticated Git visibility checks, manual Metaharness admission, and the OpenWiki orchestration migration.
- Release checks cover the exact package, fresh install and update paths, harness hook setup/removal, vault preservation, public scaffold state, and dashboard build.

## 3.52.24 — 2026-12-05

- Bump the package to 3.52.24. Version 3.52.23 was staged on npm first.
- Guard the plugin state store: the optional `kernel.recover` call and the idempotency prune are now safe on older `@ssss/cli` resolutions.
- Carry the verified Core fixes from the preceding cycle into the release: preflight, disk-pressure update, startup health, and the skill-write gate.

## 3.52.23 — 2026-12-05

- Automatic durable task-queue hygiene: TTL expiry, deduplication, and depth pruning.
- Lesson Review enforces a one-hour queue expiry and auto-batches archived reviews.
- Sync the bundled plugins and add the web-push dependency.

> **Unreleased after 3.52.24.** `bb641cdf` stops the daemon restart loop and reconciles the scaffold across preflight, OpenWiki and auto-pull; `b099b68b` makes preflight judge a command under the directory it actually runs in. Neither commit is in the published 3.52.24 tarball.

> **Pending integration:** Install native incremental acknowledgments for interactive Codex and migrate the scoped pilot hooks to the installed CLI. Unchanged rules carry forward and safe additions append in order. After compaction or a rule revision or removal, acknowledge again in the same session. The complete current acknowledgment supersedes earlier copies. The gate waits for Codex to confirm every part and checks the receipt for that session. Review and trust the installed hooks in Codex with `/hooks`.

## 3.52.22 — 2026-12-04

- Follow the recorded Git source for default plugins in manual and automatic updates. Automatic Git replacements pass the Security scan first. Stage replacements before switching the installed copy, keep the previous source tree, and refuse to replace linked or locally modified installs. Bundled refresh and record reconciliation preserve Git-owned defaults.

## 3.52.21 — 2026-12-03

- Remove built-in background Research from the CLI, API, MCP tools, daemon, dashboard, and browser extension. Existing memories remain in their vaults.
- Bundle Auth 1.3.10, which drops the old credential-triggered Research integration and includes the device pairing API.
- Generate the default route inventory in an isolated brain so local plugin settings cannot change the result.
- A preflight acknowledgement waits up to ten minutes for its own `context` and `rules verify`. The 60 second limit failed acknowledgements on a busy machine, and the agent was left with no tools. A timeout now says so and asks for a rerun.
- Move the indirect `mongoose` dependency to 9.13.2 for GHSA-xfcm-rmv3-crmq and GHSA-25v4-hrwm-qj9f.

- Verify exact published versions even after npm's latest tag advances. A failed JSON propagation report also returns a nonzero exit status.
- Select approved models for lesson follow-up, fail over before a write job starts, and let Metaharness set the deadline for detached fixes.
- Review prospective rule changes against related rules and routed skill instructions before activation. An unavailable review preserves the proposed change as a draft.
- `rules check` compares draft wording with active rules visible to the current repository and reports advisory matches using local text.
- Bundle Metaharness 0.5.33. After an independent review approves the exact commit, the orchestrator pushes it, verifies that it reached the default branch, and removes the finished job branch.
- Shared startup instructions identify how the interactive agent uses Metaharness and direct lesson follow-ups to the owning registered checkout.
- Report missing shared default plugins and keep explicit Git install sources available for manual updates. Bundle Git 2.4.1 for registry reporting and safe worktree cleanup.
- Preflight documents and admits the Git owner's standalone literal search of tracked files after a Total Recall consultation.

- Repository instructions require explicit sharing for global rules. Use a repository binding, the universal tag, a local policy grant, or a skill route to share a rule with the intended scope.
- The bundled skills come from Skill Manager 1.2.6, which removes the retired Research commands and API from the Total Recall skill's reference. The plugin skill (1.2.1) states that cards are retired, that every Home and block is hand-authored, and the branding rules. Its verify checklist names `code-quality plugin-check` again.
- `plugin create --api-key` directs operators to the Auth plugin for key entry. The generated secret description and README name `total-recall auth secret set <KEY> --stdin`.
- A default plugin refreshed by a package upgrade is replaced as one unit. The new files are staged, the installed copy is renamed aside and the stage renamed into place, keeping installed dependencies; a failure puts the previous copy back, and a refresh that was killed part-way is undone on the next start. The refresh used to delete the installed files and copy the new ones in place, so an interruption left a required plugin such as auth half-written.
- `plugin list` and `plugin info` state who keeps a plugin current (`managed_by`: `owner`, `package` or `install`) and no longer report a linked plugin as modified. `plugin update --check` says whether each default plugin matches the bundle this package ships (`package_state`). `plugin list --json` names scheduled tasks that never run because no node is selected (`placement_state`, `selected_node`).
- The dashboard can add a plugin from the configured Plugin Store: `GET /api/plugins/store/:id` and `POST /api/plugins/store/:id/add`, with a sign-in step that can be cancelled.
- `total-recall connect dot --from <file.md> --out <new-file.md>` makes a local copy of selected project Markdown for a manual Dot handoff.

The four changes above come from the 2026-11-28 launch work kept on `wip/main-checkout-rebase`. Its prepared-rules files, core page notes and identical-text rule dedupe were not merged: concise rule wording, the Page Notes plugin and near-duplicate review replaced them.

- `remember`, lesson placement and changes to active rules through `edit` or `rules sort` check nearby active rules and routed skill text through included-plan reasoning. `remember --supersedes <slug>` archives a confirmed conflicting rule before activating its replacement. If review is unavailable, the proposed rule stays a draft. Lesson conflicts produce a draft and one operator question in `lessons status`.

## 3.52.20 — 2026-12-02

- Lessons Reviewer records an evidence-backed choice between a general rule and a scoped skill change. Skill-specific placements go to Skill Manager. Long review windows retain their source offsets across bounded requests.
- Task context loads relevant skill instructions and binds each delivered global or repository layer to its preflight receipt. The scaffold ships a verified projection of Skill Manager 1.2.4 and keeps the public operating protocol independent of local project rules.
- `code-quality run --tier full` includes the configured test suite and records the execution host. Existing gate declarations using `remote` remain compatible.
- The brain updater verifies a pnpm global store's package links and selected layout before accepting shared dependencies or applying a store change.

- Every rule has one place. `rules sort <plan.tsv> [--apply]` applies a reviewed plan that sends each rule to every task, a kind of work, a repository's brain, a skill, a fact, or a keeper it duplicates. A rule that leaves is archived and names its successor. `rules sort --status` counts rules per place and lists rules held for a skill that are not yet written into it.
- `routes_to_skills` is now used. A routed rule leaves every task capsule. `context --skill <id>` prints the rules held for a skill, and the gate denies that skill's commands, and working tools after its `SKILL.md` is read, until the session has received them. `edit --routes-to-skills` sets the field.
- Preflight prints the rules for every new task. The one-line acknowledgement applies only to the same task acknowledged again within 15 minutes. The capsule size is reported once per change of rules, not once per action.
- `snapshot create --project` saves the project vault. It saved the global vault whatever layer was asked for.

## 3.52.19 — 2026-12-01

- Recognize the old local server after an atomic global package update so maintenance can restart its verified LaunchAgent.

## 3.52.18 — 2026-12-02

- `rules draft --propose` queues an included-plan applicability review and writes its proposed policy for operator review. It reports the read-task rule count before and after and applies nothing.
- `rules prune --review-near-duplicates` lists the locally found pairs that await review.
- Recover interrupted plugin-state commits before validating the next write so Auth audit logging can resume after a restart.

## 3.52.17 — 2026-12-01

- Give included-plan rule reviews a regular daemon turn and persist quota deferrals.
- Record cancellation reasons, recover eligible lesson windows, and dispatch local fixes through durable Metaharness jobs. Preserve supporting lessons and proposed edits on matching rules.
- Queue rule merge proposals for operator review. Keep original directives and applicability unchanged during review.
- Continue bounded Dream cycles, run Skill Gap research on included usage, and expose optimizer review requests in Automations.
- Stage and verify updates to the global CLIs before exchanging the installed packages atomically on macOS or Linux.
- Carry SSSS 0.14.8 in core and bundle the current releases of every default plugin. Owner discovery ignores linked worktrees.
- Override `tar` to 8.0.5 for GHSA-25mm-r35j-6hgm in the development tree.

## 3.52.16 — 2026-12-01

- Bundles Metaharness 0.5.28 so included-plan rule rewriting and verification have room for their complete startup capsules within bounded one-turn jobs.
- Updates dependencies to resolve the npm audit findings in the CLI and dashboard.

## 3.52.15 — 2026-12-01

- Context, preflight and harness capsules deliver every applicable rule in verified concise wording or its full original. Size targets report capsule pressure. Original wording is available through `compact --expand`.
- `rules concise --status` reports coverage. `rules concise --run` uses two independent Metaharness passes on included plan usage. Rule writes enqueue generation and daemon maintenance backfills pending rules. Source changes invalidate the reviewed wording.

- Skill Manager removes retired injected memory from authorized skill packages and refreshes their optimization manifests. Rebuild reports the indexes it actually writes.

- Bundles Metaharness 0.5.27 with plan-only dispatch and a fresh one-turn job for each background reasoning pass.

## 3.52.14 — 2026-12-01

- A short rule version goes stale only when the rule's text, tags, status or scope changes. The fingerprint no longer covers bookkeeping fields (`updated`, `last_accessed`, access counts, citations), which made entries stale in every brain without any edit. Entries stored with the earlier hash stay valid while it matches.
- `rules verify` passes with out-of-date or orphaned short versions and reports them in one line (`stale` and `orphan` in `--json`); preflight prints no note for them. A short version of an archived rule is an orphan.

## 3.52.13 — 2026-12-01

- The lesson reviewer saves only standing directives. Every rule candidate carries a `scope`; `task` (an instruction for one deliverable, search or piece of work) and a missing scope are not saved, and the review log counts them. One-task instructions saved as global rules had grown the rule set from 74 to over 600.
- `connect claude-code` turns Claude Code's auto memory off (`autoMemoryEnabled: false`), so lessons are saved through Total Recall and reach every harness. `doctor` warns when it is on and counts leftover auto-memory files.
- Bundles Metaharness 0.5.25: Antigravity runs on the signed-in personal Google plan after `included-bind-agy`, with the plan forced and no Google API key or Cloud project in its environment; routing names an unbound Antigravity. Grok and Cursor documentation is read from docs.grok.com, and a refresh that collapses to a fraction of the last complete set keeps the last set. Managed Codex jobs keep resumable history outside the interactive chat list.

## 3.52.12 — 2026-12-01

- Restores the 7,000-token delivery cap on a configured `context_budget`. 3.52.11 honored larger saved values, and many brains carry 20,000, which tripled every capsule. The cap stays soft: without `--budget` the capsule still grows to hold every rule and preflight notes it, so the rules check cannot lock agents out.
- The Total Recall skill tells agents to search the cached official harness documentation (`meta-harness docs-search`) before the web.

## 3.52.11 — 2026-12-01

- `rules verify` and `rules audit` no longer fail when a capsule needs more than the default budget even compacted. `context` already grows to hold every rule, so verify now reports that as a ⚠ warning naming the size it grows to, and preflight shows it as a note instead of refusing every acknowledgement. An explicit `--budget` stays strict. (Before this, one long rule could lock every agent out of preflight.)
- `context_budget` is honored as set. It was silently capped at 7,000, so a larger setting did nothing; 7,000 is now only the default, and the budget is a soft cap that grows with a note when the rules need more.
- Gate denials and the prompt reminder name every command that runs before acknowledgement, including `rules`, `compact` and `help`, so a failing rules check can be repaired from inside a session.
- The Total Recall skill tells agents to run `plugin library` and the owning plugins' `--help` before designing or briefing work, and to reuse those plugins.
- `npm audit fix` for new cross-spawn, minimatch and frontend advisories.

## 3.52.10 — 2026-12-01

- Plugins can provide composed-command directories: a plugin declares `cli.command_directories: "<module>#<export>"` and core resolves its commands ahead of the legacy folders within each scope (project, group, global), honoring per-entry name allowlists, for CLI dispatch, invoke, instruction projection, the plugin catalog, the semantic index and scheduled command validation. Invalid or throwing providers are ignored with one warning.
- Bundles Composable CLI 0.4.1: one command store in the plugin's state directory (under `AGENT_DIR`) with scope, project, group and node metadata; `command migrate`, `command release` and hash-verified `command sync`; background reports go to the store. Repositories no longer receive `.agent/commands` or `.agent/reports`. A project with no git origin and no Total Recall `project_id` is identified by its real path. Legacy folders remain a fallback until migrated.
- Bundles Automations 1.4.6: scheduled-command validation resolves through core's provider-aware composed-command directories, and falls back on older cores.
- Importing a composed plugin asks the composable-cli owner whether the command exists instead of checking a folder.
- Bundles Metaharness 0.5.22: the runaway breaker counts real agent launches once; `--background true|false` works for resume and fork; detached and pipeline implementer jobs get 60-minute defaults and resume keeps its deadline; a failed implementer keeps its edits on the job branch; a Codex goal continuation no longer fails the goal check; isolated jobs no longer fail their goal check on the harness-owned commit.
- Plugin handlers receive their effective host timer as `TR_PLUGIN_TIMEOUT_MS`.
- A plugin that answers its own help answers `<plugin> <subcommand> --help` while inactive in a repository.

## 3.52.9 — 2026-11-30

- `total-recall context-stats` reports final CLI readiness, compaction and encoded response size alongside raw compiler pressure. Older CLI records show an unknown delivery outcome.
- Bundles Metaharness 0.5.14. Executed tasks return final output and exit status to the calling harness's background task. Cline and OpenHands use their documented headless commands and completion output.
- Native plugin CLI commands can declare a longer deadline for jobs that take more than ten minutes.
- The bundled Metaharness runtime can load its SSSS lease dependency before a separate plugin installation.
- Dream avoids comparing text for rules with the same polarity and reuses analyzed rule bodies across conflict candidates.

## 3.52.8 — 2026-11-29

- `total-recall task retry <slug>` puts a failed daemon task back in the queue with a fresh retry count, keeping its last error; `task retry --failed [--executor <id>] [--limit N]` does so for failed tasks oldest first, five per run by default, so a backlog cannot flood the daemon.

## 3.52.7 — 2026-11-29

- Lesson reviews fix what a session left unresolved. The review now lists `unresolved` problems with an exact quote as evidence; each (at most three per window, once per problem and repository) becomes a `lesson-fix` task that the daemon hands to `meta-harness route --execute` in that repository. The brief requires reading the project docs, logging to the tracker, a failing test first, and committing, pushing and publishing through the repository's own protocol. Lesson pauses and holds apply to these tasks.
- `total-recall flag "<problem>" [--fix "<how>"]` queues the same fix from the current repository, so an agent can hand off a problem it found mid-task instead of derailing.
- `backup` writes to the configured `backup_dir` (`config set backup_dir <path> --global`, or `TR_BACKUP_DIR`) and, once one is set, refuses any destination on the drive that holds the home folder, and refuses outright when the backup drive is not connected. Without `backup_dir`, the home folder stays the default.
- `total-recall prune [--dry-run] [--json] [--global | --all-brains]` runs the brain cache policies on demand instead of waiting for the daemon's six-hourly pass.
- Every `preflight ack` lists the CLI commands that match its task, from the same semantic index as `total-recall help "<query>"`, including when the rules are unchanged and the capsule is not reprinted. An agent sees the existing command before it decides one is missing (`--json` adds `commands`). The lookup is capped at four seconds.

## 3.52.6 — 2026-11-29

- Fleet maintenance reaches peers again. It started each peer's `update --automatic --local-only` with a hand-made `nohup … &` through `mesh exec`, which Mesh 0.3.6 refuses, so every peer dispatch failed. It now starts that maintenance as a mesh job (`mesh exec --detach`), with its own log and exit status. A mesh plugin without jobs is reported as such, never worked around.
- The preflight gate reads a command sent to a node like a local one. `ssh [options] <host> '<command>'` and `total-recall mesh exec|ssh <node> [flags] '<command>'` carried a search past it as quoted text, including to this same host when it was the node named; the search sent there is now refused like the same search run here. A plain remote command and a commit message that mentions grep still run (WA-05).
- An in-place `perl` edit with bundled flags (`perl -0pi -e 's/…/…/' file`) is an edit, not a search. The gate read only flags that start with a letter, so `-0pi` hid its `i`, and replacement text such as `<node>` looked like a filehandle read.
- The preflight gate no longer refuses a script that only reads a value out of structured output. 3.52.4 counted any read plus `indexOf` or `includes` as a search, so pulling one field out of JSON on stdin was refused. A script that reads a file and matches it is still a search; one that reads stdin is a search when it also selects lines or items (split on newlines, iterate them, `filter`, `readline`). Every search 3.52.4 refused is still refused.
- Bundles Git 2.3.5. A secret-firewall refusal names where the match is: `KEY in path:line` for a commit, `path＠commit:line` for a push, instead of only the key. Also brings 2.3.4's skip of submodule entries.
- A server's `/health` no longer reports `degraded` just because nobody asked for a while. It refreshed the daemon placement and the leader's health only when a request arrived, and an observation older than 30 s counted as stale, so any monitor polling less often than every 30 s only ever saw `daemon-placement-stale` or `leader-observation-stale`. The server now keeps both refreshing in the background for 10 minutes after the last `/health` request, with one refresh chain each. One-shot checks such as `startup check` are unchanged.

## 3.52.5 — 2026-11-29

- A server's `/health` no longer reports `degraded` just because nobody asked for a while. It refreshed the daemon placement and the leader's health only when a request arrived, and an observation older than 30 s counted as stale, so any monitor polling less often than every 30 s only ever saw `daemon-placement-stale` or `leader-observation-stale`. The server now keeps both refreshing in the background for 10 minutes after the last `/health` request, with one refresh chain each. One-shot checks such as `startup check` are unchanged.
- Lesson review windows are deleted once they are not needed. Each queued review copies up to 32,000 characters of a transcript into `lesson-reviews/`, and nothing removed the copy afterwards: one brain held 9,752 of them (415 MB). A successful review now deletes its own window when it writes the range's `.done` marker, and a new cache policy (`lesson-review-windows`) removes any window whose range is done, whose task is completed or cancelled, or that has had no task for a week. Pending, running and failed reviews keep theirs. `.done` markers and cursors are never removed, so a range is never queued twice.
- The server's memory results name their brain. `GET /api/memory` nodes and `POST /api/memory/search/semantic` results carry `brain` (`global`, the project name or `tenant:<name>`), never a path, so a client that asks for several brains knows where each result came from. Two project brains that hold the same slug are no longer collapsed into one result; a project memory still shadows the global one with the same slug, as the dashboard expects. A brain switched off with `brain off` is refused on these routes with 409 instead of being read, matching `recall --brain`, and `GET /api/brains` reports `enabled` for each brain.

## 3.52.4 — 2026-11-29

- Bundles Mesh 0.3.7. `mesh exec <node>` keeps each word of a multi-word command whole: `mesh exec box sh -lc 'a; b'` runs `a; b` on the node. The words were joined with spaces and split again by the node's shell, so only `a`'s first word ran and a word such as `it's` broke the line. One argument still runs as a shell line, and a shell operator given as its own word (`&&`, `|`, `;`) stays an operator. Also brings `mesh exec --detach` jobs and `mesh job` from Mesh 0.3.6.
- Compiles embed by default. No switch turns embeddings off: `TR_EMBEDDINGS_DISABLED` is removed and no compile passes `semantic: false`. With no embedding provider a compile falls back to the labelled lexical path. A save embeds only what changed, and a rebuild never deletes vectors before writing new ones. A compile given its own `derivedDir` no longer borrows another brain's CLI index (R-37).
- Bundles Metaharness 0.5.9: its release check no longer touches live DSH homes.
- The preflight gate refuses every way of searching text that grep would do, not only `grep`, `rg` and `ag`: inline node and python scripts that read and match, awk, sed and perl pattern scripts, and `git log -S`/`-G`, including after pipes, `xargs`, `find -exec`, `sh -c` and in heredocs or temporary scripts. Repository scripts and editing scripts still run.
- `plugin install --replace` over a linked install no longer deletes the linked checkout's `node_modules`.
- Default plugins refreshed from the bundled package get a true install record (bundled source, current hash); files that differ from the bundle, and links, are left alone.

## 3.52.3 — 2026-11-29

- Automatic maintenance fast-forwards a linked plugin checkout that has fallen behind. A plugin linked to a git checkout was reported `linked` and never pulled, so on a host where those checkouts are install clones they drifted: on one node, seven had not moved in two weeks, still pinned an older SSSS release exactly, and broke brain provisioning when the host's SSSS moved on. Now a linked checkout that is clean, on its upstream's default branch, with nothing unpushed and only behind is moved with `git merge --ff-only` and reported `linked-updated` (`linked-behind` with `--check`). Any other linked checkout is left exactly as it is and reported `linked` with the reason: uncommitted changes, unpushed commits, another branch, no upstream, or an unreachable upstream. A linked checkout is still never replaced, reset or stashed.

## 3.52.2 — 2026-11-29

- `edit <slug> --superseded-by <successor>` links a rule to the rule that replaces it and takes it out of force (deprecated unless `--status archived` is given; it cannot stay active). The successor must exist in the project or global vault; `--superseded-by none` clears the link. Before this, no command could set `superseded_by`, so a corrected rule could only be deprecated without naming its correction.
- `rules prune --apply --json` and `rules prune --archive --json` now do the work. With `--json`, prune printed its report and stopped, so stale curation stayed in place, preflight kept failing on it, and candidates were never archived, with nothing to say so. The JSON report now gives `dropped` and `archived`, and a failed write exits non-zero.
- The task capsule folds a rule away as a duplicate only when its text is the same as another rule's. It also folded rules whose embeddings were merely alike, so distinct rules (and a rule and its opposite) were listed under "Duplicates" and their text never reached the agent.
- Bundles Automations 1.3.1: `automations place <plugin> (--node <hostname|self> | --off) [--task "<command>"]` chooses the mesh node that runs a plugin's selected-node tasks. Before it, a placement could only be written by hand into the plugin record.

## 3.52.1 — 2026-11-29

- `release verify` agrees with `update` about a checkout with nothing installed. `update` changes only the pin of a checkout that has no `node_modules`; verify then failed that checkout as `not-installed` although nothing there runs a stale copy. It now passes it as `pin-only` when the pin names the release, and fails it as `pin-behind-not-installed` when the pin lags. A checkout that has `node_modules` but no copy of the package still fails.

## 3.52.0 — 2026-11-28

- Recall can read any brain on the machine, and every result names its brain. `recall "<query>" --brain <name|path>` (repeat it for several) and `--all-brains` choose the brains for one call; `brain select <brain>… | --all | --clear` saves the choice for the project it is made in; `brain list --json` prints every brain with its name, paths, on/off state and whether recall reads it from here. Until now recall read only the global brain and the working directory’s project brain, so a memory in another registered project could not be found, although `brain list` showed that brain as ON. ON only ever meant "not switched off". Text results carry `[brain]` and JSON results carry `brain` and `brain_path`. Reading another repository’s brain writes nothing to it: no access record, no index, no field compile. A brain that is switched off is never read, and an unknown brain name fails instead of searching something else. `context` and the preflight capsule are unchanged.
- `remember`, `edit` and `forget` accept `--brain <name|path>` (repeat it for several brains; `global` names the global brain), so a memory can be saved into, changed in or deleted from another repository’s brain without changing directory. Each named brain gets the same validated write, event log entry and compile as a write made inside that repository; nothing is copied between brains. A write always names its brains on the call: the selection saved by `brain select` governs what recall reads and never redirects a write. An unknown or switched-off brain fails before anything is written.
- Local recall matches other endings of a query word: `decommission` finds a memory that says `decommissioned`. An exact word still ranks first. A query word such as `constructor` no longer breaks the body search.
- `total-recall help "<task>"`, the instruction quick reference and the top-level help describe brain selection.

## 3.51.2 — 2026-11-25

- The default context budget grows to the size a project's rules need. A project whose rules needed more than 7,000 tokens was refused outright, which stopped lesson reviews and dispatch there. An explicit `--budget` stays exact.
- A lesson that is already saved is not a failed review. `remember` exits 3 for a duplicate rule, the review keeps its other rules and completes. `lessons status` counts failed reviews with their errors, and a failed task keeps its error.
- Rules are ordered by their own fields. No rule is named in core code, and a spec fails if one is named again.

## 3.51.1 — 2026-11-25

- A saved Claude session counts the same turns as its transcript. Tool results, meta rows, compaction summaries and injected text were saved as prompts, so one session with 3 prompts could queue dozens of lesson reviews. Existing cursors migrate once without queueing the past, and a saved session rebuilt with fewer turns no longer stops the scan.

## 3.51.0 — 2026-11-25

- Creating a project brain sets up what the installed plugins own in it. `init --project`, `brain ensure`, `brain register` and `plugin create` run the `project-provision` module of each enabled plugin that declares one, and report what it did. A failing plugin never undoes the brain. `plugin create` also gives the new repository its own brain.
- Bundled code-quality 0.4.0: `ensure` gives a repository its quality gates from the commands it already declares and never replaces a list; `coverage` shows which registered repositories have gates; `plugin-check` validates a plugin's working tree, replacing a gate that could not fail; `gate-status` puts a missing gate list in `startup check`. A gate list with a `grep-forbid` pattern can be recorded again: the contract had rejected every one.
- Carries SSSS 0.14.6 in core and in every bundled plugin. On 3.50.3, `brain ensure`, `init --project`, `new` and `plugin create` failed wherever a newer SSSS package was installed globally, because a package elsewhere on the machine hid the pinned one. The SSSS plugin (0.2.3) now picks the engine at the version it pins.
- The bundled Metaharness (0.5.5) and OpenWiki (0.4.2) are the 3.50.3 releases with the SSSS pin changed. Edits made to them only in this repository after 3.50.3, including a runner for OpenWiki that used a Claude subscription token, are not part of this release.
- The daemon skips unchanged transcripts and reads only the ledger in its budget check. Lesson reviews skip unchanged sessions and rewrite a cursor only when it changed. Dollar caps apply to metered spend, not to native token estimates.

## 3.50.3 — 2026-11-17

- A server or daemon still running from the copy an npm upgrade retired is recognised as this install's own process, so `server ensure` and `update --automatic` can replace it. npm renames the old package folder to `.total-recall-brain-<random>` and deletes it; the process kept running the old release from that missing folder, its identity read as unknown, and every lifecycle command refused to touch it. The Mac mini's server had been serving 3.49.5 this way through three releases.

## 3.50.2 — 2026-11-17

- The preflight gate no longer makes the session the user is talking to route its own task through Metaharness, and no longer denies its writes because a route picked another harness. Routing is for work handed to another harness; raw harness launches (`codex exec`, `claude -p` and the rest) still point at `meta-harness route --execute`. The gate's route stamps, route selection record, `preflight mode --router` and the hook that recorded route results are removed. Generated agent instructions now say to do the work and to use `route --execute` when handing it off.
- The bundled Metaharness (0.5.4) no longer declares a router to the gate, and its `adoption` report no longer requires a router mode.
- Metaharness 0.5.4: the runaway circuit breaker that runs before every dispatch and background reasoning run reads only sessions from the last hour. In 0.5.3 it parsed seven days of every Claude and Codex session log on each dispatch, which took seconds per dispatch and made the cancellation tests time out. Its tests no longer read the machine's real Claude logs.

## 3.50.1 — 2026-11-17

- The bundled Operator Alerts plugin (1.1.1) names Total Recall contributors in its license. 3.50.0 shipped a license naming a private product, which the repository hygiene test rejects.
- `deploy release` stops a daemon that was started outside the server's systemd unit before it moves the checkout, so the new server starts a daemon on the new code. Such a daemon survived the unit stop, and the new server kept it because it ran from the same path; the cloud reported 3.49.6 while its daemon still ran code from four hours earlier.
- `daemon ensure` on a systemd host with no `total-recall-daemon` unit refuses before stopping anything. It had stopped the daemon and then failed to start the missing unit, leaving none until the server's watchdog restarted it.

## 3.50.0 — 2026-11-17

- Core alerts manifest contract, bundled Operator Alerts, top-level analytics and usage-tracker telemetry.

## 3.49.6 — 2026-11-17

- Background lesson reviews no longer review themselves. Each review was a harness session that was then ingested and queued for review again; the loop queued about 3,200 reviews and drained plan usage with no prompt from the operator. Total Recall's own reasoning jobs are now recognised by their root prompt and by the inherited Metaharness environment, and are never ingested, queued or run as reviews.
- `lessons pause [--cancel-pending] | resume | status` stops queueing and running automatic reviews, and can cancel queued reviews and the skill-gap tasks they filed. `status` shows a usage hold (`heldUntil`).
- A lesson turn is something the person typed. Hook output, `<system-reminder>` text, slash-command output, task and session notifications, interruption notes, compaction summaries, Codex instruction blocks, automatic goal checks, tool output stored as text and Claude `api-request-blob` rows no longer count. They had made reviews fire up to ten times as often as every ten prompts. Existing cursors rebase once without queueing the past.
- Each review window is bounded to 32,000 characters; every human prompt is kept and tool output shrinks first. Windows had a median of 257,598 characters and reached 4.9 million.
- A review that the reasoning owner holds for usage is not a failure: it stays queued, and reviews wait 30 minutes before trying again.
- The preflight prompt hook ignores background-job and session notifications. Each notification had voided the session's acknowledgement as if it were a new instruction.
- Context applies action-gated rules only to the actions they name, keeps semantic CLI embeddings, and scopes rules by their canonical `project`. Antigravity prompt and session hooks answer in its hook format, and its prompt hook counts only the first model step of a turn.
- macOS `daemon stop` unloads the launchd job and fails loudly; `start` and `ensure` re-enable it. Previously `launchctl stop` let KeepAlive restart the daemon at once.
- Bundle Metaharness with background reasoning fixes:
  - **No default reviewer:** background reasoning runs only on the harness and model the operator chose (`meta-harness reasoning-config`). With none, it is refused. It had fallen back to adapter order with no model, which ran Claude at its default model.
  - **Usage threshold:** `--max-usage-percent` holds Codex reasoning, with no model call, while Codex usage is at or above it.
  - **OpenRouter option:** a harness with an operator OpenRouter binding, such as DSH, can be listed for background reasoning and kept disabled until wanted.
  - **One generation:** internal reasoning runs one bounded, unsaved generation (Codex `ephemeral` threads, Claude `--no-session-persistence`) with no goal check, capped at 64,000 tokens.
  - **Window labels:** Codex limit windows are named by their length. A plan with only a weekly limit was reported as a five-hour window.

## 3.49.5 — 2026-11-16

- The preflight gate ends a session's acknowledgement in three more cases, each with a denial that names its one clearing command. A new instruction from the user requires a new acknowledgement before any tool call. Working tools under another project brain wait until the session has that brain's capsule (`cd <brain> && total-recall context "<task>"`, or an acknowledgement there); reading stays open. Compaction or clear voids the acknowledgement. Previously an agent could keep working on one acknowledgement for 30 minutes across new instructions and repositories, with only a one-time note on arrival. Subagents and Metaharness runs are not stopped, and a sandbox that can keep no record is not held to one. The first and third rules need a harness prompt hook and session hook, which only the Claude Code adapter installs today.
- Mesh package maintenance reuses an installed Total Recall CLI that explicitly advertises local automatic-update support. Previously every stale or failed peer report launched a version-pinned `npm exec`, leaving another dependency installation in the npm cache for each release. Missing, broken and older CLIs retain the pinned bootstrap; independent report verification and failures remain unchanged.
- Native durability tests abort and reap their workers before deleting fixtures, including when readiness assertions fail. Native transaction/export integration cases keep bounded deadlines that allow cold startup under contention; rollback, permission and privacy assertions remain intact.

## 3.49.4 — 2026-11-16

- `status` and `doctor` ask the port in this host's `brain.json` instead of 3000. On a host whose server answers elsewhere they had reported a healthy server as offline and failed on an unrelated service's port.
- `status` names the server as the owner of a daemon it started from another install, instead of reporting a foreign-pid conflict. A system service always runs from a checkout apart from the installed command, so every such host showed the conflict, and an agent reading it offered to stop a healthy daemon. Lifecycle commands keep the strict check.
- `connect <client>` relinks a link of its own that no longer reaches the compiled instructions. In the home directory it now links to the file compile writes; it had linked to a copy that was never rewritten, and `status` named `connect` as a repair that changed nothing.
- `connect` refuses an option it does not know. `connect <client> --dry-run` had run for real.
- Rewriting Hermes's `config.yaml` for the lesson hooks no longer rewraps its lines. A hook command longer than 80 columns was split in two, and the gate installer then stopped recognising its own entry.
- Bundle Metaharness 0.5.1:
  - **Gate launcher:** the Hermes and Cursor gate hooks run through a launcher outside the Total Recall package. An update removes the command for some seconds, and those fail-closed hooks had blocked every tool call with only "command not found". The launcher waits for the command and otherwise tells the agent what happened and to repeat the call.
  - **Harness updates:** `meta-harness maintenance --harnesses` and a daily task update each installed harness with its own update command (claude, codex, agy, grok, cursor, hermes, pi, cline, openclaw; DSH through npm, forward only).
    - Hermes is asked first, because its update restarts the gateway.
    - pi, cline, openclaw and DSH wait while a copy is running.
    - A changed harness has its gate reinstalled.

## 3.49.3 — 2026-11-16

- The server and CLI now set `HOME` from the account's home directory when they start without it, as a systemd system unit with no `User=` does. The cloud server's daemon had no `HOME`, so git could not find its config and gh credential helper. Every hourly check of a private plugin repository failed with "could not read Username".

## 3.49.2 — 2026-11-16

- Automatic brain updates no longer walk into old plugin release snapshots (`skills/total-recall/plugin-releases`), which made every cloud update report a failure and silently rewrote old snapshots.

## 3.49.1 — 2026-11-16

- Bundle Metaharness 0.4.8, which brings these fixes:
  - **Claude via Auth:** Claude runs with the subscription token from Total Recall Auth (`CLAUDE_CODE_OAUTH_TOKEN`, bound with `meta-harness included-bind-claude-token`), so no per-machine login is needed. Logins shared across processes had been signing each other out.
  - **Non-root user:** on Linux, when Metaharness runs as root, Claude runs as a configured non-root agent user (`meta-harness agent-user <name>`), because Claude Code refuses full permissions as root.
    - The agent user gets access only to the run's checkout, the prompt files and that job's files.
    - Git metadata is never writable by it, and root refuses to run git on a checkout whose `.git` changed.
  - **Routing:** a route with no ready harness now selects none and waits for the quota reset, instead of choosing a harness outside the included-usage policy.
  - **Long tasks:** a task longer than 4,000 characters no longer fails every attempt for its goal length.

## 3.49.0 — 2026-11-15

- Import native and foreign plugin declarations, MCP configurations and API specifications with provenance, compatibility reports and explicit runtime trust. Keep installed capability inventories private and make declared capabilities available to CLI composition and routing.
- Add selected-brain drawer history and conflict-protected restore, validated user design choices and automatic owner-design fallback. Plugin Settings reads cached owner connection reports with authentication method, time and stale/unavailable states.
- Keep private brain state and unsafe links out of native plugin bundles, skill conversion and portable skill packages. Preserve private state incorrectly listed in legacy managed installation receipts; report declared skill metadata versions accurately.
- Require Auth ownership for settings credentials and scoped remote deployment projections. Passwords travel on stdin; the remote CLI uses the same explicitly pinned Total Recall package. Credential failures remain explicit and do not fall back to plaintext stores.
- Replace swallowed fsync with a fixed authorized SSSS transaction broker and a separate confined index worker. Report interrupted or partial commitment honestly.
- Correct public onboarding and discovery examples; remove stale installed-plugin counts and an unused legacy token-panel generator.
- Move the legacy Collab app, HTTP routes and WebSocket implementation to its plugin owner. Core loads declared plugin routers and upgrades generically and preserves the memory event stream. Isolate inactive, failed or stalled router loads; recheck current ownership without scanning the whole catalog on each request.
- Refresh maintained platform skill distributions with immutable provenance, preserved authored wrappers and crash recovery. Resolve explicitly configured global skill locations without weakening repository link guards.
- Report configured background-worker placement consistently across startup, status and health while preserving local process conflicts. Bundle tested Auth, Code Quality and Metaharness updates, including shared dependency enforcement and the router benchmark.

## 3.48.0 — 2026-11-15

- `total-recall mesh ssh <node>` is a real terminal session. Before, the runner killed it
  after 30 s (`[runner] killed after 30000 ms`) and held its output until it ended, so a
  sign-in run inside it (`claude auth login`, `claude setup-token`) never finished.
- Plugin contract: a CLI subcommand may declare `interactive: true`. When the terminal CLI
  runs it with stdin and stdout on a terminal, the plugin is attached to that terminal: all
  three streams, the terminal's foreground process group (so window resizes and Ctrl-C reach
  it), no timeout, and the CLI exits with its exit code. The server, scripts, piped calls,
  composable calls and stdin requests keep piped output and the timeout. Manifest validation
  accepts the field only as a boolean.
- Bundle mesh 0.3.2: `ssh` is declared interactive, and a remote command run from a terminal
  gets `ssh -t`, so `total-recall mesh ssh <node> 'claude setup-token'` can prompt.

## 3.47.4 — 2026-11-15

- Bundle Metaharness 0.4.4: when no harness can take a task, the route now selects none and
  waits for Codex's quota reset. Before, it ranked the whole catalog. On a node where Codex
  was the only ready included harness (Claude not signed in), 3.47.3 walled Codex for quota
  and then chose pi, which bills OpenRouter outside the included-usage policy and had no
  credit behind it.

## 3.47.3 — 2026-11-14

- Bundle Metaharness 0.4.3. When the router is about to choose Codex, it first asks Codex
  for its remaining allowance, which uses no turn. In 3.47.2, a node skipped Codex only after
  one of its own launches had been refused, so a node where nothing had tried Codex yet kept
  choosing it. A quota answer is now recorded as the same wall a refused launch records, so
  later routes skip Codex without asking until it resets.
- Metaharness: an error reply from an older AI Models plugin (one without `validate`) no
  longer counts as rejecting the requested model.

## 3.47.2 — 2026-11-14

- Bundle Metaharness 0.4.2: routing no longer selects an included harness that is out of
  quota. A launch refused for quota was recorded without its billing mode. The router, pool
  and admission count only included-billing receipts, so they dropped that record, and an
  out-of-quota Codex stayed "ready". Under the 3.47.1 write gate, that left only Codex
  allowed to write, so every other harness was blocked. The refusal now records its billing
  mode, and quota refusals recorded without one still count until their reset.
- `update --automatic` delivers a release's bundled default plugins in the same pass. The
  defaults used to be refreshed only by the code that was running, which is the release being
  replaced, so they arrived an hour later on the next pass. When maintenance installs a newer
  release, that release now refreshes them with its own code, through the new
  `update --defaults [--json]`. The report has a `defaults` row, and a failed refresh counts
  as this machine's own failure. This takes effect from the update after 3.47.2.

## 3.47.0 — 2026-11-14

- Bundle OpenWiki 0.3.0. Wikis now refresh once a night (`20 1-5 * * *`) instead of every
  30 minutes, and only on the node chosen with the new `total-recall openwiki schedule --node
  <hostname>`. With no node chosen, the refresh stays idle. A failed generation is retried only
  after 6 hours, and a run never starts work it cannot finish in its time budget. An out-of-credit
  (402) answer stops the queue. Commits that only move version pins no longer count as changes.
  The plugin has no built-in model: until one is set with `openwiki config set model <id>`,
  refreshes stop. A managed block in `.openwikiignore` keeps lockfiles, compiled agent
  instructions and copied skills out of the wiki.
- Bundle Git 2.3.0: a commit no longer starts an OpenWiki refresh.
- The dashboard opens to a status overview: server, daemon, active brain, mesh fleet,
  memory and rules, and mesh nodes. The account menu keeps Settings and Sign out. A plugin
  tab offers Settings and Close, with its CLI commands inside Settings. The brand lockup has
  a transparent background, and 360 px screens no longer scroll sideways.
- Fix `GET /api/vault/status` answering 500 (a missing `node:path` import).
- `context` budget overflow names the rules it must hold (`required_ids` in `--json`, a
  `required_set` preview and `overage` in text).

## 3.46.2 — 2026-11-12

- Fix every npm-installed brain reporting its dashboard as stale ("the build tools are not
  installed") in `/health` and `startup check`. npm does not keep the tarball's file times on every
  install, so sources written after the bundle looked newer. An installed package now serves the
  bundle its release built, which the publish gate checked, and never compares times or builds.

## 3.46.1 — 2026-11-12

- Fix machines being unable to update themselves to 3.46. The new plugin contract refuses the
  default plugins 3.45 installed, and with them every command that loads one, `update` included,
  so `update --automatic` (and the mesh dispatch that runs it on each peer) failed with "Required
  plugin auth is missing or invalid". A command that fails that way now refreshes the shared
  defaults from the package's bundled copies (a linked checkout is left alone) and runs once more.

## 3.46.0 — 2026-11-12

- The dashboard opens to brain-first workspace drawers: one shared left navigation drawer, a right
  Help drawer and a bottom drawer for Chat and shortcuts, on every page. Each plugin opens to its
  own native Home composed from owner-authored SSSS blocks; saved workspace pages keep a plugin's
  Home. The card engine, the card contract and every legacy card face are gone.
- Plugin manifests declare a native `ui.home`; `card`, `card_face` and `card_layout` are refused.
  The eleven bundled defaults ship their Homes (Auth 1.3.0, Automations 1.2.0, Code Quality 0.3.0,
  Composable CLI 0.3.0, Embeddings 0.2.0, Git 2.2.0, Mesh 0.3.0, Metaharness 0.4.0, OpenWiki 0.2.0,
  Security 0.4.0, SSSS 0.2.0). Updating migrates installed defaults from the bundled copies;
  plugins installed from other sources need their Home release.
- A server running from a source checkout rebuilds a missing or stale dashboard bundle in the
  background and keeps serving the current one until the new build is complete. It never installs
  dependencies; `/health` reports `dashboard` and `startup check` reports a stale bundle. Local
  merges used to leave the served dashboard on an old build.
- Plugins can contribute a `startup_check`: a read command whose `{ ok, outstanding, summary }`
  `startup check` and `brief` show. Git declares `git unmerged`: branches with commits the
  default branch lacks and worktrees with uncommitted changes or commits on no branch.
- The memory page's live refresh uses the authenticated `/api/memory-events` stream (only the
  subsystem of conflict, rebuild and session events); it never connected through `/stream`.
- A shared plugin switched from the dashboard's global brain no longer reports failure after the
  change was applied.
- Dependency trees are judged from each locked package on disk, never npm's tree record, and the
  updater no longer runs a lockfile-only update over an existing tree.

## 3.45.0 — 2026-11-09

- Instruction surfaces compile on demand (ODC): a task capsule is compiled when an agent asks for
  it, not for every repository on every change.
- Memory decay with an active-day ledger: nodes nobody reads lose weight only on days the brain is
  in use, and reading a node refreshes it.
- `update --all-brains` keeps each checkout's install tree as found. A checkout with no
  `node_modules` gets only its pin updated; `--install-missing` installs those trees. Automatic
  runs had restored about 10 GB of reclaimed trees and filled the disk twice.
- Dependencies are installed when work starts in a repository (preflight), not kept in every
  checkout.
- Preflight never reinstalls the Total Recall package it runs from. `npm ci` deletes `node_modules`
  first, so a lockfile change (a version bump) broke every command, the gate included, until a
  manual install. A tree npm already installed (`node_modules/.package-lock.json` matching the
  lockfile) counts as current, so an install by hand is not repeated.
- The preflight gate treats its own package with no installed dependencies as a gate failure, so
  repairs stay open instead of a stale receipt that cannot be renewed; `cd <package> && …` counts as
  a repair inside the package.
- `fleet status` reports `not_installed` and installs it; `dream --all-brains` takes strict options;
  `server ensure` repoints the server service to the current install.
- Idle tasks run again: skill gaps route to the skill manager, and a lesson review reads recent
  agent sessions for lessons and rules to save.
- The vector field is wired into recall behind a flag, so its effect can be measured first.
- One remote surface: remote agents use `/v1/invoke` and SSSS. Unused features removed (UNUSED-01).
- The semantic CLI index writes declared plugin arguments as usage text (`<arg>`,
  `[--flag <value>]`) instead of `[object Object]`.
- The recompile after `command create|update|remove` records its exit code and log in
  `<agentDir>/state/command-compile.json`; the next `command` call reports a failure.
- Fix brain detection taking the package's own `scaffold/` template for a project. A context call
  or `project-id` from inside it wrote `brain.json` and derived ledgers into the template, which
  ships to every install. The walk now skips `<package>/scaffold` in a checkout or `node_modules`.
- The collab server refuses to start without a `JWT_SECRET` of at least 32 characters.
- Nothing is installed per repository. `plugin install` and `plugin create` always use the shared
  plugin folder (`--project` is refused, `--global` changes nothing), discovery reads only the
  shared folder and the bundled plugins, and a shared install also recompiles the repository it ran
  in. A repository switches a plugin with `plugin on|off`.
- `plugin copies` reports repository-only installs, deletes them with `--apply --drop-repo-only`,
  and with `--apply` removes install records of plugins installed nowhere. On/off records and
  records of shared plugins are kept.
- The plugin-task scheduler moved out of core into the bundled user-automations plugin (1.1.0).
  Core keeps only generic `runtime.daemon` services, which the daemon starts from the shared folder.
- `update --all-brains`: a lockfile-only update passes `--ignore-scripts` (a never-installed
  checkout's own `postinstall` failed the run), and a brain package's own source checkout is no
  longer treated as a consumer, so its pins move only with its releases. The rewritten pin had left
  the server's checkout dirty, which `deploy release` refuses.
- Bundled plugins renamed: `user-automations` is `automations` (1.1.0) and `git-sentinel` is `git`
  (2.0.1), which now runs the whole git CLI with guarded commits and pushes.
- Bundles Metaharness 0.3.13: a question to the operator ends the agent's turn and costs nothing
  while it waits, jobs get the commands that match their task instead of whole inventories, and a
  launch refused for quota records the wall so routing picks another included harness, and uninstall
  removes the Hermes gate even after another tool rewrote its config. Also bundles
  Auth 1.2.10 (`auth secret scan --stdin`), SSSS 0.1.3, Mesh 0.2.10, OpenWiki 0.1.11, Composable
  CLI 0.2.6, Code Quality 0.2.7, Security 0.3.7 and Embeddings 0.1.4.

## 3.44.0 — 2026-11-07

- `connect openclaw` no longer writes the workspace's `MEMORY.md`, which is OpenClaw's own memory.
  It links `AGENTS.md` like the other harnesses, and compiling instructions no longer lists
  `MEMORY.md` as an OpenClaw output, so neither a routine compile nor a forced rebuild can
  overwrite native memory.
- Task capsules put matched evidence after the rules instead of mixing it in, in both normal and
  compacted output. JSON capsules report where it starts in `evidence_start`. Retrieval matches
  task words on word boundaries, so a short word such as `ACK` no longer matches inside another.
- Fix a body that starts with a YAML fence being read as metadata when a node is written. The vault
  writer and the SSSS bridge now pass body and metadata separately.
- Fix a project node shadowing a global rule of the same name when the project node is not a rule.
- Validated writes accept an expected prior hash, so a caller can refuse to overwrite a node that
  changed since it read it. OKF import (`tr-plugin-okf` 0.1.2) requires it.
- `ingest-okf` now skips a duplicate by default instead of warning and writing it.
- Fix the release script giving up on npm after 15 minutes, which reported a good release as failed.
  It waits 40. Publishing from a linked git worktree is refused, because npm records no `gitHead`.
- Fix `update` leaving a stale server running on a machine that serves from its global npm install.
- Requires SSSS 0.14.5, where a dry run no longer changes anything on disk.
- Fix `update --all-brains` moving a consumer's SSSS dependency but not the `@ssss/cli` override that
  shadows it, which left every plugin asking for two versions of the engine.
- Bundles Auth 1.2.9, which adds `auth secret gh-login status|adopt|use-store` and stops the mesh
  sync undoing a `gh` login changed on the machine. Also bundles SSSS 0.1.3, Metaharness 0.3.9,
  Mesh 0.2.9, OpenWiki 0.1.10, Composable CLI 0.2.5, Code Quality 0.2.6, Security 0.3.6,
  Embeddings 0.1.3 and Git Sentinel 1.1.5, all on SSSS 0.14.5.
- Plugin state written by commands run inside a checkout (`.ssss/`) is ignored.
- Fix a failed write leaving `<file>.tmp.<pid>` behind. A compiled `CLAUDE.md` left that way is
  untracked and unignored, so committing everything would publish private instructions.

## 3.43.3 — 2026-11-06

- Add `total-recall-server-release`, which replaces a brain server under systemd with no gap, driven
  by `total-recall deploy release` over the mesh. It starts the release on the next port from the
  verified global install, moves new connections with one kernel rule, replaces the unit behind the
  rule, then moves traffic home and removes the rule. A failure leaves traffic on a healthy server.
  It needs Linux, systemd, iptables and active connection tracking.
- Add `GET /health/deployment`, a cheap identity route a deploy can compare.
- Report what the server on a host runs. `update --status`, `update --automatic`, startup health and
  mesh rows now say, and `release verify total-recall-brain` fails while it lags. Reports used to read
  `package.json` on disk, so a server left on an old release looked current.
- Fix automatic maintenance rewriting a checkout under a live server, including `npm ci`, which
  deletes `node_modules`. It now reports `serving` and leaves the files alone. That install also no
  longer inherits `NODE_ENV`.
- `update --install-autopull` now refuses a checkout systemd serves, because a restart there has a gap
  and would start a second server outside the unit.
- Fix mesh maintenance failing every run on peers that can never pass. A stored record of a machine
  that left the mesh is `not-enrolled`, a device that cannot run the CLI is `unsupported`, and neither
  counts as failed.
- Keep private names out of the public tree. grep-forbid checks can read their pattern from a file
  outside the repository, through `patternFile`. Bundles `tr-plugin-code-quality` 0.2.5.

## 3.43.2 — 2026-11-06

- Fix automatic maintenance stripping dev dependencies from every repository it installed in. The
  daemon runs with `NODE_ENV=production`, and npm omits dev dependencies under it. Installs no longer
  inherit that setting.
- Fix an absent dev dependency being treated as an old version, which made every run try to install
  it and fail. Its pin stays current and nothing is installed. A checkout gets its dev tree when
  someone runs `npm install` there.
- Fix `release verify` failing a checkout that keeps no dev copy of a package. It reports those
  separately. A stale copy and an absent runtime dependency still fail.
- Fix maintenance retrying every 5 minutes because of a mesh peer with no update transport. Fast
  retry now follows this machine's own failures.

## 3.43.1 — 2026-11-06

- Fix `release verify` testing the wrong thing. It compared each consumer's install against the
  version pin in `package.json` instead of the version being released, so it failed plugin copies
  that run the right version and passed a consumer whose pin and install both lagged. It now asks
  what each consumer runs. A lagging pin is reported and does not fail.
- Fix `update` and `ssss repair` failing on a symlinked SSSS skill from an older layout. A link to a
  complete, current skill stays. A dangling or stale link is replaced by a real folder, nothing is
  written through it, and the result reports what it replaced. A project's link to the shared skill
  stays a link.
- Fix `check:plugin-versions` failing under `npm publish --dry-run`, which passes the flag on to
  the check's own `npm pack`, so no tarball was written.

## 3.43.0 — 2026-11-05

- Add a preflight gate for every harness. Total Recall ships the hooks and Metaharness ships an
  adapter per harness, so `init`, `update` and `preflight install` set them up with no hand
  edits, and installing never changes a vault. An agent reads the rules and acknowledges before
  it works. The acknowledgement belongs to its session, follows it across repositories, and
  lapses after 30 minutes. Native subagents are never gated. See `docs/guides/preflight-gate.md`.
- Add routing declarations. Each plugin declares its tasks and the raw commands it owns. The gate
  warns by default when work goes around an owner, and `preflight mode` turns that off or into a
  block, which applies only while the owner passes a health check.
- Fix `total-recall uninstall --help` running the real uninstall. `setup`, `chat`, `doctor` and
  `friction` had the same defect, and `new` refused the flag. Every command now prints help and
  does nothing else, a mistyped `uninstall` option stops before any change, and a release check
  runs every command's help in a sandbox.
- Fix refreshing a default plugin deleting its owner repository's files, `.git` included, through
  a link. A linked plugin is never replaced.
- Fix default plugins that changed without a new version never reaching existing installs. A new
  release check, `check:plugin-versions`, fails a release that forgets.
- Add a preflight gate for OpenClaw. It is a small OpenClaw plugin, shipped by Metaharness and
  installed by `init`, `update` and `preflight install` through OpenClaw's own CLI. A running
  gateway loads it without a restart. Warnings reach the agent inside the tool's result. If the
  gate cannot run, work stays denied, while reading, plain Total Recall commands and changes
  inside Total Recall's package stay open.
- Fix `total-recall uninstall` leaving the gate in every harness, which left Hermes and Pi
  denying every call once Total Recall was gone. It now removes each one first.
- Fix `preflight install --harness <id>` reporting success for a harness it could not install.
  It now says why and exits 1. A dry run reports `would-install`.
- Fix `update --all-brains` and automatic updates installing a full Total Recall copy into
  every plugin checkout linked into a brain, which took 15 GB on one server and left the
  checkouts' manifests dirty. A checkout that is not registered as a project now skips dev
  dependencies and reports `shared_install`. Its runtime dependencies update without dev
  dependencies and without writing `package.json` or the lockfile. Archived plugin copies
  under `memory-derived` are no longer updated.

## 3.42.1 — 2026-11-05

- Fix audited secret reads failing and stalling the brain. Plugin ledgers were one document
  that grew until reading it overflowed the worker's output limit (`ENOBUFS`), and each
  audited read blocked the server. Ledgers now roll over to a new document at 1 MiB, with
  existing history still readable. Workers return only the version and receipt. A retry
  replays correctly across a rollover. `appendAsync` batches rows without blocking the
  server, and a read still fails if its audit row cannot be saved.
- Fix a mutation guard left by a dead process blocking every write to that document. The
  guard now records its owner, and an abandoned guard is reclaimed. A guard held by a live
  process is never taken.
- Prune expired idempotency records from one-shot workers, which never reached the store's
  own prune threshold.

## 3.42.0 — 2026-11-05

- Metaharness owns harness, process and reasoning execution. `src/core/meta-harness.mjs`,
  `agent-manager.mjs` and `runtime.mjs` now delegate to the plugin. Unknown auth needs an
  explicit opt-in, failures exit nonzero and `--json` prints one result.
- Task context retrieves supporting knowledge by default: hybrid vault search, explicit
  related notes, and generic plugin context providers, including OpenWiki, under one token
  budget. Mandatory rules are never dropped, and retrieval doubts appear as diagnostics.
- Fix a preflight lockout. One invalid argument in an owner plugin's manifest denied every
  tool call with no readable reason. The gate now loads its adapter from an invalid manifest,
  reads the tool name itself if the owner cannot load, and explains each denial on stderr.
- Fix `harness dispatch`, which failed on every real call. It used the runner's secret
  channel, which discards output. The runner now has a separate `stdinRequest` channel.
- Fix `init --project` copying nine plugins into the repository, which froze it on old
  versions. Plugins stay in the shared folder. Repositories initialised earlier keep their
  copies until `plugin copies --apply`, which removes only identical ones.
- `decision` and `meta-harness` skills now ship from their owner plugins, not the scaffold.
- Bundled plugins: Metaharness routing, gated escalation, worktree isolation, whole-job
  budgets and receipt voiding; OpenWiki's task context provider; auth `provider-keys` and
  rotation fixes.

## 3.41.6 — 2026-11-04

- Hermes fail-closed memory gatekeeper (`src/core/duplicate-guard.mjs`): pre-write token
  Jaccard, asymmetric containment, and SQLite vector similarity checks reject duplicate
  rule writes before disk mutation with exit code 1, outputting existing rule location in
  `AGENTS.md` and logging structured incident reports to `memory-derived/incidents.jsonl`.
- Invariant pinning & rule restoration: fixed `conflict-detector.mjs` to prevent invariant
  auto-supersession. Inverted surface compilation to strictly pin Tier 1 Absolute Invariants
  to lines 1–50 (<1,000 tokens) across all compiled instruction surfaces (`INSTRUCTIONS.md`,
  `AGENTS.md`, `CLAUDE.md`, `.cursorrules`).
- Token minimization: eliminated 25KB raw CLI subcommand dump in instruction surfaces,
  replacing it with the compact dynamic Mandatory Plugin Enforcement Table (slashing prompt
  bloat by >80%).
- Living offline model & benchmark catalog: maintained `model-catalog.json` and `MODELS.md`
  in `meta-harness` with frontier models, token pricing, and verified coding benchmarks,
  enabling <40ms offline reads without runtime fetching. Daily refresh automated under
  `tr-plugin-user-automations` (`0 3 * * *`).
- Multi-harness preflight enforcement: gate adapters across 11 coding agent harnesses
  (`agy`, `codex`, `dsh`, `hermes`, `openclaw`, `cursor`, `devin`, `grok`, `cline`, `pi`)
  with append-only decision logging and real compliance reporting.
- Frontend overhaul: eradicated dead chat and prototype pages, modernized design tokens and
  touch targets, and routed skills directly to the autonomous `tr-plugin-skill-manager` card.
- `context` compacts automatically when the required rules exceed the budget, and
  `compact "<task>" --expand <slug>` reads a referenced rule. Every listed rule
  still applies. Inline capsules stay near 28 KB, under the size harnesses save
  to a file instead of showing.
- New `release` command: `plan`, `publish`, `propagate`, `verify` and `all`.
  Verification rereads the registry and each consumer's resolved package.
- Plugin commands no longer lose output past 64 KiB in a pipe. `process.exit()`
  dropped queued writes on macOS with exit status 0, which cut
  `auth secret list --json` off in a pipe. `exitAfterFlush` drains first.
- `forget <slug> --help` no longer deletes the node.
- Durable invoke writes (`invoke-durability`), and the OpenWiki engine with its
  search, graph, lint, generate and token modules.
- `minimatch` is pinned to 11.x (GHSA-g3hv-75wg-m249, development dependencies
  only), and the root lockfile was regenerated, so dependencies move to current
  in-range versions. The frontend lint error in `plugin-frame.ts` is resolved.
- Note: 3.41.5 reached npm from an uncommitted tree. This release commits that
  source; the published 3.41.5 differed only by the pipe fix.

## 3.41.3 — 2026-10-31

- Dashboard login is optional for a local install. `dashboard.require_login`
  in `security.yml` turns it off; when unset, login is required only once a
  dashboard password exists. With login off, only a genuinely local request
  (loopback socket, loopback `Host`, no foreign `Origin`, no Bearer token) skips
  it, so mesh, tunnel and remote clients still authenticate. The memory-only
  runtime always requires authentication. `/auth/status` reports
  `login_required`.
- Total Recall no longer offers Google sign-in. `/auth/google*` returns 404,
  provider discovery omits Google and the login page drops the button. The
  auth plugin still serves Google for apps that use it.
- The service worker's cache-first handler no longer turns a cache or fetch
  error into a failed page load, and caches only same-origin responses.
- `total-recall reset-password` help names the encrypted auth store, which is
  the only place the server reads the dashboard password.
- Plugin cards render each plugin's own face again, with a "Settings & usage"
  control that opens the detail drawer; the store tab is now "Plugin Catalog".

## 3.41.2 — 2026-10-25

- Bundle auth 1.2.3. `auth secret remote deploy` and `export-env` now replace
  a key everywhere in the target file: a key the managed block defines is
  removed from the hand-managed text, so a rotated value can no longer sit next
  to the old one (loaders disagree on first- or last-wins). A `--keys` deploy
  merges into the existing managed block instead of dropping its other keys.
  `remote deploy` takes `--path <repo>` so repo-bound keys resolve from any
  directory, and SSH read failures are reported instead of treated as an empty
  file.
- New auth commands. `auth secret fingerprint --from-clipboard|--stdin`
  identifies a credential (length, type prefix, fingerprint, store keys with the
  same value) without printing it, and `--expect-prefix`/`--not <KEY>` fail on
  a wrong value. `auth secret remote verify <target>` compares a deployed file
  with the store by fingerprint. `auth secret remote import-pm2 <target> --app
  <name> --keys …` moves keys out of a pm2 app's captured environment, which
  otherwise overrides the deployed file.
- Provider-issued webhook secrets are rolled in the provider console, never
  minted locally: `STRIPE_WEBHOOK_SECRET` matched the self-generated
  `_WEBHOOK_SECRET` pattern, so `rotate-auto` would have broken signature
  checks. Providers declare these as `issued_keys`.
- Bundle mesh 0.2.4 (the five owner-designed mesh screens) and openwiki 0.1.2
  (bootstrap and seed templates).
- The auth and mesh npm packages no longer ship their test files, whose
  fixtures named private products, logins and machines; the shipped-package
  rule already kept those names out of the scaffold copies.
- Track the scaffold's openwiki plugin in git. An unanchored `openwiki/` ignore
  rule, meant for the generated folder at the repository root, also matched
  `scaffold/.agent/skills/total-recall/plugins/openwiki/`, so source checkouts
  lacked a required default plugin that the npm package carried.

## 3.41.1 — 2026-10-25

- Treat Hermes Agent as an `AGENTS.md` client and stop writing its memory.
  Hermes reads `MEMORY.md` only from `~/.hermes/memories/`, which is the
  agent's own curated notes store, and loads project rules from the
  `AGENTS.md` chain (git root to cwd) as context files. Compile wrote a
  per-repository `.hermes/memories/MEMORY.md` that nothing read, and
  `connect hermes` overwrote the agent's notes with the first 2,200 characters
  of `INSTRUCTIONS.md`, which ended mid-word before any rule. `hermes` and
  `hermes-agent` now project `AGENTS.md` (a symlink to `INSTRUCTIONS.md`) like
  Codex; `~/.hermes/memories/` is never written. The `.hermes/skills`
  projection is unchanged.

- Add `brain import <vault-dir> --to <project-path> [--dry-run]`. It imports
  every memory node from another vault directory, such as an archived or
  retired brain, into a project's brain through validated SSSS writes at the
  same vault-relative paths. Slugs the target already holds are left alone, so
  a rerun is safe.

- `brain register` and `brain ensure` now write the brain-state `.gitignore`
  rules that `init --project` writes, so a registered repository no longer
  risks committing its brain's live PAT.

## 3.41.0 — 2026-10-25

- One shared plugin folder with per-repository on/off. The nine defaults —
  auth, mesh, openwiki, composable-cli, cli-agents, code-quality, security,
  embeddings and git-sentinel — now live once, in the global brain, and every
  repository resolves them from there. A repository switches a shared plugin on
  or off with its own `plugin_record` overlay: `plugin on|off <id>` applies to
  the current repository, `--all-repos` changes the shared setting for the whole
  machine, and `--clear` drops the override so the repository follows the shared
  setting again. Activation reads (catalog, compiled surfaces, context
  injection, routers, the runner, scheduled tasks, setup and the API) all
  resolve the calling repository. Previously a shared plugin could only be
  switched on or off for every repository at once.

- Stop copying plugins into repositories. `ensureRequiredPlugins` no longer
  installs into a project brain — it seeds the shared brain and validates that
  the project resolves it — and `ensureCoreSkillPackage` no longer copies the
  scaffold's `plugins/` directory into every repository. The defaults had been
  copied into each repository brain, which is what put 588 plugin copies across
  56 repositories.

- A plugin folder is never a project. `detectProjectBrain` walked up from the
  working directory and stopped only at `$HOME`, so any path inside the shared
  plugin folder resolved as a project root. Because that folder links each
  plugin to its owner checkout, running the CLI from inside a plugin
  provisioned a complete nested brain into the plugin itself, recursively. The
  walk now refuses the shared folder, its link targets and anything beneath
  them, while a registered plugin repository stays an ordinary project. It also
  resolves the agent directory live, so an overridden `AGENT_DIR` is honoured.

- `plugin copies [dir] [--apply]` audits a repository's leftover copies of the
  shared defaults against the bundled source and removes only the ones that are
  byte-identical, leaving a copy with local edits in place and reporting it.

- Fix the recompile a project plugin's on/off triggered: switching a
  project-owned plugin rebuilt the global surface, so the repository's own
  catalog and instruction file kept reporting the old state.

- Fix required-plugin validation preferring an empty project `plugins/`
  directory over the shared install, which made `init --project`, `trackRepo`
  and `brain ensure` fail on a freshly provisioned repository.

- Plugin cards: owner screens render from the plugin's own declarations and
  audited plugin state is serialized, so concurrent owner screens no longer
  interleave their reads.

## 3.40.7 — 2026-10-23

- Keep per-brain state out of git. Twelve repositories tracked
  `config/brain.json`, which holds a live plaintext PAT, so a correct mint
  would have published a working credential on the next commit; the tokens
  that did reach history were inert only because they had also been minted
  into the wrong store (the 3.40.6 bug). `init --project` now writes the
  brain-state exclusions into the project's `.gitignore` via
  `ensureProjectGitignore()`: `brain.json` and its backups, `keys.jsonl`,
  `secrets.enc` and its backups, `leader.json` and `*.pid`. Idempotent,
  preserves existing rules, honours `--dry-run`.

## 3.40.6 — 2026-10-23

- Mint the project bootstrap PAT into the key store the server actually reads.
  A server resolves its store from `AGENT_DIR` alone, and the launchd service
  starts it with the global agent dir, but `init --project` issued through the
  default `issueKey`, pinned to whatever `AGENT_DIR` named at that moment. The
  two diverged, so the token written into `brain.json` was accepted by nobody:
  `init` printed "pre-authorized", and `startup check` then reported
  `brain failed` (`instructions-http-401`) with overall readiness false. On the
  machine this was measured on, 13 of the 14 project brains that carried a
  token carried an unusable one. `src/server/keys.mjs` gains
  `keyStoreFor(brainDir)` so a caller can bind a store to the brain a server
  serves, and `init.mjs` resolves the serving brain through
  `resolveServingBrainDir()`: a loopback URL uses the store the local server
  reads, a remote brain keeps its own store. The store is adopted only when it
  is distinct from the target and already established, because adopting a
  missing one would make `init` create `$HOME/.agent` behind an explicitly
  selected root — which the compatibility-init isolation invariant forbids.
- Note on scope: 3.40.5 was published carrying the pre-fix code, so this
  release is the first artifact that actually contains the repair.

## 3.40.2 — 2026-10-21

- Lead every compiled instruction surface with the complete built-in CLI inventory, installed plugin operations and composed commands; preserve authored text after the managed block.
- Remove top-level credential aliases, including generic API rediscovery. Credentials use `total-recall auth secret` exclusively. Update help, briefing callers, bundled auth instructions and release tooling.
- Require valid native auth in fresh/existing brain bootstrap, doctor, startup readiness and all-brain update checks. Discover bundled plugins from the shipped scaffold.
- Expose the bootstrap surface budget through CLI configuration and update vulnerable Vite dependencies.

## 3.40.1 — 2026-10-19

- Brain backups no longer put a `.git` inside the project tree. The backup repo's
  git directory now lives under `~/.agent/brain-backups/`, so a project's
  `git add -A` can never record the brain as an embedded repository (a gitlink
  with no `.gitmodules`, which cannot be cloned back). Existing in-tree backup
  repos are moved automatically on the next backup, history and `backup`
  remotes intact; the brain folder is added to the project's local
  `.git/info/exclude`, and a stale gitlink to it is unstaged. A project that
  versions its brain files itself is left alone.
- Remove the dangling `knowledge-catalog` gitlink from this repo.

## 3.40.0 — 2026-10-19

- Read and write frontmatter with the SSSS parser (`@ssss/cli/frontmatter`,
  pinned to 0.11.2) instead of a separate js-yaml reader, so Total Recall and
  SSSS can no longer disagree about a vault file. Verified on 30,518 files
  across 57 vaults. Malformed YAML still fails loudly (strict mode), YAML tags
  such as `!!js/function` are still rejected, and CRLF is unchanged.
- Behavior changes: timestamps in frontmatter are now strings, not `Date`
  objects (schemas already accept strings); leading-zero codes such as
  `zip: 07885` keep their zero; vault files flattened onto one line with
  literal `\n` text are repaired when read.

## 3.39.1 — 2026-10-08

- Enforce mandatory Total Recall first-step directives across IDE instruction
  surfaces, shims, startup skill prerequisites, and operating instructions.
- Provide explicit CLI help discovery (`total-recall --help`), context routing
  (`total-recall context`), and local recall (`total-recall recall --local`) in
  all generated agent instruction surfaces.

## 3.39.0 — 2026-10-07

- Add an isolated memory CLI (`total-recall-memory`), HTTP runtime and package
  export (`total-recall-brain/memory`) with empty initialization, authenticated
  memory/context/rules operations and required-rule budget enforcement.
- Reuse minimal plugin contracts, validated installation records, confined
  handlers, isolated command dispatch and encrypted secret storage. Preserve
  authored brain identity and await local indexing after memory mutations.
- Display **Preview features** when an installed version exceeds public npm
  latest. Separate host update prompts from registered-project upgrades and
  never downgrade preview installs, including forced updates. Compare
  prereleases correctly and ignore build metadata for release precedence.
- Plugin API-key templates reject credential saves until the author implements
  service verification, rather than falsely reporting a verified key.
- Include the current plugin dashboard, touch context menus, plugin creation
  scaffold and earlier 3.38.0 changes. Preserve the existing CLI/service entry
  points while capability extraction continues; default memory-only packaging
  is not part of this compatible release.

- Harden password-write permissions, first-run browser origins, public auth rate
  limits and TLS proxy trust. Isolate plugin UI modules from dashboard DOM,
  storage and direct networking; retain authorized declared-command access.
- Reject executable JavaScript frontmatter and update vulnerable production
  and development dependencies.
- Extend universal IDE instruction surfaces across Cursor (`.cursor/rules/*.mdc`),
  Grok (`AGENTS.md`), Replit (`replit.md`), Lovable (`AGENTS.md`), Windsurf and
  Devin Desktop (`.devin/rules/`), Trae, Goose, Aider, OpenHands, Zed, and Roo Code.
- Add live harness version currency detection and quota remaining tracking
  (5-hour rolling session window and weekly compute allocations) across
  `total-recall brief`, `total-recall startup check`, and `total-recall harness usage`.
- Synchronize scaffold skills for new installations with strict personal-data exclusion.

## 3.38.0 — 2026-10-07

- Keep the daemon PID lock accurate across heartbeat cycles: a live daemon
  restores a missing or stale lock, while a duplicate exits when another live
  daemon owns it. Suppress vault watcher events for files unchanged since the
  previous recompile to prevent a self-triggered rebuild loop.
- Require an explicit `--allow-exclude` when applying rule policies that disable
  a rule, and warn when a shortened directive drops actionable numbers, paths,
  URLs or identifiers. Keep the shipped operating protocol brief.
- Document the separate-brain cloud daemon handoff and its operational checks.
- Consolidate 13 active projects and the planned core split into one reduced
  memory-core/plugin project. Preserve predecessor records, verify current
  source claims, and remove duplicated or speculative work from active scope.
- `connect claude-code` (and `init`, which connects detected IDEs) installs
  Claude Code hooks into `~/.claude`: a SessionStart loader for the Total Recall
  skill, and a gate that denies scheduling (scheduled tasks, routines, cron),
  reaching another machine (`ssh`, `scp`, `rsync`), service managers
  (`launchctl`, `crontab`, `systemctl`) and Claude sign-in until the session has
  run `total-recall recall` or `context` in the last 30 minutes. The install is
  idempotent, keeps hooks it does not own, backs up `settings.json` and refuses
  a settings file that is not JSON.
- First npm publication of the 3.37.0 changes below.
- Add `total-recall rules` (audit, draft, apply, verify, prune) so any repo can
  shorten its instruction capsule without touching the original rules. Policy
  entries are validated against each rule's source hash, merge into the single
  `context:policy` decision, and report stale or orphan curation. Rules scoped
  to other repos, superseded rules and expired rules are ignored. The
  `context` budget-overflow message now points to `rules audit`.
- Rules must be brief: `remember` warns on an invariant, preference or
  anti-pattern over 300 characters and refuses one over 800 (`--allow-long`
  overrides). The skill entrypoint tells agents to keep rules to one or two
  sentences and to put history and examples in a fact.
- Honor a caller-supplied `updated`/`last_accessed` in the kernel bridge. The
  replay-stable key-derived stamp had been overwriting real write times with a
  fake 2026 date (`created` after `updated`), breaking recency and expiry.

## 3.37.0 — 2026-10-05

- `agent spawn` runs workflow-capable agents: Claude Code keeps its built-in tools
  (search, fetch, shell, edit) by default instead of being started with
  `--tools ''`. Choose a set with `--tools <list|none|default>` (alias
  `--allow-tools`) or `--no-tools`; `spawnAgent(…, { tools, settingSources })` in
  code. `harness dispatch` and councils keep their tool-less, local-settings
  default and accept the same overrides.
- `agent spawn --cwd <dir>` sets the working directory, including on a `--node`
  target (`~` is that node's home). A missing directory fails before spawning.
- Claude Code spawns and dispatches read `CLAUDE_CODE_OAUTH_TOKEN` (from
  `claude setup-token`) from the secret store when the environment lacks it, so
  SSH, launchd and cron sessions without a login keychain authenticate.
- Remote spawn and dispatch commands POSIX-quote every argument; prompt text can
  no longer expand on the remote shell.
- `agent spawn` option values no longer leak into the task text; unknown options
  are rejected.
- Daemon log housekeeping now covers `<agent home>/logs` (`daemon.log`,
  `server.log`, `auto-pull.log`, `system-*.jsonl`), truncating in place;
  `auto-pull.sh` appends to `server.log`.
- `plugin create --api-key` scaffolds a paste-your-key panel, token CLI and
  manifest secret.
- `secret … --stdin` and the hidden prompt finish on Enter in a terminal.
- Plugin specs are hermetic: they install fixture plugins instead of whatever
  is in the developer's own brain, and `plugin create` specs no longer collide
  with repositories left in the temp directory by earlier runs.

## 3.36.0 — 2026-10-03

- Core architecture: extracted all 16 bundled plugins into independent standalone git repositories under the `tr-plugin-*` ecosystem, enforcing the core invariant that Total Recall core contains only memory, mesh, and minimal plugin loading contracts.
- Standalone plugin creation: upgraded `total-recall plugin create` to automatically initialize a dedicated git repository with initial commit, clean metadata schema, composable command boilerplate, and comprehensive smoke tests.
- UI & Preview parity: updated the plugins management surface and dedicated preview components (Code Quality, Composable CLI, Decision, Design, Domains, Phone, Signing, Text, Image Generator, User Automations) with verified capabilities, zero fake statistics or simulated ratings.
- Phone & Telephony: integrated the dialer interface into the phone plugin architecture with live call controls, DTMF signaling, WebRTC session handling, and direct transport verification.
- Release & hygiene: updated scaffold generic allowlists and pre-flight diagnostics tests to ensure pristine distribution state.

## 3.33.1 — 2026-10-01

- Update transitive `ip-address` to 10.7.2 in the lockfile to resolve address-classification and parser advisories.

- Default task capsules to concise text and required rules only; supporting knowledge and diagnostic inventories require explicit flags. CLI callers needing JSON must pass `--format json`.
- Count the complete serialized CLI/API response against the 4,000-token estimate budget and block action on overflow without truncating required rules.
- Support explicit repository-local rule directives bound to canonical source fingerprints. Missing, stale or invalid curation preserves full original rules; private policies never ship in the scaffold.
- Apply the same curated directives to static instruction surfaces and task capsules. Exclude generated IDE skill projections from test discovery.

## 3.33.0 — 2026-09-30

- Replace permanent rule/manual injection with compact task routing and complete required-rule capsules. Explicit activation tags preserve unknown constraints; required overflow blocks action.
- Default recall to local indexed full-text retrieval with selective Markdown hydration. Semantic enrichment is explicit; exact matches avoid providers.
- Split core and generated expert skill entrypoints from detailed references. Include reference edits in context invalidation and expose complete-render contribution accounting.
- Preserve selected-brain isolation for instruction/context retrieval; unknown selections fail rather than falling back to another brain.

# Changelog

## Unreleased

## 3.39.7

- Embedding rows record the provider and model that actually served the vector. Ollama is tried first and answers with a model discovered from the server, so rows were previously stamped with the requested hosted default even for locally produced vectors — making it impossible to tell from the index whether vault text had left the machine. `getEmbeddingWithProvenance` reports the serving pair and both writers persist it; `getEmbedding` keeps returning the bare vector for existing callers.
- Every scaffold plugin's dependencies are wired at `init`, not just auth's. `mesh` shipped without `express`, and a single unresolvable import aborts plugin loading for the whole scope, so unrelated commands failed with `Cannot find package 'express'`. The wiring runs after the skill tree is copied, because the plugin directories do not exist before that.
- `plugin install` compiles the layer it installed into instead of assuming a project brain. From a directory with no project brain the plugin lands in the global brain, and the assumed `project` layer threw, printing `Auto-compile failed: No project brain found` after a successful install.
- The plugin CLI template emits a working `--help` and points a bad subcommand at it, instead of answering `"--help" is not implemented` with no usage. The scaffolded manifest test's version regex is also un-escaped, so a newly created plugin's own tests pass.

## 3.39.6

- The `context` capsule budget is a setting instead of a fixed 4000: `total-recall config set context_budget 7000` (stored per brain in `config/surface.yml`, project overrides global). Raise it when every rule should load for every action rather than being narrowed by applicability; `--budget` still overrides per call. Previously the 4000 default made an all-rules capsule exit 2 with `ready:false`, so the mandatory `ready:true` gate could not be satisfied without passing `--budget` on every call.
- `rules verify --json` and `rules prune --json` emit machine-readable reports (`ok`, `budget`, per-action `capsules` with `tokens`/`rules`/`withinBudget`, and `problems`), matching the existing `--json` support in `rules audit` and `rules draft`. `verify` keeps exiting 1 on any violation, including under `--json`.
- `skill register <path>` is authoritative for `repo_scoped`: a skill whose own SKILL.md no longer declares repo scope clears a stale catalog flag. Discovery stays fail-closed.

## 3.32.4

- `plugin install` now registers the plugin's `commands` as composable commands (listed in the compiled instruction files) and `plugin remove` removes them; a hand-written command of the same name is never overwritten.
- Provider inference for `secret set` looks up the provider catalog first, so a repo prefix (`JSN_SMTP2GO_API_KEY`) no longer becomes a bogus provider that triggers research.

## 3.32.3

- New bundled plugin `operator-alerts` (`total-recall alerts send|test|config|log`): desktop, SMTP2GO email, Telnyx SMS, webhook and issue alerts with dedupe, quiet hours and a delivery ledger. Chat and push channels are stubs.

## 3.32.2

- Test: `scaffold/` is pinned to a fixed generic allowlist (three skills, four seed nodes, no personal markers).

## [3.32.1] — 2026-09-28

### 🔧 Maintenance
- `@ssss/cli` pinned to v0.10.1, in which an empty list satisfies a required field. Memory nodes and extension documents with a required list field that is legitimately empty (for example `tags: []`) now validate instead of failing the SSSS contract.

### 🐛 Fixes
- **Rules are no longer dropped by a fixed count cap.** Compiled instruction files used to keep only the top 15 invariants, 10 preferences and 15 corrections and hide the rest. Each section now has a character budget: absolute-priority and MUST / MUST NOT rules are always written in full, other rules are written in full while the budget lasts, and the remainder appear as one-line entries (title and slug). Nothing is omitted. Budgets are settings: `total-recall config set rules_invariants_budget_chars 15000` (also `rules_preferences_budget_chars`, `rules_corrections_budget_chars`), stored in `config/surface.yml` per brain (project overrides global); `TR_RULE_BUDGET_CHARS` overrides both.
- **`secret get` works from inside a project.** In a project repo the auto layer resolved to the project store, so keys in the global store (the SSOT) reported "Secret not found". It now falls back to the global store for keys bound to this repo or unbound; keys bound to another repo are still refused.
- **Secrets policy change: uniqueness is no longer required.** A credential can be bound to several repos and a value can sit under several key names; shared values are reported as information and no longer make `secret check` unhealthy. Tags are optional (`secret set/meta --tags`). Every `secret get` and `secret set` records the calling project's id in the audit log (`secret audit` shows it).
- **`total-recall project-id`** is now a built-in command (it was a machine-local composable command). It creates a random UUID in `config/brain.json` on first use; `project-id --all` gives every registered project an id and reconciles the registry with each brain.json.
- Repo bindings are matched on the trimmed directory name, so a repo folder with a trailing space resolves its bound keys.

## [3.32.0] — 2026-09-28

### ✨ Features
- **`init --project` connects the IDEs it detects.** It projected skills into IDEs in use (for example `.claude/skills/`) but never registered them as connected clients, and compile writes an instruction shim (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`…) only for connected clients. A freshly scaffolded repo therefore never received the global rules. Detected IDEs are now connected during init (`connectDetectedClients`), so step 4's compile writes their shims.
- Support SSSS 0.10 core primitives: `@ssss/cli` pinned to v0.10.0; schemas for `asset`, `resource`, `role`, `trigger` and `thread`; the composed registry is re-locked. The capability planner reads the target app's installed SSSS CLI version instead of assuming 0.9.6.

### 🐛 Bug Fixes
- **New rules no longer vanish from instruction surfaces.** Each rules section is capped (15 invariants, 10 preferences, 15 corrections) and ranked by importance and priority with no tie-break, so a newly saved rule of equal weight was silently dropped. Ties now go to the most recently created rule, and a capped section says how many rules it left out and how to search them.
- **Long-running processes can no longer overwrite surfaces with stale code.** The server, daemon and vault watcher import the surface builder once; after an edit or upgrade they kept compiling with the old copy and overwrote fresh `CLAUDE.md`/`INSTRUCTIONS.md`. `compileSurface` now skips and warns when `surface.mjs` on disk differs from the loaded copy.
- **`daemon stop` stops the daemon.** `daemon-control` tracked `logs/daemon.pid` while the daemon locked `<brain>/daemon.pid`, so stop could miss the live daemon and leave it running old code next to a new one. There is now one lockfile (`DAEMON_PID_FILE`), written only by the daemon; the daemon holds it until the process exits rather than releasing it at the start of shutdown; and `stopDaemon` waits for exit (SIGKILL after the grace period). `/api/daemon/restart` awaits the stop, which previously let restart start a second daemon.
- `init --project` no longer fails to register the project with `brainCfg is not defined`.

### 🧪 Testing
- Regression coverage for rule tie-breaks and overflow notes, the stale-surface guard, IDE connection during init, the unified daemon lock, wait-for-exit stop and SIGKILL escalation.

## [3.31.2] — 2026-09-26

### 🐛 Bug Fixes
- Synced the root npm workspace lockfile with the patched frontend dependency. Newer npm versions rejected a clean install of the 3.31.1 source because its root lockfile still required the older router version.

## [3.31.1] — 2026-09-26

### 🔒 Security
- Credential-bearing files now have mode 0600 re-applied on every write through `core/secure-file.mjs`. Node's `mode` write option affects only newly created files, so existing files could retain permissive modes. This covers dashboard security settings, encrypted secrets, brain and wizard config, WebAuthn data, collaboration user records and JWT signing material, and audit logs. Existing collaboration JWT secret files are tightened when loaded.
- Updated the frontend React Router dependency to a patched release and repaired its lockfile so clean installs and production dependency audit pass.

### 🧪 Testing
- Added regression coverage for creating, rewriting, and appending secure files, including an existing file with permissive mode.

## [3.31.0] — 2026-09-26

### ✨ Features
- **`total-recall edit <slug>` changes a memory node in place.** Until now the only way to correct a rule was `forget` plus a new `remember`, which gave it a new slug and lost its history. `edit` takes new content (or `-` for stdin) and `--title`, `--importance`, `--priority`, `--modality`, `--tags`, `--status`, `--global`/`--project`; it keeps the slug and `created` date, stamps `updated`, keeps `immutable` in step with `priority`, writes through the validated SSSS path and recompiles that layer's surfaces (`--global` fans out to every registered repo).

### 📝 Docs
- Skills: the full suite and quality gates run only on the Mac Mini (a single spec may run on any mesh node); builds and installs are fine on any machine, and large app builds are best on the Mac Mini.

## [3.30.2] — 2026-09-26

### ✨ Features
- **Every brain host updates itself.** `total-recall update --install-autopull [--port N] [--no-build]` puts `scripts/auto-pull.sh` on a 5-minute timer — a LaunchAgent (`com.totalrecall.autopull`) on macOS, a crontab line on Linux. The script fast-forwards the checkout to `origin/main`, runs `npm ci` when the lockfile changed, rebuilds the dashboard when `frontend/` changed (never on `--no-build` hosts such as laptops), restarts the brain — on macOS by kickstarting every LaunchAgent that runs the checkout, after stopping the daemon the server spawned — and succeeds only when `/health` reports the new version. It never touches a checkout on another branch, with uncommitted tracked changes or with unpushed commits. Until now the daemon's package auto-update reached only npm installs, so brains running from checkouts stayed on whatever version they were started with.

### 🐛 Bug Fixes
- `/health` no longer reports `degraded` only because no agent CLIs are on `PATH`, which is normal for a headless server brain.

## [3.30.1] — 2026-09-26

### 🐛 Bug Fixes
- **Headless hosts could not open their own secrets store.** On Linux the master password lived only in a shell profile, so an agent's tool shell, cron or a systemd unit failed with "Secrets file is not valid JSON" and `mesh` fell back to local discovery. After the environment and the macOS Keychain, the store now reads `TR_SECRETS_PASSWORD` from `TR_ENV_FILE` or `~/.agent/tr.env` — the file `auto-pull.sh` sources and `secret rekey --env-file` rotates — only when it is a regular file (not a symlink), mode 0600, owned by the user, in a directory nobody else can write.
- **`auto-pull.sh` never actually restarted the brain.** Its kill patterns used relative paths that never match the real processes, so the old server kept the port, each new one died on `EADDRINUSE`, and the log still said "hot-reloaded" — a droplet served 3.28.1 for days. It now kills by absolute path, waits for the port, runs `npm ci` when the lockfile changed, rebuilds the dashboard, and reports success only when `/health` shows the checked-out version. When the code is current but the running server is not, it reinstalls and restarts instead of exiting.

### 🔒 Security
- `connect` no longer prints the full PAT in its `Auth:` line or `--json` output (they end up in scrollback, CI logs and agent transcripts); it shows a prefix and points at `config/brain.json`.
- The test suite turns off both password fallbacks (`TR_SECRETS_NO_KEYCHAIN=1`, a nonexistent `TR_ENV_FILE`) so no-password specs never read a machine's real password.

### 📚 Skills
- `security`, `push`, `code-quality` and the shipped `total-recall` skill updated: password resolution order and carrier rules, PAT handling and revocation, the real gate tiers (`test` is `remote`), booting the server beside a running brain, where each release step runs, auto-pull verification, global + local rules, and the current test baseline.

## [3.30.0] — 2026-09-26

### ✨ Features
- **Capability plugins and the `app` planner (CAPABILITY_DEPLOYMENT_PLUGINS Phase 2/2B).** Plugins declare a pinned capability manifest (`deploy`, `skills`, `commands`, `ui`) in `metadata.plugin.schema.json`, validated by `schema.mjs` and the plugin loader. `plugin create --from-skill <path>` packages an existing skill as a plugin, and `scaffold` / `scaffold-plugin` generate one with a CLI handler and skill definition. `total-recall app` resolves capabilities, plans them as a dependency DAG, then applies, verifies, upgrades or runs them standalone. `DESIGN.md` tokens become CSS variables.
- **Global custom commands.** `command create|read|update|remove|list --global` manages commands in the global brain, and the CLI runs a global custom command when no project command matches.

### 🐛 Bug Fixes
- **Global rules reached no repository.** A project's `INSTRUCTIONS.md` / `CLAUDE.md` / `AGENTS.md` were built from its own vault alone, and `compile --global` rebuilt only the global brain, so a rule saved with `remember --global` appeared nowhere. Project surfaces now carry the global invariants, preferences and corrections plus the project's own (a project node with the same slug overrides the global one). `compile --global`, which `remember --global` runs, and `compile --all` recompile every registered project. Repo-scoped rules are matched against the project being compiled, not the caller's working directory.
- **A reused mesh address inherited another machine's record.** Headscale hands a freed address to the next node that enrolls, and the entity lookup fell back to matching by address, so a new node could show a previous machine's login and `mesh access` could write into its document. The address fallback now skips entities whose hostname names a different live peer.

### 🧹 Chores
- Shipped tool descriptions, CLI help and docs use generic examples (`build-box`, `admin`, `100.64.0.10`) instead of a personal login, machine name and mesh address. Grep gates TR-OSS-002 and TR-SHIP-004 keep them out.
- Skill links under `.agents/` and `.claude/` are relative instead of absolute paths to one machine.
- RESEARCH_SYSTEM2 moved to completed projects.

## [3.29.1] — 2026-09-26

### 🐛 Bug Fixes
- **A process on a Mac without the password in its environment could not open its own user's secrets store.** The master password was read only from `TR_SECRETS_PASSWORD`/`TR_MASTER_PASSWORD`, which on macOS an interactive shell profile usually fills from the Keychain. When the environment has no password, the store now falls back to the Keychain entry `secret rekey` already maintains (service `total-recall-secrets`, overridable with `TR_SECRETS_KEYCHAIN_SERVICE`), resolved once per process and never logged. `TR_SECRETS_NO_KEYCHAIN=1` turns the fallback off. An ssh session cannot read a locked login Keychain, so this does not reach mesh `exec`.

## [3.29.0] — 2026-09-26

### ✨ Features
- **Brains can be switched on and off.** `total-recall brain off <brain>` / `brain on <brain>` (by name, repo path, brain path, or `global`). `recall` skips a brain that is off and says so on stderr instead of silently returning less; if every brain in scope is off it exits with a pointer to `brain list`. `brain list` shows `[ON]`/`[OFF]` per brain. State lives in `<global brain>/config/brain-toggles.json`, keyed by resolved brain directory so one switch applies from every repository; only "off" entries are stored, so nothing changes for anyone who never uses it. New `src/core/brain-registry.mjs`.
- **`mesh access sync`** learns login accounts from every peer that is already reachable. A login verified on one machine no longer has to be rediscovered by every other one.
- **`mesh access discover [node]`** finds a working login using this machine's own keys and records it, verified. It stops early on failures that are not about credentials (untrusted host key, unreachable host), so it does not spray the far end's auth log, and it never auto-accepts a host key.
- `mesh doctor` explains why each unreachable node is unreachable (no login recorded, untrusted host key, key refused, not answering) and stamps `verified_at` on logins that just worked.

### 🐛 Bug Fixes
- **A login recorded in one repository was invisible from every other repository on the same machine.** Mesh node records were read from and written to the active brain, usually a project brain. They now live in the global brain (`meshVaultRoot()`); records already in a project brain are still read and fill gaps, so nothing recorded earlier is lost. The server's mesh routes and LAN discovery use the same root.
- **A recorded key path from another machine blocked the login everywhere else.** Access records are shared across the mesh but a key path is only true on the machine that wrote it; passed with `IdentitiesOnly`, ssh refused to try any key. A recorded `identity_file` is now used only when the file exists here.
- Each node now records its own login account on its mesh entity, so peers can reach it without guessing. An account set deliberately by an operator is kept.
- `mesh --global`/`--project` were silently ignored: `parseLayerFlag`'s result object was used as the layer.
- `mesh doctor` allowed 4 s per probe; cloud peers routinely need longer and were reported as down. Now 15 s.

- **Every CLI command that read the vault hung forever on Linux.** The vault cache watches its directory with `fs.watch({ recursive: true })` and calls `unref()` so a CLI process can exit. On Linux, Node emulates recursive watching with one inotify watcher per subdirectory, and `unref()` on the returned wrapper does not reach them — a project brain here held 114 live watchers. `recall` printed its results in about a second and then never exited, so every caller with a timeout reported a failure. On Linux each directory now gets its own non-recursive, unref'd watcher, and directories created later are picked up as they appear; macOS and Windows keep the native watcher. `recall` went from never exiting to exiting 0 in ~3 s. A regression test loads a nested vault in a child process and requires it to exit.

## [3.28.2] — 2026-09-25

### 🐛 Bug Fixes
- Repository skills now project into Codex's `<repo>/.agents/skills` directory instead of the global `~/.codex/skills` directory. Skills authored in a repository's `skills/` directory are discovered too. Codex uses `/skills` or `$skill-name` to invoke them.
- `total-recall status` now selects the active project brain and reads the server's Markdown instructions response, so its reachability and sync report reflects the project being inspected.
- Refreshed compatible transitive dependency locks for `js-yaml` and `qs`, clearing the runtime npm audit advisories.

## [3.28.1] — 2026-09-20

### 🐛 Bug Fixes
- **Every spawned agent received a Gemini key that could not call Gemini, because a stale legacy store outranked the brain.** `callLocalRuntime` walked four `secrets.enc` locations and took the **first one holding any keys**, in legacy-first order — so a 12-key `<cwd>/.agent/secrets.enc` shadowed the 100-key brain store entirely and the remaining layers were never read. Its `google_api_key` was a dead `AIza…` value returning **HTTP 400** from `generativelanguage`, while the working key sat unreachable one layer down. Layers are now merged in explicit precedence — legacy flat stores lowest, then global brain, then project brain (matching `resolveBrainDir('auto')`) — so a legacy file can still supply keys nothing else has but can no longer mask a canonical store. Four dead `AIza…` copies were replaced with the live key across the project brain and both legacy stores; all now return **HTTP 200**. Extracted as `loadDynamicSecrets()` so the layering is testable.
- **The research agenda reported 231 failures that were never attempted.** Both agenda-cleanup paths retired topics by writing `status: 'failed'` and a `cancelled_reason`, so any tally of `status === 'failed'` showed 231 phantom failures beside 44 genuinely pending topics — and `research-queue.mjs` never read `cancelled_reason` at all. Cancellation now has its own `cancelled` status (`CANCELLED_STATUS`), `cancelBogusAgendaTopics()` uses it, and the idempotent `reclassifyCancelledAgendaTopics()` repairs rows written before it existed. `getNextAgendaTopic()` already filtered to `pending | partially-covered`, so cancelled topics were never selectable — that is now asserted rather than assumed. The live agenda went from `failed: 231` to `cancelled: 231, failed: 0`.
- **`daemon stop` reported success while the daemon kept running the old code.** The SIGTERM handler cleared `running`, but the vault and source watchers hold the event loop open, so the process lingered indefinitely — "Daemon stopped." appears nowhere in `daemon.log` across three separate SIGTERMs, and the node kept ingesting sessions. Worse, the handler released the PID lock while still alive, so the server started a **second** daemon alongside the first. Shutdown is now a single `shutdown()` that stops the watchers, releases the lease, and arms a bounded 30 s fallback before the loop exits with an explicit `process.exit(0)`. Verified live: SIGTERM 06:24:04 → "Daemon stopped." 06:24:07 → process gone.
- **A node that could not run Total Recall could capture leadership and silence every real machine.** The `TR_LEADER_IP` pin exists because lowest-online-IP election gave the shared droplet (which runs no TR) permanent leadership, leaving every other node a follower that skipped the task loop. But the pin lived only in the supervisor's environment, so `total-recall daemon start` from a plain shell silently dropped it and the node became a follower again — the same outage, invisible. `leaderPin()` now falls back to `<brain>/config/leader.json`, and the daemon logs a loud warning when it follows with no pin configured anywhere, naming both ways to set one.
- **The shipped `route-manifest.json` described a server that no longer existed, and four spec files could only pass on one developer's machine.** The manifest was last generated on 2026-08-20 while the router gained 12 routes on 2026-09-15 (`/api/mesh/dispatch`, `/api/mesh/presence`, `/api/mesh/presence/local`, `/api/mesh/presence/resolve`, and the plugin routes), so `route-inventory.spec.mjs` compared 233 live routes against 221 committed ones. Regenerated. Separately, `plugin-loader.spec.mjs` and `plugin-context.spec.mjs` read a hard-coded path on that machine and asserted on a plugin that is gone even there; they now build a self-contained temp fixture. `search.spec.mjs` asserted a `searchPlugins` export that no commit ever added — it now covers the real `searchCatalog` surface. `App.spec.tsx` and `PluginsPage.spec.tsx` failed on a mock missing `fetchPlugins` and on `useSearchParams()` rendered outside a Router. The suite is green end to end again.

## [3.28.0] — 2026-09-15

### ✨ Features
- **Mesh operations in Chat**: added native tool calling capabilities for conversational agents (`mesh_list_nodes`, `mesh_status`, `mesh_exec`, `mesh_set_access`, `mesh_ping`, `mesh_mint_preauthkey`). Chat agents can now inspect WireGuard mesh topology, verify peer reachability, update node SSH access records, and dispatch commands remotely across peer nodes.
- **Mesh CLI parity**: added `total-recall mesh ping` (with ICMP/HTTP RTT latency matrix across all peers), `total-recall mesh leader` (displaying deterministic lowest-IP cluster election state), and `total-recall mesh enroll` (unattended or interactive control-server enrollment).
- **Dynamic model list & Gemini 3.8**: added CLI discovery for Google Antigravity (`agy models`) with caching and updated base model selector support in Chat UI for Gemini 3.8/3.7/3.6.

## [3.26.0] — 2026-08-20

### ✨ Features
- **Watch mode: arm the server to approve the next device.** Pairing was built backwards — it minted a key, drew a QR code nobody can scan (no Tailscale client scans a QR to authenticate; tailscale#8267, #13377 and #14184 are still open requests), and asked you to carry a 40-character secret from a laptop to a phone by hand. iOS cannot use a pre-auth key against a custom control server at all, so for the one device that most needs pairing the whole flow was a dead end. The working direction is the reverse: the device generates a registration id and waits, and the server approves it. As a button that is one click — arm it, sign in on the phone, and it connects with nothing typed or copied anywhere. headscale exposes no pending-registration API (the entry lives in an in-memory cache, visible only in the server log), so watch mode needs a log source and reports `unavailable` where none is configured rather than offering a button that cannot work. The log command comes from configuration — `TR_HEADSCALE_LOG_CMD`, or `headscale_log_command` on the stored key — and no host is named anywhere.

### 🐛 Bug Fixes
- **The pairing card drew a QR code for an address nothing was listening on, and reported no problem.** It worked the URL out by derivation — loopback, plus whatever `getMeshIp()` said when the card was opened — and every reachability check downstream read that guess. On a brain bound to loopback alone it therefore recommended the mesh URL, rendered a scannable code for it, and stayed silent. One machine served that dead code for a week. `/api/pairing` now reports the sockets the process actually bound, with `listen_hosts_source`, per-endpoint `listening`, and a plain statement when no other device can reach the brain at all. The card greys out the dead code and names the cause and the fix instead of leaving you to find them.
- **Every install without a `security.yml` bound loopback only — permanently, and silently.** `loadSecurityConfig()` defaulted to `bind: { host: '127.0.0.1' }`, and `resolveServerHost()` gives a configured host precedence over the mesh address; it cannot tell that default apart from a user who typed the address deliberately. So a mesh address was discovered and then discarded, `usedLoopbackFallback` stayed false, and even the existing warning never fired. The default no longer pins `bind.host`. An explicit choice still wins, and `allow_public_bind` still gates `0.0.0.0`.
- **A brain that lost the boot race against the mesh client stayed invisible until someone restarted it by hand.** `getMeshIp()` genuinely returns null at launchd startup, and the bind was resolved once and never revisited. A loopback-only brain now watches for a mesh address and binds it if one appears, so the race self-heals. Observed on a real node: *"Bound to loopback only"* at 16:54:44, *"Mesh address appeared after startup"* at 16:54:59.
- **First-run setup could be claimed by any device on the tailnet.** `POST /auth/setup` cannot require authentication — on an unconfigured brain there is no credential to present — so its only guard was "no password set yet", which makes *who may call it* the entire access control. That was safe purely because a config-less brain bound loopback only; the bind fix above removes that accident, and the first device to POST would have owned the brain. The route now requires a local request, and the refusal names the way out rather than dead-ending a headless host: `npx total-recall reset-password`. The configured-ness check stays ahead of the locality check on purpose, so an already-claimed brain gives every caller the same answer and never confirms that "unclaimed" was once true.

## [3.25.6] — 2026-08-19

### 🐛 Bug Fixes
- **Mobile Device Pairing said "Log into your tailnet/headscale server"** — five words covering the entire flow that fails. A `100.64.x.x` QR cannot reach anything from a device that has not joined the tailnet; it simply times out, with nothing on screen explaining why. The card now says the device must join first, points at the enrolment card below it, and carries the one-line difference that matters: Android and ChromeOS take an enrollment key directly, iOS needs the alternate coordination server, Reset Keychain, and server-side approval.

## [3.25.5] — 2026-08-19

### 🐛 Bug Fixes
- **"Turn on Reset Keychain" is not an instruction if you cannot find the toggle.** The enrollment card now carries the actual procedure: iOS Settings → scroll past Game Center and TV Provider into the app list → Tailscale → Reset Keychain, then force-quit from the app switcher and sign in again. It also warns that clearing the keychain can blank the Alternate Coordination Server URL — an empty box silently sends the app back to Tailscale's public service — and ends with the check that matters: the code must come back **different**.
- **Android was documented as if it were iOS.** It is not: the Android app exposes *Accounts → Use an auth key*, so the enrollment key works there and interactive approval is unnecessary. Telling Android users the key never works on mobile sent them down the slow path for no reason. Steps are now Android's own (settings menu → Accounts → Use an alternate server → Use an auth key).
- **ChromeOS added**: install the Android app from Google Play and follow the Android steps. Explicitly warns against installing inside the Crostini Linux container, which is known to crash the container on subsequent startups; the Android app also keeps credentials out of the VM and one install covers every VM on the machine.
- The enrollment key button is relabelled **(computers, Android, ChromeOS)** — only iOS and iPadOS cannot use it.

## [3.25.4] — 2026-08-19

### 🐛 Bug Fixes
- **The pairing error told you to do the thing that does not work**: when headscale has forgotten a registration id, the approval endpoint said "reopen sign-in on the device to get a fresh one". Verified live during a real enrollment — reopening sign-in returns the *same* id indefinitely, because iOS keeps the node key in the keychain and replays it while the device shows a page that looks perfectly valid. Three attempts failed on that advice; clearing the keychain was the only thing that worked. The message and the UI now say so, and the approval box warns that an unchanging code is a keychain replay rather than a retry problem — the one observable signal that tells the two apart.

## [3.25.3] — 2026-08-19

### 🐛 Bug Fixes
- **One answer to "template or state?"**, instead of four that drift. Three releases running, a per-brain state file was treated as a template and either published or used to overwrite a real brain's data — `skills-registry/index.yaml` in 3.25.0, `research-queue.jsonl` in 3.25.2 — and each was fixed one file at a time, which is why there was a third. The list now lives once in `src/core/brain-state.json`; `sync-scaffold` derives its rsync excludes from it, and `sync-repo` reads a copy that ships beside it. Classification matches a state directory at **any** depth and by extension (`.enc`, `.backup`, `.log`), so new secret and backup files are covered on arrival rather than after an incident.
- **`sync-repo` now refuses to run without the manifest** rather than falling back to a built-in list. A stale fallback is precisely the failure this mechanism exists to end.
- **New release-blocking gate** (`scripts/check-scaffold-state.mjs`, wired into the quality gates and the release pre-flight): fails if the shipped scaffold carries any per-brain state, or if the manifest travelling with `sync-repo` has drifted from the canonical one.
- **The scaffold was carrying a 30MB copy of the developer's brain git repository**, rsynced in from the live brain. It never reached the tarball — npm excludes `.git` — but it sat in the template and would have been copied into every brain by a template sync. Removed, and `.git` is now classified as state so it cannot return.

## [3.25.2] — 2026-08-19

### 🚀 Features
- **Approve a device from the UI** (`POST /api/mesh/register-node`): the Tailscale iOS app does not accept pre-auth keys against a custom control server — an upstream app limitation — so a phone always lands on headscale's "run this command on the server" page and waits for server-side approval. Until now that approval was reachable only over SSH and a CLI, on the machine you are not holding. Settings now takes the line the device shows (whole command or bare id) and registers it. The `hskey-authreq-` prefix is validated up front so a malformed paste gets a usable message instead of headscale's opaque 500.

### 🐛 Bug Fixes
- **The iOS enrollment steps contradicted themselves**: they sent you into interactive sign-in and then told you to authenticate with the pre-auth key, which that flow has no field for. The key card is now labelled for computers, and the phone steps say the "run this command" page is expected and point at the approval box.
- **`sync-repo` could destroy a brain's own state** (data loss; upgrade from 3.25.1): it skipped `memory-vault/` but nothing else, so a template sync overwrote `research-queue.jsonl` and `skills-registry/index.yaml` — files that record what *that* brain has done. Caught while propagating across 16 repos: one had 7 queued research topics and a 68-line skills catalog that the sync would have replaced with template contents. The skill's Core Directive #4 tells agents to run this, so the blast radius was every brain. Now skips per-brain state as a class — `memory-inbox/`, `logs/`, `scheduler/`, `config/`, `backups/`, `browser-profile/`, `skills-registry/`, `.snapshots/`, `research-queue.jsonl`, `daemon.pid`, `.extension-connected`, `graph.canvas`, `*.enc` — rather than naming one directory and hoping.
- **The npm tarball shipped the developer's research queue**: `research-queue.jsonl` is per-brain runtime state, but `sync-scaffold` copied it into `scaffold/`, so seven queued topics and their notes went out in the package. Excluded from the sync and removed from the scaffold. (Same failure as the `skills-registry` leak fixed in 3.25.0: state kept being treated as a template.)

## [3.25.1] — 2026-08-19

### 🐛 Bug Fixes
- **Tailnet enrollment instructions were unreachable when you needed them**: the steps existed but lived inside the *after you mint a key* branch behind a collapsed `<details>`, and the control-server URL was read off the minted key. So step one — the URL you must enter on the device before anything else — stayed invisible until a 15-minute countdown was already running. The URL now comes from `GET /api/mesh/enrollment` (config, not a key) and renders immediately with a copy button, and the phone steps are open by default above the key.
- **The iOS steps were missing the one that actually blocks people**: a device previously signed into Tailscale's own service must have **Reset Keychain** turned on, and the app must be signed out first and force-quit after the setting changes. Skipping the keychain reset is the usual reason sign-in keeps reverting to the public control plane. Android now has its own section, and the in-app "Use custom coordination server" route is presented as the secondary path since that menu is unreliable on some builds.

## [3.25.0] — 2026-08-19

### 🚀 Features
- **Updating now restarts the server**: `POST /api/update/run` installed the new package and returned a summary while the running process kept serving the modules Node had already loaded — the update banner cleared, so a finished update was indistinguishable from a running one, and the only restart control that existed was for the daemon. The route now restarts the server when an update replaced the code behind it, and a new `POST /api/server/restart` plus a **Restart Server** button in Settings do it on demand. The trigger is the package manifest **on disk** compared against the version this process booted with — `updated > 0` counts registered projects, and some other project's `node_modules` changing is no reason to bounce this server, while a source tree is never touched by an npm install at all.
- **A restart that cannot become an outage**: exiting a process nothing would respawn is not a restart. Supervision is *proven* rather than assumed — the launchd job or systemd unit must report **our** pid — and hosts under a supervisor we cannot query (docker restart policies, pm2, runit) opt in with `TR_SUPERVISED=1`. Otherwise the API answers `409` with the reason and stays up. `force` is deliberately not accepted over HTTP: an API caller must not be able to take the server down permanently. The restart is a SIGTERM to ourselves, not `process.exit`, so the existing shutdown path drains and **releases the server PID lock** — skipping that would leave the respawned instance hitting the singleton guard and exiting immediately, turning a restart into a stop.
- **Add a device to the tailnet from the UI**: enrolling a phone previously required `total-recall mesh preauthkey` — a CLI, on the machine you are not holding. Settings now mints a short-lived enrollment key with a QR code, shows the control-server URL to paste into "Use custom coordination server", counts the TTL down and replaces the QR with "key expired" rather than leaving a dead code that still looks scannable. Backed by `POST /api/mesh/preauthkey` (`config:write`, TTL default 15 min, hard-capped at 60).

### 🐛 Bug Fixes
- **`mesh <subcommand> --help` minted a live pre-auth key**: only the bare `mesh --help` was handled, so `--help` after a subcommand fell through into execution — a credential issued by a help flag. (One key leaked this way during development and was expired via the headscale API.)
- **`/api/update/run` no longer reports completion while npm is still writing**: the host install was `detached` + `unref()`ed, so the endpoint answered before any files had been replaced. It is now awaited, and its real exit is reported as `host_install`.
- **The npm tarball was shipping the author's machine**: `scripts/sync-scaffold.mjs` regenerates `scaffold/` from the developer's own live brain, and that brain's `skills-registry/index.yaml` records an absolute `source_path` for every repo on the machine — so the published package carried 562 lines of `/Users/<name>/...` naming 16 unrelated repositories. `docs/ARCHITECTURE.md` shipped `file:///Users/...` links (broken for every reader), and two brand comments named a third-party product repo. The registry is now excluded from the sync and ships empty (a new brain starts with an empty catalog by design), and the rest are genericised.
- **Scaffold fixes could not survive a release**: because the same sync treats the live brain as the source of truth, the SSSS §4.2 `description`/`timestamp` fields added to the seeded nodes in 3.24.2 were silently reverted mid-release, along with the curated `.gitignore` comments. Both sides now agree, and a new `shipped-package-paths` gate fails the release if anything in the published surface carries a personal path or names a product repo.
- **A quality gate that scanned zero files reported clean**: `trackedSources()` pre-filtered by the global `sourceExtensions` (`.mjs/.js/.cjs`), so a `grep-forbid` rule declaring `.md`/`.yaml` could only narrow that set, never widen it — it matched nothing and passed. Checks now get the extension set they ask for, and a `grep-forbid` that inspects 0 files is reported as a misconfiguration instead of a pass.
- **`connect` documented three clients it does not have** ((`claude-code`, `windsurf` and a host-app client)) and omitted six it does. The reference now matches `connect.mjs`.
- **Tailnet enrollment read a field that does not exist**: `access_resolved.ssh_user` — the account is `user`, and `complete` is the resolver's own verdict on whether it is known. Caught by the frontend `tsc -b`, which the test suite does not run.

## [3.24.2] — 2026-08-19

### 🐛 Bug Fixes & Improvements
- **Brain backups no longer break silently**: `backup` now gitignores and untracks the file classes that had each already broken a real backup — `memory-vault/.events/` (one reached 306MB, and GitHub hard-rejects blobs over 100MB, so every nightly push was refused for five weeks while the job kept reporting nothing), `browser-profile/` (the rotation Chromium profile, holding live provider session cookies), `.snapshots/` and `daemon.pid`. Enforced on every push rather than only at `--install`, so brains created before this release self-correct. Files stay on disk; only git stops tracking them.
- **"Brain unchanged — nothing to push" now verifies the remote**: it was decided from the working tree alone, so two scheduled jobs sharing the `backup` remote name but pointing at different URLs was enough to freeze one destination for months while every run logged success. It now skips only when the remote demonstrably has the local HEAD, and pushes when the remote is behind.
- **`sync-repo` implemented**: it previously printed `Synced and verified skill: <name>`, `Merging core invariants non-destructively` and `Sync Completed Successfully!` without fetching, merging or writing anything, while the skill's Core Directive #4 told agents to run it to keep skills current. It also probed `<agent>/memory-vault` rather than `<agent>/skills/total-recall/memory-vault`, so on a correct install it aborted with a misleading "run init first". It now resolves a real template source, preserves each destination's compiled `<!-- BEGIN INJECTED MEMORY -->` block, never descends into `memory-vault/`, and reports the files it actually changed.
- **Scaffold conformance**: the two seeded preference nodes were missing the SSSS §4.2 `description` and `timestamp` fields, so every brain created by `init` was seeded non-conformant. New brains also now inherit the protective `.gitignore`.
- **Route manifest**: recorded `POST /api/daemon/restart`, added in 3.24.1 without updating the committed manifest tripwire.

## [3.24.1] — 2026-08-19

### 🐛 Bug Fixes & Improvements
- **Semver-accurate Update Checking**: Fixed update check endpoint and client logic to use semver `needsUpdate` comparison rather than strict string inequality (`current !== latest`), preventing false "update available" alerts when running the latest or development versions.
- **Source Monorepo Version Detection**: Ensured `inspectProjectPackage` resolves the repository's own `package.json` version for source trees instead of reading stale nested package definitions in `node_modules`.
- **Dismissible Update Banners**: Added dismiss (`✕`) functionality for the chat dashboard update banner with `localStorage` memory across versions.
- **Instant Health Page Update Refresh**: Automatically refreshes update state after running package updates so update banners and badges clear immediately without requiring a full browser reload.
- **Daemon Restart Support**: Added `POST /api/daemon/restart` endpoint and UI "Restart Daemon" controls on both the Health and Settings pages.

## [3.24.0] — 2026-08-19

### 🚀 Features
- **SSSS Core Contract Vault Backfill (`total-recall backfill`)**: Added automated tooling to inspect, analyze, and repair historical memory vault nodes to comply with the SSSS v2 contract in place, with automatic pre-repair snapshotting and validation.
- **Mesh CLI & Headscale Control Administration (`total-recall mesh`)**: Expanded headscale mesh management CLI with node reachability analysis, direct SSH sessions (`mesh ssh`), ACL policy configuration (`mesh policy get/set/init-ssh`), and pre-auth key generation.
- **Secrets Environment Diff & Rotation Framework**: Added environment differential analysis for secrets (`secrets-env-diff.mjs`), authenticated browser rotation profile management (`browser-session.mjs`), and provider credential rotation recipes.
- **Strict Scope Auth Enforcement**: Hardened server route handlers with granular scope checks and validation.

### 🧪 Testing & Code Quality
- Added unit test specs for `backfill.mjs`, `mesh.mjs`, `browser-session.mjs`, `provider-rotation-recipes.mjs`, `tailscale-cli.mjs`, and `embeddings.mjs`.
- Updated release scripts to enforce project test spec coverage and fast code-quality gates.
## [3.23.3] — 2026-08-15

### 🐛 Bug Fixes
- **`/health` took 25-57 seconds**: for every active brain the handler parsed every node in that brain's vault and loaded that brain's embeddings index — 12MB on the machine this was found on — all inside the request. Measured on a loaded laptop: `/health` 39s, 28s, 31s, 55s, 55s while the dashboard on the same server answered in 116ms. This is the worst endpoint to make slow, because `/health` is what the watchdog and every monitor poll: a liveness probe that times out is indistinguishable from a server that is down, and it was in fact misread that way — the server was declared dead and restarted repeatedly while it was serving the UI normally the whole time. Coverage is now computed off the request path behind a single-flight 30s cache, bringing `/health` to 0.27-2.8s. A cache would trade one wrong answer for another if it could pass a stale reading as current, so the response carries `embedding_coverage_as_of`, reports "no reading yet" as null rather than as clean, and keeps the previous reading and its original timestamp when a refresh fails — the degraded-vector-search signal this reading exists to raise cannot be hidden by a failed refresh.

## [3.23.2] — 2026-08-15

### 🐛 Bug Fixes
- **3.23.0 and 3.23.1 shipped a dashboard bundle without their own feature**: `frontend/dist/` is gitignored but listed in `files`, so the tarball takes whatever build happens to be on the publishing machine's disk — nothing tied it to the sources beside it. Both releases therefore shipped the mesh access UI as source next to a bundle built five days earlier, and the dashboard those packages actually serve does not have the feature the release was about. Verified against the published tarball: `frontend/src/pages/MeshPage.tsx` carries the UI, `frontend/dist/assets/index-DJjuZ3t3.js` does not. No test or gate could see it — the sources are correct, and the stale bundle is not compiled from them. This release ships a bundle built from the current sources, and `prepublishOnly` now refuses to publish when the bundle is older than `frontend/src`, `index.html`, the vite config, or the frontend manifest. It checks rather than builds, so publishing does not start a vite build on whatever machine runs it.
- **The quality gates could report clean while failing**: both reporters derive their per-file view from a regex over the report body, then print "✅ No problems found" whenever that view comes back empty — without consulting the exit code the tool actually returned. Any diagnostic the regex cannot match therefore reads as an all-clear. One does not match: "Unused eslint-disable directive (no problems were reported from '<rule>')" ends in a quote and a paren rather than a trailing rule id, so a red gate printed green. That is how 3.23.1 shipped with lint exiting 1. `TOTAL_ERRORS` and `EXIT_CODE` come from ESLint and tsc themselves; when they disagree with the parser, the tool is right — so both reporters now print the raw report body and exit non-zero instead of inventing a success, and a run that prints problems can no longer also exit 0.
- **Unused lint directive**: removed the stale `react-hooks/set-state-in-effect` disable in `OpenWikiPage` — the problem it suppressed no longer occurs, which is what the gate was reporting.

## [3.23.1] — 2026-08-15

### 🐛 Bug Fixes
- **Daemon refused to start after PID reuse**: 3.23.0 fixed this for the server's lock but left the daemon's, which carried the same check — and the same bug. Found live on a developer machine, where `daemon.pid` held a PID the OS had since handed to an unrelated desktop app: the liveness test passed, and the daemon would have exited with "another daemon is already running" on every start from then on. Both locks now share one adjudicator (`core/pid-lock.mjs`) that requires the process to look like the program that wrote the lock.

## [3.23.0] — 2026-08-15

### 🚀 Features
- **Node access is mesh state**: a `mesh_node` entity now carries an `access` record — login account, port, key path, Tailscale build variant, and mesh-SSH capability. The control server can say a machine is up but not which account you reach it as, and connecting as the wrong user is refused in exactly the way an unreachable host refuses. That fact previously lived only in each operator's `~/.ssh/config`, where no other machine and no agent could read it.
- **`mesh ssh <node>`**: opens a session using the recorded access — no username, address, or key path to remember. A configured identity is pinned with `IdentitiesOnly` so a crowded agent cannot offer the wrong key first and get refused before the right one is tried.
- **`mesh access` / `mesh access import`**: show or record access, or propose it from this host's ssh config. Proposals are shown before they are applied — a wrong login written to the vault is worse than none, because it then looks authored. The config's `HostName` is deliberately never imported: it is usually a LAN address, correct only from the machine that wrote it, while the mesh address works from anywhere.
- **Mesh dashboard**: nodes list their resolved login, the detail pane shows and edits access, and a banner names any node whose login is unknown, offering the ssh-config import. Address precedence is resolved server-side so the UI cannot drift from the CLI.
- **Keychain as a master-password carrier**: `secret rekey` previously updated only file carriers (LaunchAgent plist, env file). On macOS a shell profile typically reads the password from the Keychain, which was invisible to it — so a rotation re-encrypted the store, reported success, and left every interactive shell holding the retired password. The Keychain entry is now included automatically when present (`--keychain <service>` / `--no-keychain`), with a pre-flight match check, verification, and rollback. The password is passed to `security` on **stdin, never argv**.

### 🐛 Bug Fixes
- **Route manifest drift**: two routes shipped in `08409ce` were never added to `route-manifest.json`, leaving that spec red on `main`. Extraction now lives in a shared `route-inventory.mjs` used by both the spec and a new `npm run routes:manifest` generator, so the tripwire can no longer be defeated by having no way to update it.
- **`tailscale status` timeout**: 2s in discovery and 5s in enrollment against a measured 1.2–1.7s baseline. A timeout returned nothing, the mesh read as completely empty, and every node reported missing rather than unknown — indistinguishable from never having enrolled. One shared 10s constant.
- **Tailscale CLI lookup**: resolution fell back to a bare `tailscale`, which is not on `PATH` for macOS GUI installs — the machines most likely to need it.
- **Duplicate node entities**: entities were keyed on the fully-qualified hostname, so a tailnet rename minted a second document per machine. Now keyed on the short label.
- **Legacy node documents**: a patch validates the whole resulting document, and the earliest `mesh_node` entities predate `title`/`description` becoming required — so every write to one failed validation permanently, including the access record it most needed. Missing required fields are backfilled on write.
- **Store format detection**: an encrypted store opens with a random 16-byte salt, so its first byte is `{` about once in every 256 stores (measured 17 in 5000). Five copies of a "first byte is `{` therefore plain JSON" check decided the format from that byte; `migrateSecretsToEncryptedIfNeeded` consequently reported valid ciphertext as `not-json` and told its caller the store still needed migrating. One shared check that parses instead of guessing.
- **PID lock blocked startup after PID reuse**: the server's lock only tested whether *something* was alive at the recorded PID. PIDs are recycled aggressively after a reboot — one machine's lock pointed at a system daemon, and the server exited with "another server instance is already running" on every boot thereafter. A lock is now honored only when the process also looks like this server.
- **Panel refetch on unmount**: `EmbeddingProviderPanel` could apply a response after unmount or let a slow response overwrite a newer one.
- **Stale detail pane**: the mesh page captured the selected node object, so polling could not update it — including immediately after saving an edit.

### 🧪 Testing
- New specs for mesh access resolution, the self-node entity write, the Keychain carrier and its rollback, and PID-lock adjudication.
- `supportsTailscaleSsh` took its daemon signal from the real filesystem, so its macOS cases would invert on any machine with the Homebrew formula installed; the signal is now injected, and the previously untested macOS-with-daemon case is covered.
- Removed a genuinely flaky assertion that the migrated store's first byte is not `{` — a property the format does not guarantee.

## [3.21.3] — 2026-08-08

### 🐛 Bug Fixes
- **Code Quality**: Fixed strict type checking (`@typescript-eslint/no-explicit-any`) across frontend components and specs.
- **React State Warnings**: Resolved synchronous `setState` cascading warnings inside `useEffect` by wrapping them in `setTimeout`.
- **Hoisting**: Fixed variable access initialization errors in `RulesPage`.

## [3.19.2] — 2026-07-21

### 🧪 Testing
- **`logger.mjs` test-isolation sweep**: extends 3.19.1's `webhook-handlers.spec.mjs` fix across the rest of `src/core/` — 37 spec files transitively imported `logger.mjs` without mocking it, so running the suite appended real JSON lines into the actual global brain's `logs/` directory on every run. `watchdog.spec.mjs` needed a different fix since it exercises the real `logger`/`logEvents` EventEmitter wiring — mocked `config.mjs`'s `brainDir` to a throwaway path instead of mocking `logger.mjs` itself.
- **`obsidian-sync.spec.mjs` real-write leak**: its "surfaces conflict" test mocked `node:fs` but not the bare `fs` specifier used by `task-envelope.mjs`/`vault.mjs`, so `addTask()` ran for real and wrote actual task files into `<repo>/brain/scheduler/queue/` on every run, using the test's literal fixture args. Mocked `task-envelope.mjs` directly (matching `github-sync.spec.mjs`'s existing pattern) and strengthened the test to assert the conflict task is actually queued.

## [3.19.1] — 2026-07-21

### 🐛 Bug Fixes
- **Skills page "Global" repo 404s**: viewing/editing/auditing any skill under the synthesized "Global" catalog repo (`repo-expert`, `security`, etc.) 404'd — `resolveRegisteredProject` only checked `project-registry.json`, which never contained the synthetic Global entry.
- **Rules page ignored the brain selector**: `/api/rules` always resolved via `getBothBrains()` (the server process's own `cwd()`), never the selected brain — every brain showed the same two vaults regardless of selection. Now scoped through the shared `resolveAllVaultsFromQuery`, matching memory/graph/skills.
- **Skills page brain-selector integration**: multi-brain (comma) selection collapsed the repo list to just "Global"; the enable/disable-skill checkbox compared against `'Global'` (capital) instead of the real `'global'` id so it never gated correctly; and the deploy/toggle calls passed the raw brain id (e.g. `project:foo`) straight through as a filesystem path instead of the actual registered project path.
- **Misleading search-availability warning**: "no paid web-search key" warning named services generically instead of the actual env vars (`BRAVE_SEARCH_API_KEY` / `TAVILY_API_KEY` / `EXA_API_KEY` / `SERPER_API_KEY`).
- **Network-policy audit events**: no longer written through the full SSSS kernel commit path inline (`processViaPackageKernel`/`getTotalRecallEngine` measured 30s+ per call on this vault) — queued and flushed on a deferred macrotask so it never blocks concurrent request I/O; in-memory audit log remains the network audit trail until the kernel commit path itself is fixed.
- **Duplicate server instances**: a second instance losing the `listen()` port race used to hang forever with no bound port; now fails fast via a PID lockfile + `error` handler, mirroring the daemon loop's lock pattern.
- **Skill sync**: `isRepoScopedSkill` now also scans known repos for live-but-undiscovered copies (previously only the registry-tracked ones), and stale auto-generated skill dirs (e.g. from `repo-expert-generate.mjs`) self-heal onto the canonical source even without `--force`.

### 🚀 Features
- **Provider account tracking**: new `/api/secrets/account-sync`, `/api/secrets/shared-values`, `/api/secrets/tracking-health` endpoints.

### 🧪 Testing
- Raised vitest's global `testTimeout` (5s → 20s) — several unrelated tests (scrypt-backed secrets round-trips, module-init-heavy imports) were intermittently timing out purely from CPU contention with the rest of the suite, not logic errors.
- Fixed a test-isolation bug where `recall`'s merged search read the real global vault instead of the test's isolated fixture (missing `_TR_TEST_AGENT_DIR` override — `detectProjectBrain` ignores `AGENT_DIR`).
- Fixed a broken `webhook-handlers.spec.mjs` mock (unmocked `logger.mjs` tried a real `mkdirSync` under a fake root-level `brainDir`).
- Fixed `pruning-optimization.spec.mjs` treating `writeOrUpdateConsolidatedDraft`'s return value (a memory-node slug) as a filesystem path.

## [3.19.0] — 2026-07-21

### 🐛 Bug Fixes
- **Embeddings provider order**: OpenRouter tried first (Gemini's budget is exhausted), falling back to Google/OpenAI — avoids taxing every embedding call with a slow Google timeout first.
- **Secrets config merge**: multiple `secrets.enc` stores (global root vs. the total-recall skill's own) now merge instead of the first non-empty file silently winning and hiding real values in a later store.

### 🚀 Features
- **OpenRouter embeddings**: `OPENROUTER_API_KEY` config support end-to-end as a first-class embedding provider.

## [3.18.4] — 2026-07-20

### 🐛 Bug Fixes
- **Project brain routing**: `resolveBrainDir` honors `--global` / `--project` / auto (no longer always global); `forget --project` works.
- **Remember dedup**: Word Jaccard used real `\b\w+` tokens; archive writes use gray-matter YAML.
- **Multi-brain API**: Semantic search, vault compile/status/hash, dream, field, context, export, import, dashboard, conflicts, and share honor `brain` query/header via `pathsForVault`.
- **Instructions GET**: Defined `sendTextResource`; GET/PUT share path resolution (no crash / path mismatch).
- **Daemon instructions path**: Surfaces compile from agent root (`~/.agent/INSTRUCTIONS.md`), not `brainDir`.
- **Vault file paths**: `loadNodes` attaches `_filePath`/`_filepath`; clarity stamps invalidate vault root; API strips internal paths.
- **Docs path safety**: Resolve under vault only (no traversal).
- **Forget cache**: Invalidate after delete and `--project-all` trash.
- **Self-captured titles**: Default titles from body; provenance via `self-captured` tag + `source.capture`; migration script cleans description/citations.

### 🚀 Features
- **Research web search**: Prefer SearXNG (`SEARX_URL`) with full provider fallback; research queue actually writes memory nodes.
- **Provider account tracking**: Live usage/subscription probes + shared-key detection on secrets.
- **Package auto-update API**: Returns `success` correctly for dashboard.

## [3.18.3] — 2026-07-19

### 🚀 Features
- **SearXNG research**: Prefer mesh/local SearX for research web search.
- **Secrets tracking**: Provider account sync + shared-value detection.

### 🐛 Bug Fixes
- **Research queue**: Produce real memory nodes; fail empty phases; require node_slug.
- **Webhooks**: Coalesce GitHub push deploy tasks (no deploy flood).
- **Update API**: Package auto-update reports success correctly.

## [3.18.2] — 2026-07-18

### 🐛 Bug Fixes
- **Embeddings CI**: Runtime API key resolution; sqlite-vss bare-path load + JSON-only fallback when VSS unavailable.
- **Sandbox timeout**: SIGKILL after timeout (no unshare orphan loops on Linux).
- **Skill specs**: Import skill-deploy helpers from git-tracked scaffold.
- **Route manifest**: Regenerated to 187 routes.

## [3.18.1] — 2026-07-18

### 🚀 Features
- **Package auto-update hook**: Daemon cron + boot + `total-recall update [--apply]` auto-installs `total-recall-brain@latest` into every project-registry / `TR_SYNC_REPOS` root that already depends on the package. Opt-out: `TR_AUTO_UPDATE_PACKAGE=0`. Source monorepos are skipped (git, not npm into self). APIs: `GET/POST /api/update/check|run` report multi-project status.

## [3.18.0] — 2026-07-18

### 🚀 Features
- **Mesh device entities**: `mesh_node` entity variables (role, labels, capabilities, notes, interfaces, I/O profile); live Tailscale/LAN merge without hardcoding fleet names.
- **LAN discovery & register**: Interface kind classification, ARP/neighbor LAN scan, TR `/health` probe, `POST /api/mesh/lan/register` for TR-reachable peers.
- **Mesh latency UX**: From-this-node latency matrix + RTT sparklines; `GET /api/mesh/latency` through the fetch gate.
- **Durable election history**: SSSS `mesh_election` events on isolated workspace `mesh-election` (avoids scanning huge default.jsonl); dashboard loads history.
- **Webhook re-deliver**: `POST /api/webhooks/events/:id/redeliver` + Webhooks UI button; webhook events isolated to workspace `webhooks`.
- **Network gate indicator**: Sidebar green/amber/red from `/health` `fetch_gate` stats; Network page live path.
- **Mesh Auto-Bind**: Server binds mesh IP plus loopback when enrolled (`src/core/network-bind.mjs`).
- **Mesh Auth & VFS Documents**: `mesh-auth` and `vfs-documents` SSSS primitives with specs.
- **minIntervalMs gate**: Per-domain minimum interval on throttled-fetch; policy parity + knobs.
- **Deterministic leader election**: Lowest mesh IP; `FAILOVER_BOUND_MS` documented; lease redesign cleaned up.
- **Cline connect surface**: CLI connect/import/protect for Cline rules.
- **Auto-pull frontend rebuild**: Cloud `auto-pull.sh` runs vite build after pull so gitignored `frontend/dist` stays current.

### 🐛 Bug Fixes
- **`/health` fetch_gate**: Gate stats exposed on public health (not only `/api/health`).
- **Secrets migrate**: Boot re-encrypts plain-JSON `secrets.enc` when `TR_SECRETS_PASSWORD` is set; project `.agent` and brainDir both migrated.
- **Publish secrets**: `publish.mjs` loads `npm_token` via AES secrets-store (no plain JSON requirement).
- **Site-wide 401 (auth catch-22)**: Scoped headscale auth so login/static are not gated by pathless middleware.
- **Mesh HTTPS exemption**: Mesh CGNAT/Tailscale sockets exempt from HTTPS redirect (WireGuard already encrypts).
- **Damaged lockfile**: Regenerated `package-lock.json` for clean installs.

### 📦 Publishing
- Published to npm as `total-recall-brain@3.18.0`.

## [3.17.0] — 2026-07-16

### 🚀 Features
- **Headscale Mesh Integration**: UI and backend primitives to provision Total Recall into a Headscale WireGuard mesh.
- **Webhooks & Network Policies**: Webhooks UI and default firewall policies for outbound agent fetch.
- **Network Safety**: Centralized `secrets-store` and `throttled-fetch` for rate-limited cross-node communication.

### 🐛 Bug Fixes
- **Skill Sync Fix**: `skill sync` no longer pollutes `.agent` with global `.claude` / `.agents` fallback directories.

## [3.15.0] — 2026-07-15

### ✨ Features
- **Surface Compilation Fixes**: Stripped redundant memory prefixes without triggering duplication bugs, enforced importance-based filtering to preserve token budget, elevated rule instructions to the top of surfaces, and improved deductive similarity algorithms to prevent accidental archival of valid rules.
- **Rules Dashboard UI**: Created a complete Rules Page UI allowing real-time viewing and management of invariants, preferences, and corrections from the web interface.
- **TR Stabilization**: Conducted comprehensive cross-repository skill contamination cleanup across linked projects. Completed backend route and API decomposition to eliminate bloated monolithic routers, migrated to decoupled brain layers, and established a Tamper-Proof Push Gate.
- **Skills Management Upgrade**: Delivered a new Skills system enabling global template installations with automatic repo-level adaptation, secure `.trash` retention for removed skills, and interactive UI rule rendering. Added agent-driven `skills.sh` registry integration for native package discovery.
- **Fast Recall**: Introduced a high-speed substring-matching `fast-recall` subsystem to provide <200ms searches for memory nodes without triggering full semantic evaluations.
- **100% Test Coverage**: Resolved all underlying Vitest timeouts and integration race conditions. Achieved and verified 100% passing tests for both the full Backend and Frontend Vitest suites.

### 📦 Publishing
- Published to npm as `total-recall-brain@3.15.0`.

## [3.14.8] — 2026-07-14

### ✨ Features
- **Mobile PWA Integration**: Added `MobilePairing` component securely embedding connection QR Code within Settings.

### 🐛 Bug Fixes
- **Test Stability**: Fixed UI test flakiness in `ChatPage.spec.tsx` (mocking issue) and `InstructionsPage.spec.tsx` (timing race condition) related to async data fetching and state updates.

### 📦 Publishing
- Published to npm as `total-recall-brain@3.14.8`.

## [3.14.1] — 2026-07-13

### 🐛 Bug Fixes
- **Route Manifest Sync**: Added the newly created `/api/skills/toggle` and `/api/skills/audit` routes to the Express route manifest to satisfy inventory tests.

### 📦 Publishing
- Published to npm as `total-recall-brain@3.14.1`.

## [3.14.0] — 2026-07-13

### ✨ Features
- **Repo-Scoping Skill Controls**: Added UI toggles to the Skills Manager allowing users to copy global skills into specific repository `.agent/skills/` directories.
- **AI Skill Auditor**: Replaced static regex-based skill improvement suggestions with an intelligent LLM-driven `POST /api/skills/audit` endpoint that uses the local runtime to identify outdated or problematic skill instructions.

### 📦 Publishing
- Published to npm as `total-recall-brain@3.14.0`.

## [3.13.0] — 2026-07-06

### ✨ Features
- **OpenWiki Skill Integration**: Updated `total-recall` and `repo-expert` skill documentation to include native integration commands for initializing and ingesting OpenWiki (`npx -y openwiki --init` and `npx total-recall ingest openwiki <path>`).
- **Advanced Skill Lifecycle & P2P Network Docs**: Documented Total Recall's new advanced skill capabilities within `tr-skill` SKILL.md, detailing Skill Lifecycle/Versioning, Auto-Improvement loops, and the upcoming P2P Skills Network.

### 📦 Publishing
- Published to npm as `total-recall-brain@3.13.0`.

## [3.12.0] — 2026-07-05

### ✨ Features
- **Interactive Scaffolding Prompts**: Updated the `total-recall init` CLI wizard to prompt users to optionally initialize OpenWiki for auto-documentation and import OKF knowledge bundles directly during the bootstrap process.

### 📦 Publishing
- Published to npm as `total-recall-brain@3.12.0`.

## [3.11.0] — 2026-07-04

### ✨ Features
- **LangChain OpenWiki Integration**: Added \`total-recall ingest openwiki <path>\` command to automatically ingest LangChain's auto-generated architectural OpenWiki directories into Total Recall's semantic knowledge graph.

### 📦 Publishing
- Published to npm as \`total-recall-brain@3.11.0\`.

## [3.10.0] — 2026-07-01

### ✨ Features
- **Namespaced Total Recall sub-skills**: Renamed bundled nested skills to `tr-cli-agents`, `tr-research`, `tr-skill`, and `tr-ssss` so packaged Total Recall skills no longer collide with user-authored generic slash commands.
- **Scope-aware skill projection**: Added project/global skill projection helpers and `init` wiring so repo skills are exposed only to the IDE skill surfaces that are actually in use.
- **SSSS delete envelope and schema expansion**: Added delete-envelope validation/auditing and the `email_account` primitive schema.
- **Research runtime refinements**: Hardened research planning/synthesis prompts, stripped scratchpad output from stored reports, and marked empty acquisition runs as failed instead of silently advancing.

### 🐛 Bug Fixes
- **Packaged skill CLI helpers resolve correctly**: `total-recall skill` and `/api/skills/*` now load helper scripts from the active brain first, then fall back to the shipped scaffold, preventing dev-only `.agent` path failures after npm install.
- **Skill manager helpers are self-contained**: Restored missing `searchAndSort`, scanner `runScan`, and safe install wrapper behavior in the `tr-skill` bundle.
- **Runtime config compatibility**: Agent registry lookup now checks both namespaced and legacy `cli-agents` paths.
- **Dependency audit cleanup**: Updated transitive lockfile entries to clear npm advisories for `form-data`, `js-yaml`, and `vite`.

### 📦 Publishing
- Published to npm as `total-recall-brain@3.10.0`.

## [3.9.0] — 2026-06-18

### ✨ Features
- **`connect` projects repo skills as native slash commands** across IDEs via the open Agent Skills standard. Every `.agent/skills/<name>/SKILL.md` is symlinked into the connected client's Agent-Skills directory so it becomes a `/<name>` slash command:
  - **Claude Code** → `<project>/.claude/skills/` (project-scoped)
  - **Antigravity CLI** → `<project>/.agents/skills/` (project-scoped; replaces the deprecated Gemini CLI `~/.gemini/commands` location)
  - **Codex** → `~/.codex/skills/` (global — Codex has no project-local skills dir)
- **Self-healing skill symlinks**: a broken or stale skill link (e.g. after the source repo moves) is refreshed automatically on `connect`, without requiring `--force`.

### 🐛 Bug Fixes
- **Nested symlink projections no longer dangle**: `connect` targets like Antigravity's `.agents/rules/AGENTS.md` now create their parent directory and point the symlink at `INSTRUCTIONS.md` using a path relative to the link's own directory, instead of a hardcoded `INSTRUCTIONS.md` that resolved incorrectly from a nested folder.

### 📦 Publishing
- Published to npm as `total-recall-brain@3.9.0`.

## [3.8.1] — 2026-06-18

### ✨ Features
- **Unbreakable Invariant Enforcements**: Surface compiler now wraps invariant and correction injections in aggressive system prompt override boundaries (`# 🔴 ABSOLUTE SYSTEM OVERRIDE 🔴`) to structurally protect memory rules from ephemeral IDE prompt interference.
- **Native Memory Deduplication**: CLI `remember` automatically scans for existing nodes in the category and gracefully archives duplicates based on >80% textual Jaccard similarity or identical titles, preventing context saturation from repeated corrections.

### 📦 Publishing
- Published to npm as `total-recall-brain@3.8.1`.

## [3.8.0] — 2026-06-18
### ✨ Features
- **OKF-Aligned Surface Compilation Quality** (inspired by OKF enrichment agent patterns):
  - **Modality Markers**: Compiled shims now prefix every rule with `[MUST]`, `[MUST NOT]`, `[SHOULD]`, `[CORRECTION]`, or `[PREF]` — giving agents instant priority signal instead of treating all rules identically.
  - **Title/Body Deduplication**: Auto-generated "Self-captured memory:" titles that echo the body are now detected and eliminated, preventing doubled text in compiled output.
  - **Sentence-Boundary Truncation**: Long rules are now truncated at the nearest sentence boundary instead of mid-word, producing cleaner summaries.
  - **Content Deduplication**: Rules with identical body text are automatically deduplicated during compilation, keeping the higher-importance node.
  - **Compact CLI Reference**: Replaced the 73-line CLI reference manual with an 8-line Quick Reference block (OKF §6 progressive disclosure), moving rules from line 79 to line 15 of compiled shims.

### 🐛 Bug Fixes
- **Force Flag Propagation**: The `force` parameter is now threaded through the entire compilation pipeline (`compileSurface` → `compilePointers` → `writeShim` → `buildRulesBlock` → `compactNode`). Previously, forced recompilation skipped the vault-hash check but still served stale compaction cache entries. Cache writes use OKF augmentation pattern: reloads full cache before writing to preserve other nodes' entries.

### 📦 Publishing
- Published to npm as `total-recall-brain@3.8.0`.

## [3.7.0] — 2026-06-18

### ✨ Features
- **Open Knowledge Format (OKF v0.1 Draft) Integration**:
  - Implemented bidirectional schema mappings, allowing GCP/git-based knowledge catalogs to sync with the SSSS v2 memory vault.
  - Added `total-recall ingest okf <path>` to recursively import OKF bundles with custom override parameters, conflict strategies, and automated background recompilation.
  - Added `total-recall export <path> --okf` to export SSSS memories as OKF-compliant bundles with directory partitions, `index.md` relative links compilation, and `log.md` chronologically populated audit logs.
  - Added `total-recall lint --okf` to audit memory nodes for OKF metadata parameters, supporting `--strict` error conversion.
  - Enhanced graph indexing by expanding relative Markdown links extraction (`[text](./target.md)`).
  - Created a dedicated `okf` skill package detailing format specifications, helper script wrappers, validation assertions, and delegation prompts.

### 📦 Publishing
- Published to npm as `total-recall-brain@3.7.0`.

## [3.6.10] — 2026-06-17

### 🐛 Bug Fixes
- **Shim Injection Target Fix**: Fixed a bug in `surface.mjs` where `compilePointers` mapped Gemini and Antigravity clients to empty arrays, causing them to be silently skipped during surface injection. They now properly map to `GEMINI.md` and `AGENTS.md`. Additionally, `compileSurface` now correctly tracks and reports the exact number of updated shims to the CLI.

## [3.6.9] — 2026-06-13

### ✨ Features
- **SSSS Improvements Epic**: Completed and archived the full SSSS Improvements project — secure memory validation with schema v2 conditional requirements (`TotalRecallMemoryValidator`), feedback privacy scopes to prevent workspace data leaking into system cache, and optimizer promotion pipeline (`workspace` → `system_candidate` → `system_promoted`) with strict provenance stripping and PII redaction.

### 🐛 Bug Fixes
- **Context Bloat (Definitive Fix)**: Completely removed the fallback shim generation loop in `surface.mjs`. When `clients.json` is missing, only the canonical `INSTRUCTIONS.md` is now written. Client-specific shims (`.cursorrules`, `.clauderules`, `AGENTS.md`, etc.) are exclusively generated via `npx total-recall connect`. This supersedes the partial fixes in v3.6.7 and v3.6.8.

### 📦 Publishing
- Published to npm as `total-recall-brain@3.6.9`.

## [3.6.8] — 2026-06-11

### 🐛 Bug Fixes
- **Restored IDE Support**: Restored out-of-the-box IDE support without triggering context bloat by generating hidden dotfile shims (e.g. `.clauderules`, `.codexrules`) by default instead of `.md` files that are eagerly globbed by Antigravity and Gemini.

## [3.6.7] — 2026-06-11

### 🐛 Bug Fixes
- **Context Bloat Reduction**: Patched a fallback loop in the `surface.mjs` compiler that was indiscriminately writing full copies of active vault directives to multiple IDE shim files, consuming 80KB+ of context. Now, only the canonical `INSTRUCTIONS.md` is generated by default unless IDEs are explicitly registered via `.agent/config/clients.json`.
- **Symlink Preservation**: Added protection in `writeShim` to preserve existing symbolic links rather than unlinking and hard-copying them, preventing further rule duplication.

### 📦 Publishing
- Published to npm as `total-recall-brain@3.6.7`.

## [3.6.6] — 2026-06-09

### 🐛 Bug Fixes
- **Extension Side Panel Flow**: Removed `default_popup` from `manifest.json` and added dynamic `sidePanel.setPanelBehavior` routing so clicking the extension icon organically opens the side panel.
- **Unauthenticated Errors**: The extension content script now inspects API failure payloads and explicitly renders a visible `❌ Auth Error - Check PAT` toast rather than failing silently if `total-recall` requests return a 403.
- **Research Queue Slugs**: Repaired the dynamic task generation lifecycle in `scheduler.mjs` and `daemon-loop.mjs` to properly propagate and respect `node_slug`, preventing human-readable topic strings from corrupting the factual document slugs.
- **Completed Scheduler Tasks**: `GET /api/tasks` now cleanly filters out completed tasks by default. Added a new `DELETE /api/tasks/cleanup` endpoint to easily garbage-collect execution piles.

### 📦 Publishing
- Published to npm as `total-recall-brain@3.6.6`.

## [3.6.5] — 2026-06-05

### 🐛 Bug Fixes
- **BrainSelector UX**: Fixed brain selection buttons failing to trigger correctly by replacing invalid HTML nested inputs with valid wrapper `<div>`s, properly isolating checkbox toggles from single-select actions, and ensuring the dropdown closes dynamically on selection.

### 📦 Publishing
- Published to npm as `total-recall-brain@3.6.5`.

## [3.6.4] — 2026-06-02
### ✨ Features
- **CLI Agent Diagnostics Panel**: Replaced the deprecated mock model-pulling widget on the Deployments page with a functional diagnostics panel. It connects to the new `POST /api/diagnostics/agents` endpoint, runs `upgrade --agents` in the background, and outputs live CLI results.
- **Clean Collaboration Labels**: Cleaned up the simulated sandbox styling terminology in the CollabPage views, renaming it to clear real-world descriptors like "Connect URL" and "Active browse context URL".

### 📦 Publishing
- Published to npm as `total-recall-brain@3.6.4`.

## [3.6.3] — 2026-06-02

### ✨ Features
- **Real Browser-Level Collaboration**: Integrated group sharing of webpage annotations, live user presence counting, and real-time site-scoped messaging directly into the Chrome Extension side panel (replacing the simulated sandbox).
- **Check for Updates Button**: Added a manual "Check for Updates" button to the System Health Page to check registry versions on demand.

### 📦 Publishing
- Published to npm as `total-recall-brain@3.6.3`.

## [3.6.2] — 2026-06-02

### ⚡ Performance & UX
- **Optimized Claude Code Completions in UI**: Added `--setting-sources local` and `--tools ""` to the default and compiled `claude` agent flags, bypassing the loading of the user's 30 global plugins and disabling local directory/command scanning, speeding up UI responses significantly.

### 📦 Publishing
- Published to npm as `total-recall-brain@3.6.2`.

## [3.6.1] — 2026-06-02

### 🐛 Bug Fixes
- **CLI Agent Key Isolation**: Patched runtime spawning logic to delete `GOOGLE_API_KEY` for `antigravity` and `gemini` agent commands, preventing API key validation errors when both keys are loaded.
- **Codex Git Trust Flags**: Added `--skip-git-repo-check` to the default `codex` flags to prevent execution failures in untrusted git directories.

### 📦 Publishing
- Published to npm as `total-recall-brain@3.6.1`.

## [3.6.0] — 2026-06-02

### ✨ Features
- **Collaborative Workspaces & Teams Platform**: Integrated user auth, invite-code groups, URL note-pinning, and simulation sandbox in the visual dashboard.
- **WebSocket Synchronization Channel**: Built real-time message broadcasting and presence indicators over secure WebSocket links `/collab-ws`.
- **Dedicated Markdown Help Document Viewer**: Added HelpPage.tsx dynamically reading guides (CLI, SSSS spec, System Architecture, Collaboration) from the backend API.
- **Glassmorphic Graph Overlay Chat**: Elevated Chat workspace with interactive, translucent glass backdrop overlays rendering on top of the background 3D Sovereign Graph.

### 📦 Publishing
- Published to npm as `total-recall-brain@3.6.0`.

## [3.5.0] — 2026-06-02

### ✨ Features
- **Core Self-Update System**: Integrated `/api/update/check` and `/api/update/run` endpoints into the REST router to query the npm registry for updates, pull the latest git code, install dependencies, and reboot the system kernel.
- **Health Check Update Alerts & Dynamic UI**: Modified the frontend Health Page to dynamically fetch update availability, display an animated update banner, prompt for confirmation, and run the self-update sequence.
- **Progress Overlay & Resilient Polling Recovery**: Built an updating spinner overlay with blurred glassmorphic backdrops and programmed auto-polling to restore the tab state once the server restarts.

### 📦 Publishing
- Published to npm as `total-recall-brain@3.5.0`.

## [3.4.0] — 2026-06-02

### ✨ Features
- **Hybrid Semantic/Lexical Search (RRF)**: Merged cosine-similarity vector search and keyword matching density (TF-IDF approximation) using Reciprocal Rank Fusion (RRF), improving recall accuracy across exact code identifiers, symbol names, and intent.
- **Hierarchical Parent-Child Search**: Documents and rules are chunked and embedded individually under the parent slug's index. The pluggable search engine compares query embeddings against both parent and children vectors, matching on maximum similarity.
- **Pluggable Vector Store Interface**: Extracted vector index storage and scanning loops into a modular `VectorStore` class (`src/core/vector-store.mjs`), enabling seamless drop-in integrations of native engines (SQLite-VSS, HNSWLib) while preserving database-free flat-file VFS.
- **Instruction Compaction**: Implemented a smart heuristic rule compactor that limits rules in prompt shims to 180 characters (merging title and first body sentence, eliminating redundancies). Added cache-backed LLM compiler options enabled via `TR_LLM_COMPACT=true`.
- **Category Partitioning**: Kept prompt shims lightweight by reserving active injection shims strictly for high-priority `invariants`, `preferences`, and `anti-patterns`, while keeping `facts`, `concepts`, and `decisions` strictly search-only (recall mode).
- **Asynchronous Compile Backgrounding**: Spawns detached, unreferenced compiler subshells (`process.argv[0] compile`) during CLI remembers/forgets, preventing write latency blocking for the developer.

### 📦 Publishing
- Published to npm as `total-recall-brain@3.4.0`.

## [3.3.0] — 2026-05-30

### ✨ Features
- **Permanent Chrome Extension Card**: Added a permanent, visually premium Chrome Extension Card to the Integrations page with a direct dynamic zip download button (`/api/extension/download`).
- **Defensive JavaScript Hardening**: Hardened popup and sidepanel quick-action buttons to query tabs defensively, preventing API errors on invalid webpage tabs (like system pages).

### 🐛 Bug Fixes & Refinement
- **Chrome Extension Tabs Permission**: Added the `"tabs"` permission to MV3 `manifest.json`, granting the extension direct access to active tab URLs/titles for seamless "Remember Page" and "Research Page" capabilities.

### 📦 Publishing
- Published to npm as `total-recall-brain@3.3.0`.

## [3.2.3] — 2026-05-29

### ✨ Features
- **Chrome Extension Side Panel Redesign**: Overhauled the side panel layout with a modern tab navigation system (`Memories`, `Chat`, `Research`, `Settings`).
- **Context-Aware Web Grounding**: Integrated real-time grounding inside the Extension Chat, automatically retrieving page text selections or inner DOM body text to enrich prompt completions.
- **Interactive UI Feedback**: Added smooth `:active` scale transitions and asynchronous click-loading states (`⏳ Remembering...` / `⏳ Researching...` / `⏳ Saving...`) in both the side panel and popup extension views.
- **Sovereign Settings Shortcuts**: Added direct controls inside the settings tab for selecting active project brain layers, fast domain blocklisting, and manual index recompilation.

### 📦 Publishing
- Published to npm as `total-recall-brain@3.2.3`.

## [3.2.0] — 2026-05-29

### ✨ Features
- **Chrome Extension Download from Dashboard**: New `GET /api/extension/download` endpoint streams the extension directory as a `.zip`. Dismissible banner on the Chat home page prompts install when extension is available but not yet connected.
- **Extension Connection Detection**: `GET /api/extension/status` returns `{ available, connected }`. The share endpoint writes a `.extension-connected` marker when the extension first phones home.
- **Settings Extension Card**: Permanent download card with installation instructions in the Settings page.

### 📦 Publishing
- Published to npm as `total-recall-brain@3.2.0`.

## [3.1.2] — 2026-05-29

### 🐛 Bug Fixes & Refinement
- **BrainSelector UI Selection:** Refactored sidebar dropdown clicks; clicking a row switches the active context to that single brain (single-select), while checking the checkbox toggles multiple layers (multi-select).
- **Non-Intrusive Test Isolation:** Patched `src/core/research-queue.mjs` and `fact-seeker.spec.mjs` to dynamically bind queue directory writes relative to `AGENT_DIR` during test runs, preventing tests from polluting the active live research queue.

## [3.1.1] — 2026-05-29

### 🧠 Brain Architecture Overhaul
- **Decoupled Brain Layers**: Removed blind global-to-project merge from `compileSurface()`. Global and project brains are now fully independent vaults.
- **Client-Aware Surface Compiler**: `compilePointers()` reads `config/clients.json` and only writes shim files for connected IDE clients (backward compatible — writes all if no config).
- **Temporal Rules Engine**: New `expires_at` schema field, `--expires <duration>` CLI flag (e.g. `7d`, `2w`), and auto-archive of expired rules during compilation.
- **Brain-Scoped API Routes**: All `/api/memory` endpoints and chat completions accept `?brain=<id>` query param or `brainId` body field. Defaults to global brain.
- **Thread-Brain Binding**: Chat threads now carry `brainId` — switching threads auto-switches the active brain context in the dashboard.
- **Environment-Aware Surfaces**: `buildRulesBlock()` accepts `{ consumer }` option; API consumers get a minimal header instead of full CLI quickstart docs.

### 🔌 Chrome Extension (MV3)
- **Context Menus**: Right-click "Send to Brain", "Remember This" (selected text), "Research This"
- **Side Panel**: Semantic memory search, quick actions (Remember/Research/Quick Note), live research feed
- **Popup**: Quick note, URL share (auto-filled), passive tracking toggle, connection status
- **Content Script**: Shadow DOM floating pill showing related memory count per page
- **Options Page**: Brain URL, PAT token, domain blocklist, capture granularity settings

### 📥 Ingestion Pipeline
- **Share-to-Brain API**: `POST /api/share` endpoint with auto-routing heuristic (URL → research, text → remember) + `npx total-recall share` CLI command
- **Google Takeout Parser**: `npx total-recall ingest google-takeout <path>` with parsers for Search History, Chrome Bookmarks, Google Keep, YouTube History. Supports `--dry-run`, `--types`, `--max-age`.
- **SSSS Schema Extensions**: Added `x_location`, `x_media_refs`, `x_browser_context` optional fields
- **Open Source Whitelist**: `quick-capture.mjs` now accepts any valid kebab-case source (not just `slack`/`discord`)

### 🔬 Research UI Enhancements
- **Lifecycle Controls**: Pause, Resume, Re-run, Steer, Conclude, Cancel buttons on research items
- **Steer Modal**: Direct research with custom direction notes
- **Expand/Collapse Reports**: Gradient fade at 500px with toggle (replaces fixed 350px cap)
- **Rich Citation Cards**: Favicons, domain names, "Research deeper" button
- **URL Detection in Chat**: Auto-detects URLs in chat input, shows [🔬 Research] [📌 Remember] action bar

### 🐛 Bug Fixes
- **CLI agent spawning environment**: Fixed environment variable propagation inside `spawnSync` when spawning local CLI agents headlessly by injecting config-loaded API keys (such as `GOOGLE_API_KEY`, `TAVILY_API_KEY`, etc.) directly from `secrets.enc` into the spawned environment.
- **POST /api/share syntax error**: Made the Express route handler callback `async` to resolve dynamic import syntax errors.
- **Route Manifest Validation**: Added `GET /api/extension/status` to `route-manifest.json` to align with the live API routes and pass testing.
- **BrainSelector**: Fixed checkbox `readOnly`/`onClick` swallowing clicks, removed deselect guard, added empty state
- **localStorage Persistence**: `activeBrainId` survives page reload
- **Route Manifest**: Updated for new `/api/share` endpoint

### 📊 Testing
- **335 tests** across 45 test files — all passing
- 0 TypeScript errors, 0 lint issues


## [1.0.0] — 2026-05-01

### 🎉 Initial Release

Total Recall is a local-only, Markdown-first cognitive memory system for AI coding agents.

### Core Engine
- **4-Layer Memory Architecture**: Episode Archive → Search Index (FTS5) → Knowledge Graph (Zettelkasten wiki) → Behavioral Surface
- **Signal Score Ranking**: `intensity × (access+1)^0.5 × max(0.1, 0.5^(days/half_life))` with type-specific decay rates
- **Behavioral Surface Compiler**: Auto-generates curated rules from wiki nodes, injected into system prompt
- **Behavioral Steering**: `total-recall steer --type always|never|correct "directive"` for immediate behavior changes
- **Dream Daemon**: Consolidation cycle (NREM/REM/decay/prune) for memory maintenance
- **FTS5 Full-Text Search**: Sub-50ms search across all memory tiers (BM25 ranked)
- **Episode Archive**: Structured session logs with YAML frontmatter, organized by date

### Co-Processor
- **Real-time Background Daemon**: Watches conversations and runs 5 parallel analysis checks
- **Steering Detection**: Identifies "always", "never", "correct" directives
- **Sentiment Analysis**: Detects user mood shifts (praise, frustration)
- **Relevance Check**: Surfaces related memories via FTS5
- **Contradiction Detection**: Flags statements conflicting with wiki knowledge
- **System 2 Researcher**: Background web-backed fact-checking of uncertain claims

### IDE Support (Phase 11-14)
- **IDE Watchers**: Antigravity, Claude Code, Cursor, Aider, Windsurf, Generic
- **CLI Adapters**: Gemini, Claude, Codex, Aider, Copilot (+ any CLI agent)
- **`total-recall sync-prompts`**: Auto-detects IDEs and writes surface to native formats
  - Cursor: `.cursor/rules/total-recall.mdc` (MDC format)
  - Windsurf: `.windsurf/rules/total-recall.md`
  - Roo Code: `.roo/rules/total-recall.md`
  - Continue: `.continue/rules/total-recall.md`
  - INSTRUCTIONS.md / CLAUDE.md: Section injection with symlink detection
- **Multi-file config**: `systemPromptFiles` array for simultaneous injection

### Multi-Agent Pipeline
- **3-Agent Extraction**: Archivist (Gemini Flash), Synthesizer (Claude), Fact-Checker (Codex)
- **CLI Agent Adapters**: Override any role with `agents.default` in config
- **Non-blocking dispatch**: Pipeline runs as background fire-and-forget

### Notifications (Phase C4)
- **Multi-channel**: macOS native, Slack, Discord, Email
- **Directory-based queue**: `~/.total-recall/notifications/`
- **CLI**: `total-recall notify "title" "message"`

### Security (Phase 18)
- **Zero shell injection**: All CLI dispatches use `spawn()` with argument arrays
- **AES-256-GCM**: Encrypted config sharing (PBKDF2 600K iterations, SHA-512)
- **File permissions**: `~/.total-recall/` at `0o700`, `.env` at `0o600`
- **Secrets management**: `.env`, `*.key`, `*.pem` in `.gitignore`
- **Minimum password**: 8 characters for encrypted config bundles

### Concurrent Handoff (Phase 17)
- **HANDOFF.md-first**: Self-sufficient handoff written as Step 1 of /switch
- **Resilient boot**: /start uses priority cascade `START.md → HANDOFF.md → raw files`
- **Zero blocking**: Incoming agent can start immediately without waiting for outgoing

### Documentation
- **README**: IDE compatibility matrix, "Choose Your IDE" quick start
- **Per-IDE Guides**: Antigravity, Claude Code, Cursor, Windsurf, Aider, Generic
- **Architecture Guide**: Adapter patterns, surface sync system, concurrent handoff model
- **Prompt Templates**: Archivist, Synthesizer, Fact-Checker templates in `templates/prompts/`

### Testing
- **73 tests** across 29 suites covering: utils, ranking, wiki, episodes, dream, FTS5, crypto, watchers, notifications, lint
