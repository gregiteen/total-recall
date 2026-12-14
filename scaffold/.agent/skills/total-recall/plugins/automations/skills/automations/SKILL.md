---
name: automations
description: "Run scheduled plugin tasks and inspect automation sources, triggers, observed outcomes and coverage across the mesh."
version: 1.4.14
repo_scoped: false
---

# Automations

Run scheduled plugin tasks and inspect automation sources, triggers, observed outcomes and coverage across the mesh.

## Queue hygiene

`total-recall automations queue prune` previews durable queue policy across the active global and project brains on this node; `--apply` explicitly authorizes cancellations through the Core queue owner. Inspect the preview before applying. Applying requires Core with the repository-bound lesson archive contract. It does not resume schedulers or change their enablement.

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
