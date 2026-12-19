# Automations

[Quick start and local verification](docs/QUICKSTART.md)

Inspect automation sources, triggers, observed outcomes and source coverage across the Total Recall mesh. Composable CLI remains the owner of reusable commands; a command definition is labelled as a manual definition until an explicit automation binding exists.

```
total-recall automations --help
total-recall automations list --json
total-recall automations list --local --source task-queue
total-recall automations list --source agent-platforms
total-recall automations status --node <node>
total-recall automations show <automation-id>
total-recall automations cancel <local-task-id>
total-recall automations queue prune
total-recall automations queue prune --apply
total-recall automations resume
total-recall automations resume --apply [--latest]
total-recall automations dream --all-brains --json
total-recall automations schedule <command> --cron "0 9 * * 1"
total-recall automations run <command-or-binding-id>
total-recall automations unschedule <command-or-binding-id>
total-recall automations place <plugin> --node <hostname|self> [--task "<command>"]
total-recall automations place <plugin> --off [--task "<command>"]
```

Inventory includes plugin schedules, durable tasks, legacy research queue work (disabled on Core 3.52.21 and later), daemon maintenance/watchers, SSSS workflow/trigger declarations, reusable composed commands, and operating-system automation declarations. macOS reads user/system launchd definitions and the current user’s crontab. Linux reads installed and loaded system/user timer units and the current user’s crontab. Commands, environment variables, queued payloads and secret values are excluded from OS summaries.

Each source reports its own coverage. A missing integration, unreadable definition, denied peer, offline node or old collector remains explicit. The agent-platforms source reads locally owned managed MetaHarness process states and timestamps. Its coverage remains partial because other agent activity is outside that contract. Task prompts, logs and file paths are excluded.

A declared schedule does not prove a running scheduler. Last handled slot is not a successful run. Observed execution outcomes come from source-owned records/events; unavailable telemetry stays unknown. Individual daemon watcher registration is not reported by the current owner, so those records remain unknown even when the daemon itself is running.

Selected-node tasks report `selected_node` and `placement_state`. A task without a canonical selection is `unplaced`. `automations place <plugin> --node <hostname|self>` chooses the node for all of a plugin's selected-node tasks, or one with `--task`; `--off` returns them to unplaced. It writes only `task_nodes` in that plugin's record, refuses an unknown plugin, task or mesh node, and never runs the plugin. Peer metadata without selection evidence stays `unknown`. `last_run` includes the observed slot. `last_handled_outcome` reports the event for the exact stored handled slot. It stays unknown when no matching event exists.

Peer reads use Mesh's authenticated command transport. A request with `--source` selects the same collector locally and on each reachable peer, and reports coverage for that source. If a peer inventory is unavailable, the plugin requests mesh-authenticated plugin metadata and marks coverage partial. It never sends a mesh-sync token to the PAT-protected plugin-run route.

The card and panel use the same CLI contracts. Cancellation requires a pending local durable task and an owner that supports a conditional pending-to-cancelled transition. The plugin checks the saved owner state before reporting success. Older hosts can still inventory automations. Mesh peers use the plugin's local inventory operation and can report incomplete coverage. [Owner acceptance tracker](docs/projects/in-progress/ALL_AUTOMATIONS/ALL_AUTOMATIONS_PROJECT_TRACKER.md)

Durable queue hygiene belongs to Core, which owns the queue files. `automations queue prune` previews the plan for the active global and project brains on this node, and `--apply` cancels duplicate, expired and over-depth tasks through that owner, reporting per-brain counts and any cancel failure. Active work is never cancelled, and a preview never writes. Applying requires Core with the repository-bound lesson archive contract.

## Scheduled plugin tasks

This plugin runs the `tasks` every plugin declares in its manifest. Total Recall core has no scheduler of its own: the daemon starts this plugin's `scheduler` module through `runtime.daemon`, and it ships bundled with Total Recall.

- `command` is a subcommand followed by its arguments, so `cleanup --auto --json` runs `cleanup` with `--auto --json`.
- The timeout is the task's `timeout_ms`, else the subcommand's declared `timeout_ms`, else 60 seconds.
- Scheduling runs against the global brain in the home folder, so run records and `plugin.task_run` events are where `list` reads them.
- A failed run logs its reason and the end of its output, and alerts the operator through operator-alerts once per task per day.
- A plugin switched off runs no tasks; the first run is the first matching slot after the task is first seen.
- A slot missed while the daemon was down is skipped by default once it is more than 15 minutes late (`MISSED_SLOT_GRACE_MINUTES`). The scheduler advances the handled marker, records a `skipped` (`missed-slot`) outcome, and never replays the archived backlog. `automations resume` previews those missed slots and `--apply` advances the stale markers; `--latest` runs the latest missed slot once instead. `task_policy.missedSlots: "latest"` in a plugin record opts in to one-day catch-up for that plugin.

## Schedule a Composable CLI command

Register the command through `total-recall composable-cli create`. Run `automations
schedule` from the workspace that resolves it. Cron uses the scheduling node's
local timezone. Add `--` and any command arguments after the cron expression.
Running the same schedule request again keeps the binding and its run history.

`automations run` invokes the binding in its original workspace. The command
also remains directly callable as `total-recall <command>`. `unschedule`
removes the timer and keeps the command. The `composed-commands` inventory links
bound commands to their local schedule and its observed outcomes.

Before dispatching a scheduled composed command, the scheduler persists and reads back the selected slot and a provisional review outcome in the existing SSSS plugin record. An interrupted run cannot automatically repeat that slot on the same scheduler; the review outcome requires reconciliation with owner evidence. This is not a distributed execution lock or an exactly-once guarantee. Later independently due slots remain eligible. Each composed invocation receives a fresh UUID; the scheduler persists the UUID and UTC claim month in the checkpoint and a `plugin.task_claim` event before dispatch, then carries them into the outcome and `plugin.task_run` event. The registered command receives `TR_AUTOMATION_RUN_ID`, `TR_AUTOMATION_RUN_MONTH` and `TR_AUTOMATION_BINDING_ID` in its environment. These values are correlation metadata, not authorization. Manual invocations get a new UUID; scheduled invocations verify the provisional checkpoint. Composed tasks do not receive automatic same-slot retries. Opt in at schedule approval with `--reconcile <separate-registered-read-command>`. The recovery command receives the same approved nonsecret arguments and original run context. Both command sources and the binding revision are checked. The execution adapter must return a matching recorded receipt; otherwise the scheduler holds later slots and invokes the recovery command at intervals of at least five minutes after each persisted check. Only a single matching successful receipt resolves the review; missing, multiple, failed and unavailable receipts do not. The reconciler emits `{ok:true,data:{run_id,month,state,receipts}}` with receipt rows containing `activity_id` and `http_status`. Raw output and private diagnostics are not retained for receipt-enabled commands. Receipt confirmation establishes the owner-observed HTTP outcome, not delivery of the original result. Explicit on-demand runs are separate invocations and do not have scheduler recovery checkpoints. Reconcile external owner receipts by run ID and claim month (also check the adjacent UTC month if execution crosses a month boundary).

The scheduler accepts registered `read` and `write` commands. Use `--timeout-ms` with `automations schedule` to approve a child deadline of 1,000–585,000 ms; existing bindings default to 110,000 ms. The scheduler allows an additional 15,000 ms within the host's 600,000 ms ceiling. A changed deadline requires an updated schedule; on-demand runs cannot override it. Private inputs belong to the authorized command and Auth, not persisted schedule arguments. A changed
registered digest requires running `automations schedule` again. Review the
digest, scope and arguments before approving an updated binding.

## Installation and ownership

Use `total-recall plugin install <path-to-this-checkout>` for your own Total Recall workflow. Credentials belong to shared auth. The plugin id and CLI command are `automations`. The package name is `tr-plugin-automations`. The GitHub repository name and folder name change separately.

For an application you ship, `total-recall plugin vendor <path-to-this-checkout>` selects the declared capability. Its `collectSources` export takes explicit source adapters and configuration. The Total Recall CLI wrapper, scheduler and platform accounts are host dependencies.

## Dream and decay

Automations owns one dream task at `40 3 * * *` in each node's local time. Its placement is `per-node`. Its command is `dream --all-brains`. Decay is a phase of dream. It has no separate schedule.

The plugin calls `total-recall dream --all-brains --json` through `spawnSync` with no shell. It checks core's help for `--all-brains` first. Older core versions can ignore unknown flags. The operation fails before execution if core lacks the flag. It also fails for process errors, signals, invalid output and failed brain results. The JSON response reports `exit_code`, `child_exit_code` and `results`. Core must return a nonempty results array, either directly or in a `results` or `brains` field. The child timeout is 30 minutes. The host timeout is 31 minutes.

`list` shows the dream task on each node. It reads the last real outcome from that node's task events. A handled slot stays separate from a real outcome. The cloud daemon must coordinate tasks across the mesh through Automations. This checkout change adds no new transport or deployment. Fleet execution requires a compatible core and an installed plugin on each node.

## Development

`npm test` runs only owner root/UI specs through `vitest.config.mjs`. Injected skill evaluations run independently in their owner and are not Vitest suites. Tests must use isolated/injected state and must not cancel real tasks. Plugin state is derived; persistent source state and controls stay with their owning APIs.

## Using this from an agent

Send questions about what is scheduled here: tasks, triggers and real outcomes across the mesh. A declared schedule does not prove anything ran, so read the outcome. To create a reusable command, use Composable CLI.

```bash
total-recall automations list --json
total-recall automations status --node <node>
total-recall automations show <automation-id>
total-recall automations cancel <local-task-id>
total-recall automations queue prune --apply
```

Raw commands this plugin owns: `crontab -l` and `launchctl list`.

## Link Agent Wallet integration — 2026-12-12

Planned payment schedules delegate to the Stripe owner and require explicit scope and budget approval; no direct wallet credential access or unauthorized recurring charges. No payment automation has been enabled.

## December 12 — Payments owner implementation and verified Link approval boundary

Architecture decision approved by operator: the new dedicated Payments plugin (tr-plugin-payments / PAYMENTS_PLUGIN) owns provider-independent purchase requests, policy, approval orchestration and operational settlement state. Stripe remains provider-specific Link execution owner, Auth retains grants, Accounting retains evidence/books, AI Models requests replenishment, Automations schedules only explicitly approved policy. This supersedes earlier Stripe-owned orchestration language. Link native authorization is verified on Mac mini. Payments request/quote and provider approval foundation implemented; no merchant checkout execution, live charge, accounting posting or automatic recharge completed.
