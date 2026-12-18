---
name: automations
description: "Run scheduled plugin tasks and inspect automation sources, triggers, observed outcomes and coverage across the mesh."
version: 1.4.18
repo_scoped: false
---

# Automations

Run scheduled plugin tasks and inspect automation sources, triggers, observed outcomes and coverage across the mesh.

## Queue hygiene

`total-recall automations queue prune` previews durable queue policy across the active global and project brains on this node; `--apply` explicitly authorizes cancellations through the Core queue owner. Inspect the preview before applying. Applying requires Core with the repository-bound lesson archive contract. It does not resume schedulers or change their enablement.

## Resume after downtime

A scheduled slot that the scheduler reaches more than 15 minutes late is historical. The scheduler skips it by default: it advances the handled marker, records a `skipped` outcome with `missed-slot`, and does not replay it. `total-recall automations resume` previews every task with a missed slot and its planned action (`skip`). `--apply` advances those stale markers and clears their failure incidents without running anything. `--latest` runs the latest missed slot once through the normal runner. Prefer skip; opt in to `--latest` only for work that is still relevant now. Tasks run sequentially; the FinOps gate bounds cost.

## When to Use

Use the `automations` Total Recall plugin (`total-recall automations`) instead of ad-hoc scripts or raw commands whenever working on automations tasks.

## Commands

```bash
total-recall automations --help
total-recall automations list  # List automations and source coverage across known nodes
total-recall automations activity --node <mesh-node>  # Read managed jobs, recent outcomes and schedules without loading queue history
total-recall automations status  # Report observed automation states and source coverage
total-recall automations list --source agent-platforms  # Read managed lifecycle, retry-queue and process states across reachable peers
total-recall automations show  # Inspect one automation by its stable id
total-recall automations dream  # Run dream, including decay, for every brain on this node
total-recall automations resume  # Preview missed schedule slots; --apply skips them, --latest runs one
total-recall automations cancel  # Cancel one pending local durable task through its owner
total-recall automations schedule <command> --cron "0 9 * * 1"
total-recall automations run <command-or-binding-id>
total-recall automations unschedule <command-or-binding-id>
```

Do not create a plugin for a single automation. When an existing plugin can own
the work, handle the automation through that plugin. Register reusable
procedures through `total-recall composable-cli create`. Bind the registered
command from its workspace, and use `automations show` to check the execution
receipt. To run an existing manifest task manually, invoke its
owning plugin's CLI and the task's declared `command` arguments.

A scheduled composed command checkpoints its slot and provisional review outcome before dispatch. If the save or readback fails, dispatch is refused. A restart must not replay a checkpointed slot; reconcile any provisional review against the owner's evidence. Later slots remain eligible. This is not a distributed claim or exactly-once guarantee. A composed run has a UUID and UTC claim month in the pre-dispatch SSSS checkpoint and claim event. The command receives `TR_AUTOMATION_RUN_ID`, `TR_AUTOMATION_RUN_MONTH` and `TR_AUTOMATION_BINDING_ID` as nonsecret correlation metadata, never authorization. Verify external owner receipts against this ID and the relevant UTC month. Manual runs receive fresh UUIDs; no automatic same-slot replay for composed tasks. An optional `schedule --reconcile <separate-registered-read-command>` pins the recovery source and binding revision. A receipt-enabled scheduled run needs a matching recorded receipt in the execution envelope; if uncertain, hold later slots and reconcile the original invocation using the same approved arguments and run context. The owner returns `{ok:true,data:{run_id,month,state,receipts}}`; only one successful matching receipt resolves review. Keep raw output and diagnostics private, never replay execution, and treat changed binding revisions as requiring operator review. Explicit manual runs have no automatic checkpoint recovery.

A binding may approve `--timeout-ms 1000–585000` at schedule time; the default is 110000 ms. The outer scheduler deadline adds 15000 ms, respecting the host manifest maximum of 600000 ms. Run-time overrides are rejected. Resolve private inputs inside the authorized composed command through Auth; never persist them as schedule arguments.

A failed composed command reports its exit code, signal or runner error.
`stderr_tail` contains up to 1,000 characters of redacted child stderr when
available. Scheduled failures carry the same diagnostics in the local receipt.

Scheduled Dream jobs checkpoint per-brain results and resume after each bounded
slice. A handled review outcome can carry the owner's review summary even when
the job exits successfully.

A routine failed run is recorded before escalation. When the owner returns
`error.retryable: true`, the scheduler attempts one safe replay. Other routine
failures get their next scheduled run before one escalation per incident.
Failed monitoring commands can page immediately. A verified success closes the
incident. Inspect the outcome and failure receipt with `automations show`.
The scheduler records a timeout as exit 124. A local terminal can use
`automations show <plugin-task-id> --local --receipt` to read the child's exit
code and the redacted failure details.

`dream --all-brains --scheduled` advances the saved nightly cycle in bounded
slices. Completed brains are checkpointed and each failed brain gets one retry.

Use `activity` for Home refreshes. It exposes source coverage, current jobs,
recent managed outcomes and scheduler receipts. Use the full `list` and
`show` commands to inspect durable queue rows and older schedule outcomes.
The retry parent remains a queue record. The worker has its own exact job
receipt. Coverage stays partial when an older peer cannot return a source.

## Owned Raw Commands

This plugin owns: `(crontab\s+-l\b|launchctl\s+list\b)`.

## Link Agent Wallet integration — 2026-12-12

Never schedule Link wallet or provider credit purchases without an explicit approved payment policy and verified Stripe-owned operation. Enforce merchant/account/amount/fees, idempotency and revocation; stop on uncertain payment outcomes. Respect the current operator pause.

## December 12 — Payments owner implementation and verified Link approval boundary

Architecture decision approved by operator: the new dedicated Payments plugin (tr-plugin-payments / PAYMENTS_PLUGIN) owns provider-independent purchase requests, policy, approval orchestration and operational settlement state. Stripe remains provider-specific Link execution owner, Auth retains grants, Accounting retains evidence/books, AI Models requests replenishment, Automations schedules only explicitly approved policy. This supersedes earlier Stripe-owned orchestration language. Link native authorization is verified on Mac mini. Payments request/quote and provider approval foundation implemented; no merchant checkout execution, live charge, accounting posting or automatic recharge completed.
