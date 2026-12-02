---
name: operator-alerts
description: "Operator alert dispatcher across desktop notifications, SMS, and webhook endpoints with quiet hours."
version: 1.1.6
repo_scoped: false
---

# Operator Alerts

Operator alert dispatcher across desktop notifications, SMS, and webhook endpoints with quiet hours.

## When to Use

Use the `operator-alerts` Total Recall plugin (`total-recall alerts`) instead of ad-hoc scripts or raw commands whenever working on operator alerts tasks.

## Commands

```bash
total-recall alerts --help
total-recall alerts send  # Send an alert (--dry-run to resolve config without sending)
total-recall alerts test  # Dry-run every configured channel
total-recall alerts config  # Read merged settings or save channel settings through SSSS
total-recall alerts log  # Recent sends from the ledger
total-recall alerts status  # Read configured routes and redacted receipts with an optional local dry run
total-recall alerts telegram-replies  # Collect replies on the selected node
```

Usage signals are recorded internally. Send a decision alert with `--decision-question`, a stable `--event-id` and an owning `--source` only when you can name what the operator must decide. The operator can reply to that alert in its private Telegram chat.

`telegram-replies --json` exits 1 on a terminal handoff failure. An idle poll exits 0.

## Owned Raw Commands

This plugin owns: `(terminal-notifier|notify-send)\s`.

## Alert responder

`total-recall alerts responder [status|enable|disable|log|set <JSON>]` controls the Metaharness responder. Report an actual system failure with `alerts send --failure`, a stable event ID, and the owning source. Automation failures and explicit `--respond` also enter the responder. Duplicate conditions and hourly limits still apply. Use `--no-respond` for the responder's own outcome messages and use `--source alert-responder` to prevent loops. The `allow_verified_deploys` setting authorizes the responder to follow a verified owner's release procedure after its gates pass.
