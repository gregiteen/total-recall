---
name: operator-alerts
description: "Operator alert dispatcher across desktop notifications, SMS, and webhook endpoints with quiet hours."
version: 1.1.15
repo_scoped: false
---

# Operator Alerts

Operator alert dispatcher across desktop notifications, SMS, and webhook endpoints with quiet hours.

## When to Use

Use the `operator-alerts` Total Recall plugin (`total-recall alerts`) instead of ad-hoc scripts or raw commands whenever working on operator alerts tasks.

The scheduled reconciler checks active responses even while new attempts are rate-limited. It can stop an unattended Metaharness stall after a full dispatch lease and waits for terminal evidence before retrying the same alert. Jobs with pending operator questions or approvals keep waiting for the operator.

## Commands

```bash
total-recall alerts --help
total-recall alerts send  # Send an alert (--dry-run to resolve config without sending)
total-recall alerts test  # Dry-run every configured channel
total-recall alerts config  # Read merged settings or save channel settings through SSSS
total-recall alerts log  # Recent sends from the ledger
total-recall alerts status [--plugin ID]  # Read configured routes and redacted receipts by owner
total-recall alerts push-key --server ORIGIN --credential AUTH_NAME --json
total-recall alerts push-subscribe --server ORIGIN --credential AUTH_NAME --json  # Subscription JSON on stdin
total-recall alerts push-unsubscribe --server ORIGIN --credential AUTH_NAME --id ID --json
total-recall alerts telegram-replies  # Collect replies on the selected node
total-recall alerts watch [--domains LIST] [--dry-run] [--json]  # Deduplicated, auto-clearing operational watch across verified plugins
```

## What deserves an alert

An alert exists to bring the operator in. Send one when intervention or a specific decision is needed; routine usage spikes stay with the system, and usage signals are recorded internally. Usage the operator is actively making in the foreground is never a reason to alert: a token-velocity alert exists to expose unexpected background activity. Runaway velocity and spend always alert at once, raised by the circuit breakers in Metaharness, AI Models, Auth and Deploy.

Send a decision alert with `--decision-question`, a stable `--event-id` and an owning `--source` only when you can name what the operator must decide. The operator can reply with instructions in that alert's private Telegram chat.

An alert is dispatched to every configured channel (OS notification, Telegram and the rest), never to one chosen gateway. A plugin declares the alerts it raises in the `alerts` block of its `plugin.json`.

Supply a registered project or plugin identity with `--source`, an invocation-stable `--event-id`, and structured source context with `--context-json` when available. Use `--systemd-failure` in a registered OnFailure handler to derive the event and receipt from systemd. Prefer an exact service or plugin receipt to raw logs. Operator delivery gets the safe summary, source and useful reference. The incident retains fuller evidence for the responder.

`telegram-replies --json` exits 1 on a terminal handoff failure. An idle poll exits 0.

### Web Push

Use a paired credential that Auth binds to a device with `plugins:run`. Pass its Auth reference as `--credential`. The three CLI operations call the same device-bound routes as the browser panels. Enable the `webpush` channel with an exact HTTPS push-origin allowlist and an HTTPS notification destination. Resolve VAPID configuration through Auth. A dry run checks routing settings. A live send validates the signing key, encrypts the payload, and removes expired subscriptions. If the signing key changes, enroll again with the new public key.

## Owned Raw Commands

This plugin owns: `(terminal-notifier|notify-send)\s`.

## Alert responder

`total-recall alerts responder [status|enable|disable|log|set <JSON>]` controls the Metaharness responder. An alert that reports a problem needs an agent to investigate and address it, not only a notification. Report an actual system failure with `alerts send --failure`, a stable event ID, and the owning source. Automation failures and explicit `--respond` also enter the responder. Duplicate conditions and hourly limits still apply. Use `--no-respond` for the responder's own outcome messages and use `--source alert-responder` to prevent loops.

The Automations task checks Metaharness receipts through terminal resolution. A resolved response contains verification evidence. Failed starts, expired leases and retryable failures remain queued for recovery. A blocked response records an escalation. Use `alerts responder-reconcile --event-id ID --dry-run --json` to inspect an existing alert and omit `--dry-run` to recover it. The original delivery is not sent again.

Set `system_monitor_workspace` to the registered Git checkout that supplies the linked System Monitor plugin. Verified fleet pressure starts read-only diagnosis there. Every pressure episode has its own response key. To replay a retained local load episode with matching telemetry, use `alerts responder-reconcile --event-id ID --replay-pressure --dry-run --json` and omit `--dry-run` to start the regular responder without sending another notification.

The agent handling an alert establishes its cause from evidence: logs, a safe reproduction where one is possible, and the code that raised the alert.

The responder verifies the registered owner checkout on the execution node before Metaharness creates a job. Set `repair_node` to an enrolled node when the owner checkout lives there. Unresolved sources remain recorded without repair dispatch. Complete the incident's scoped preflight in the working checkout and reference its receipt in the result.

While handling an alert, never push, publish, release, deploy, delete data, spend money or change credentials unless that action is separately authorized; stop and report it instead. The `allow_verified_deploys` setting is one such authorization: it lets the responder follow a verified owner's release procedure after its gates pass.
