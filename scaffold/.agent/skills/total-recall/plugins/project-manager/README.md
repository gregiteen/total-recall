# Project Manager

Project Manager is the sanctioned front door for project work. A caller hands it an objective; Project Manager resolves the owning project, submits **one** brief to the Metaharness orchestrator, records the orchestration job ID, and tracks that job to the real final step — the changes deployed and the documentation updated. It never calls route, dispatch, resume or fork itself, and it never starts a second dispatcher.

```
job → project manager → orchestrator → tracked until deployed + docs updated
```

## Run the portfolio

```sh
total-recall project-manager status --json
total-recall project-manager plan
total-recall project-manager run --execute
total-recall project-manager run --repo <repo> --project <name> --objective "<what to achieve>" --execute
```

Use `--repo` and `--project` to narrow the scope. `--objective` submits one operator objective for the one project it resolves and keeps tracking that submission; it never fans out to a second brief. Add `--once` for one reconciliation pass. Restarting the command resumes from the saved Metaharness job IDs and recovers an interrupted launch by its recorded tracking title. Outstanding blockers produce a nonzero foreground exit. The status command includes each blocker. If several historical parents still hold a project, status shows the first outstanding receipt and lists the other active attempts in JSON.

For a single operator objective PM sends `--direct` to Metaharness, skipping the planner while keeping the full gate and review. Add `--max-tokens N` to the PM run to share an allowance across attempts and review. Use a positive integer with `--objective` and `--execute`. Campaigns do not accept this flag. Without it, PM sets no cap. A provider event may exceed the remaining amount before the harness sees usage. Unknown usage stops the next attempt.

## Closure

A submission is complete only when **all** of these hold:

1. **Orchestrator** — the terminal result is `ok` and `executed`.
2. **Gate** — the configured full gate (`--gate --tier full`) passed, with its evidence recorded.
3. **Landing** — review completed and the landing is authorized and completed on the default branch.
4. **Docs** — the owning project's AUDIT, PRD, ARCHITECTURE, DEVELOPMENT_PLAN and PROJECT_TRACKER (including the Action Log) were updated after the submission was claimed and record a verified outcome.
5. **Deploy** — for deployment work, deployment evidence, or an explicit authorized hold.

Anything short of that reports the first unmet item as a specific non-terminal status with its reason: `awaiting-orchestration`, `gate-pending`, `awaiting-landing`, `held-for-authorization`, `docs-pending`, `awaiting-deploy`. A submission that never reaches a terminal receipt reports `failed`, `cancelled`, `waiting` or `awaiting-orchestration` — never `complete`. A job whose durable record vanished reports `lost`, keeps its claim, and is never reported as complete or silently dropped.

The verdict for each item is in the JSON `closure` field (`state`, `terminal`, `reason`, `checks[]`), and `totals.pendingClosure` counts submissions that are still open. `complete` is false while any closure item is open, even when every project document is filed as completed.

### Recording the deployment decision

The owning project documents must state the deployment decision on its own line, in the tracker, development plan, PRD, architecture or audit:

```md
Deploy: required
Deploy: none
Deploy: authorized hold — awaiting the release window
```

Without one of those, a submission that has passed the gate and landed stays `awaiting-deploy`. A hold is reported as `held-for-authorization`; it satisfies the deploy item without pretending the deployment happened.

Select the coordinator that has the registered checkouts and runs the Total Recall daemon. Place the plugin task there with `total-recall automations place project-manager --node <recorded-hostname> --task reconcile`. Run `run --execute`, `reconcile`, and `stop` on that node. Without a campaign the scheduler only reconciles existing job receipts. To arm automatic dispatch, invoke `run --execute --background` on the coordinator. `stop` pauses automatic dispatch and leaves in-flight jobs under Metaharness control.

Each new submission first claims the project in the coordinator's SSSS portfolio ledger. An active project holds its repository across registered aliases. A scoped run checks receipts for those repositories, including sibling projects that hold a repository. Quota recovery, review, and an unresolved launch receipt keep that claim even after `stop` or `--retry-blocked`. Use the original job ID with `total-recall meta-harness watch <job-id> --json` to follow its outcome. When a launch has no confirmed job ID, the ledger retains its correlation title for later reconciliation.

For rollout, retire other Project Manager writers and preserve the existing portfolio ledger and Metaharness parent receipts on the selected node. The atomic claim applies to commands sharing that coordinator's local SSSS document. Keep one placement across the mesh. Before transferring authority, stop the campaign, quiesce the old writer, and account for its outstanding parent receipts and launch marks on the destination.

Project Manager honors paused work and keeps archived work closed. The CLI and Home distinguish verification gaps, missing scope, cancellations, holds, waiting receipts and every open closure item. JSON consumers can use `statusCounts`, project `status` and `statusLabel`, the project `closure` checklist, and the separate `jobCounts`, `job` and `execution` fields. The existing `state` and `totals` fields retain their routing meanings. A completed project still requires the full five-file suite, a completed audit, checked tasks including verification, and a recorded verification result in the completed folder — and completion is reported only when the latest submission's closure also holds.

When Metaharness is disabled, Project Manager preserves existing claims and declines new work. The next scheduled pass can read those receipts when the dependency is enabled again.

## Sharing

Offer it to your other Total Recall nodes over the mesh:

```bash
npx total-recall plugin share project-manager
```

Peers install it with `npx total-recall plugin install peer:<this-node>/project-manager`.

## Features

- **Identifier**: `project-manager`
- **Version**: 0.2.3
- **Use case**: project management
- **CLI Command**: `npx total-recall project-manager`

## Using this from an agent

Hand Project Manager the objective: `run --repo <repo> --project <name> --objective "<what to achieve>" --execute`. Do not call `meta-harness orchestrate` directly for project work, and do not pick a harness or a model. Use `plan` to read the pending work before an authorized submission. Check `status` for job IDs, the current tracker state, the open closure items, and the reason a submission has not closed. Project Manager resolves the project, submits one brief, records the orchestration job ID and tracks it to deployed-and-documented closure. Project Manager uses the shared Total Recall registry, Auth-backed host UI, and Metaharness job records.

## Authoring generative UI

Keep a bespoke `DESIGN.md` at the plugin root. Describe the palette, typography, layout, interaction and accessibility. Work with the user on the design and assets. Package this file and the authored blocks with the plugin.

Author one SSSS Markdown document per reusable block at `ui/chunks/<id>.md`. Use `type: ui-chunk:chunk`, the manifest ID as `plugin`, the filename stem as `id`, a `title`, `description`, ISO `timestamp`, meaningful `intents` and supported `surfaces` from `page`, `left`, `right` and `bottom`. Optionally list supported `sizes` from `glance`, `compact`, `regular` and `wide`. The default is `regular`. Use raw HTML for the body.

Declare the native workspace entry in `ui.home` and its design in `ui.design_tokens`. Bind each block to exact manifest operation names in `operations` and verified fields in `data` using `operation:/json/pointer`. Declare browser-safe inputs so users can run the operation in place. Use a native `panel` for specialized editable controls. Keep credentials and private data out of routing metadata.

Find the extension with `total-recall plugin chunks registry` and verify each block with `total-recall plugin chunks validate <file>`. Compare `total-recall plugin chunks coverage --plugin <id>` with the owner inventory. Use `total-recall plugin chunks <intent> --surface <surface>` to find blocks. Add `--decision` to request an explicit typed choice. The result identifies a block by its stable `plugin:id`.

Keep packaged defaults in the owner repository. Users can choose and arrange installed blocks, provide their own HTML and edit the design with their agent. Submit broadly useful owner changes to the plugin repository.

An agent can author any additional SSSS block for an enabled plugin. For a task-specific block, use `total-recall plugin chunks add <id.md> --plugin <owner> --brain <brain> --json` to validate and publish it. Read the result back by its stable `owner:id` key.

For contextual selection, use `total-recall decision compose --plugin <owner> --intent <intent> --page <id> --title <title> --brain <brain>`. For exact placement, use `total-recall plugin chunks page <id> <owner:block>... --title <title> --brain <brain>`. To edit an existing page, read it with the same command without block keys, then pass its complete ordered keys and `--revision <version>` instead of `--title`. Reopen the saved page and verify each workflow against real data.

## Historical archive and verification boundary

Use `total-recall project-manager archive-legacy --before <UTC-ISO-timestamp> --json` to preview. Add `--apply` to record the exact eligible revisions in the portfolio ledger. The operation does not move or delete source documents. It requires clean tracked Git evidence before the cutoff, completed-lane verification gaps, and no unresolved claim or closure. Archived status is historical, not verified completion. A changed document digest or new unresolved claim returns the project to ordinary status automatically. The Home defaults to Current projects and offers Historical archive and All projects views. New work remains subject to every verification requirement.

## Independent fleet awareness

Use `total-recall project-manager observe --json` to scan one node without invoking Metaharness. Read the durable projection with `observation --json`. A quiet scan preserves the last nonempty delta and its sequence. The `--snapshot` flag returns compact facts for an authorized fleet collector.

Use `changes --json` for an initial consistent baseline (rows and node cursor). On subsequent reads, supply `changes --epoch <saved-epoch> --after <last-applied-sequence> --json`; apply the ordered batches and only then advance the cursor. An expired, changed or ahead cursor explicitly requests a resync and returns a replacement baseline. The local replay cache retains up to 128 batches or 512 KiB, whichever is reached first. It records observed facts, not instructions, and does not start a worker or automatically resolve source conflicts.

The native `attention-provider` supplies bounded, data-only facts from the existing observation to fresh local project context on supported Core versions. It requires the exact enabled registered checkout and matching repository ID; excludes held workspaces, other repositories and completed/archived project records; and labels observations older than 15 minutes stale. It does not scan, write or dispatch work during context assembly.

Use `fleet-observe --json` to scan enrolled Mesh peers and persist coverage; use `fleet-observation --json` for the last report. Failed and offline peers retain prior observations only as stale evidence. Cross-node document or revision divergence is reported only for shared registered UUIDs, never inferred from path names. Partial coverage returns a nonzero status; no worker is started and no conflicting source is changed.

The five-minute selected-node task is declared separately from job reconciliation. Place it on the approved cloud daemon using Automations only after the owner capability is installed, the daemon policy supports it, and the execution and coverage receipts can be verified.

## One master project per repository

Each repository is worked through one open master project. When a repository holds two or more open projects, `run` first sends a documentation-only consolidation job: it analyzes the code and every open project, writes `<REPO>_MASTER` with a ledger that maps every open task once, and moves the originals to `docs/projects/archived/` with an `ARCHIVED.md` pointer. Every job, consolidation or project, runs analysis and documentation before any source change. Every eligible repository is dispatched in the same pass; Metaharness decides admission and capacity.

## Focused verification deadline

Project Manager verify admits a bounded 600-second wrapper, with up to 480 seconds for the focused Code Quality gate run and 30 seconds for each receipt read. A unique fresh matching receipt is still required. This does not change gate definitions or enable orchestration.

## Current portfolio and document ownership

`status` and `plan` exclude archived records and counts by default. `status --include-archive` is reserved for explicit historical review. With operator authorization, `archive-legacy --before <UTC> --retire-unverified --apply` retires completed-lane records with verification gaps even if committed source evidence is unavailable; it preserves exact document digests, original gap lists and source-evidence failures. It is not verification. Preserve the source documents, existing holds, active claims and strict default archive mode.

Maintain one canonical active five-document suite per repository. Consolidate overlapping open suites only after reading the owning code, tests, and documentation, mapping each existing requirement and unchecked task to the canonical tracker, and preserving original documents in the historical archive. Completed historical suites are evidence, not a second active plan. No paid inference is required for direct Project Manager operations.
