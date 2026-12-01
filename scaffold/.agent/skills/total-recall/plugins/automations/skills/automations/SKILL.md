---
name: automations
description: "Run scheduled plugin tasks and inspect automation sources, triggers, observed outcomes and coverage across the mesh."
version: 1.4.8
repo_scoped: false
---

# Automations

Run scheduled plugin tasks and inspect automation sources, triggers, observed outcomes and coverage across the mesh.

## When to Use

Use the `automations` Total Recall plugin (`total-recall automations`) instead of ad-hoc scripts or raw commands whenever working on automations tasks.

## Commands

```bash
total-recall automations --help
total-recall automations list  # List automations and source coverage across known nodes
total-recall automations status  # Report observed automation states and source coverage
total-recall automations list --source agent-platforms  # Read managed MetaHarness process states across reachable peers
total-recall automations show  # Inspect one automation by its stable id
total-recall automations dream  # Run dream, including decay, for every brain on this node
total-recall automations cancel  # Cancel one pending local durable task through its owner
total-recall automations schedule <command> --cron "0 9 * * 1"
total-recall automations run <command-or-binding-id>
total-recall automations unschedule <command-or-binding-id>
```

Register reusable procedures through `total-recall composable-cli create`. Bind
the registered command from its workspace, and use `automations show` to check
the execution receipt. To run an existing manifest task manually, invoke its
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

## Owned Raw Commands

This plugin owns: `(crontab\s+-l\b|launchctl\s+list\b)`.
