# Operator Alerts

[Quick start and local verification](docs/QUICKSTART.md)

Operator alerts from agents, scripts and scheduled tasks.

**Channels:** `os` (terminal-notifier, osascript, notify-send), `email`
(SMTP2GO), `sms` (Telnyx), `telegram` (Bot API), `webhook`, `github`. `slack` and `discord` require an Auth-backed webhook URL reference. Unsupported channels return a failed result.

**Config** (later wins): native host settings,
`<repo>/.agent/notify.json`, `--config <file>`.

```json
{
  "email": { "key_secret": "SMTP2GO_KEY", "to": "secret:OPERATOR_EMAIL", "from": "alerts@your-verified-domain" },
  "sms":   { "key_secret": "TELNYX_KEY", "to": "secret:OPERATOR_PHONE", "from": "+1XXXXXXXXXX" }
}
```

`*_secret` values are references resolved through `total-recall auth secret`.
`to` is a literal or `secret:NAME`.

**Commands** are `alerts send|test|config|log|status`. `status: accepted` means the
provider accepted the request. Each supplied `--event-id` is reserved per channel before delivery. An uncertain submission remains pending for reconciliation. `alerts send --json` emits one receipt per channel and `alerts log --json` returns an array. `TR_NOTIFY_HOME` controls the logical native state location.

**Network access in current adapters:** api.smtp2go.com, api.telnyx.com, api.github.com, and configured generic/Slack/Discord webhook endpoints.


## Current readiness — 2026-11-05

Use `total-recall alerts`. `alerts test` is a dry run. Provider acceptance and recipient delivery are separate results. Current backend requirements and test evidence are in the owner project. [Owner audit](docs/projects/in-progress/OPERATOR_ALERTS_CARD/OPERATOR_ALERTS_CARD_AUDIT.md#2026-11-05-capability-audit) · [Readiness tracker](docs/projects/in-progress/OPERATOR_ALERTS_CARD/OPERATOR_ALERTS_CARD_PROJECT_TRACKER.md#cli-and-backend-gate-before-final-card-acceptance).

Config, reservations, ledger and history use the native state bridge. Provider delivery verification and recovery from an ambiguous submission remain open.

## Web Push for paired devices

Configure the channel with `total-recall alerts config set webpush '<JSON>'`. Set `endpoint_origins` to the exact HTTPS origins issued by your supported browsers' push services. Set `navigate` to the HTTPS address that a notification should open. Store the matching P-256 VAPID public and private keys and contact URI with `total-recall auth secret set NAME --stdin`, using `OPERATOR_ALERTS_PUSH_PUBLIC_KEY`, `OPERATOR_ALERTS_PUSH_PRIVATE_KEY`, and `OPERATOR_ALERTS_PUSH_CONTACT`. The host loads the key pair at startup. After a key rotation, devices must enroll with the new public key.

Use the notification page blocks from the paired browser, or use the CLI with an Auth reference to a paired device credential and the server origin.

```sh
total-recall alerts push-key --server "$TR_ALERTS_ORIGIN" --credential MY_DEVICE_CREDENTIAL --json
total-recall alerts push-subscribe --server "$TR_ALERTS_ORIGIN" --credential MY_DEVICE_CREDENTIAL --json < subscription.json
total-recall alerts push-unsubscribe --server "$TR_ALERTS_ORIGIN" --credential MY_DEVICE_CREDENTIAL --id "$SUBSCRIPTION_ID" --json
```

Send the browser's PushSubscription JSON directly to `POST /api/operator-alerts/push/subscriptions`. The response provides its `id` and verified `device_id`. Fetch `public_key` from `GET /api/operator-alerts/push/key` before enrolling. Use `DELETE /api/operator-alerts/push/subscriptions/:id` to remove enrollment. Each request needs a paired device credential with `plugins:run`.

Select `webpush` in `alerts send --channels` to dispatch. A delivery receipt reports how many push requests the service accepted, failed, or caused to be removed. Client display requires a compatible browsing context. Browsers using traditional Web Push also need the host service worker to display incoming notifications.

## Dispatch Watch

Open the plugin Home to see configured route names and the recent receipt timeline. The optional dry check runs the existing local channel checks and shows their states. `total-recall alerts status --json` provides the same redacted read model. `--check` adds dry-run results. The full settings, receipts and live send remain available through the operator CLI.

The Home theme lives in [DESIGN.md](DESIGN.md). Four [SSSS UI blocks](ui/chunks) cover route policy, dry-run checks, the receipt ledger and the dispatch workflow.

## Use it two ways

A project can vendor the plugin source through Total Recall.

**Add it to a project (for apps you build and ship).** From the project directory:

```sh
total-recall plugin vendor https://github.com/gregiteen/tr-plugin-operator-alerts.git 
```

This records copied source in `bricks/operator-alerts` and `tr-bricks.json`. Run the capability's own acceptance checks with the dependencies required by the selected entry point. Use `total-recall plugin bricks` to inspect installed bricks.

**Use it directly with Total Recall (for your own machines and workflow).** Install it with `total-recall plugin install https://github.com/gregiteen/tr-plugin-operator-alerts.git` and run `total-recall alerts`. Manage its credentials with `total-recall auth secret` and its skills with `total-recall skill`.

Native-only state: new installations use validated SSSS records and the shared auth owner. Legacy imports and compatibility fallback formats are not supported.

## Using this from an agent

Send anything meant to reach the operator here, whichever channel it uses. `status: accepted` means the provider took the alert, not that it arrived.

```bash
total-recall alerts send --title <title> --message <message>
total-recall alerts test
total-recall alerts log
```

Raw commands this plugin owns: `terminal-notifier` and `notify-send`.

## Alert responder

When the responder is on, an actionable failure enters the response queue. Metaharness investigates the cause and records whether the repair was verified or needs operator action. Delivery and response have separate receipts.

```sh
total-recall alerts responder enable        # off until you turn it on, per machine
total-recall alerts responder               # settings and the last five decisions
total-recall alerts responder log --limit 20
total-recall alerts responder-reconcile --event-id ID --dry-run --json
total-recall alerts responder-reconcile --event-id ID --json
total-recall alerts responder set '{"repair_node":"enrolled-node","max_per_hour":4,"cooldown_hours":6}'
total-recall alerts send --title T --message M --no-respond   # deliver only
```

- A condition keeps one tracked response job. The cooldown applies after a verified resolution or an explicit block.
- The Automations task checks terminal job receipts and recovers failed starts and expired dispatch leases. Capacity holds and active jobs keep their existing job IDs. Retries count toward the hourly admission limit. After three attempts, the responder records a block and sends one escalation.
- Alert Responder dispatches Metaharness jobs at `priority: 'critical'` without pinning harnesses or models.

## Operational watch

`total-recall alerts watch [--domains LIST] [--dry-run] [--json]` reuses verified Total Recall plugins to monitor six operational domains and emit deduplicated, auto-clearing OS and Telegram alerts:

- `lesson-review`: Lesson Review pauses, active holds, workspace fix holds, and sustained queue stalls or elevated failures.
- `meta-harness`: Stalled active sessions, stalled or quota-blocked reviews, and recent non-archived `canRetry: false` dead-ends.
- `auth-quota`: Exhausted routed harnesses, total routing pool exhaustion, unauthenticated installed harnesses, and degraded Auth configuration.
- `capacity-cloudroom`: Sustained host capacity holds/saturation/low disk and sustained Cloudroom degradation.
- `project-manager`: Sustained stuck campaigns, blocked/duplicate/invalid active projects, and narrowed campaign scopes.
- `git-drift`: Abandoned worktrees, diverged branches, missing registered paths, and sustained unpushed/behind closeout drift.
- The responder uses the registered project or linked plugin checkout on the local node or an enrolled repair node. An unresolved identity records a block before workspace grant. Capacity protection signals, configured `skip_sources`, and the responder's own alerts stay outside the response loop.
- Exact-event recovery uses retained incident evidence and preserves the original event ID. `--dry-run` reads the current outcome without starting a job or changing response state.

Producers supply a registered project or plugin ID as `--source` and keep `--event-id` stable as delivery is retried. Additional context can be provided through the native `sourceContext` option or `--context-json`. The accepted fields are `kind`, `component`, `node`, `operation`, `invocationId`, `release`, `result`, `exitCode`, `exitStatus`, `evidenceSummary`, `evidence`, and a `receipt` with `kind`, `id` and optional `operation`. Supply allowlisted diagnostics or an exact receipt reference. Keep raw logs, mailbox content and credentials in their owning service. The shared layer retains bounded evidence for the responder. Operator channels receive the source, useful short failure facts and a safe incident link or reference when available. Authenticated Telegram replies reopen the original incident context.

Legacy sends retain the recorded node, time, source and event identity. A matching installed registration supplies the plugin version or project identity. Scheduler event IDs can identify a unique declared task and first failure slot. A legacy alert without a run ID or receipt can only be verified to that level.

Repair attribution requires a verified origin and a unique registered owner checkout. For a systemd OnFailure producer, declare `TR_ALERT_SOURCE` in its handler unit. Operator Alerts checks the handler's active control group, invocation and OnFailure association in the system manager. A direct local producer can prove its origin through the observed registered checkout. Scheduled alerts can use a matching typed scheduler failure record. An asserted source label or producer-supplied context marker alone grants no repair access.

Call `alerts send --systemd-failure --source PROJECT --component COMPONENT --unit UNIT --title TITLE --message MESSAGE` from an OnFailure unit. The command derives the stable event and journal reference from the failed service invocation. The handler's own invocation identifies the caller and can differ across retries.

Optional Wi-Fi coverage: `total-recall alerts watch --domains wifi --dry-run --json` evaluates the explicit Wi-Fi fleet coverage contract. Sustained degraded coverage is informational, not proof of outage; it uses the existing incident deduplication and never invokes the repair responder. Empty or inconsistent reports fail the probe without clearing existing incidents. This domain is not included in the default watch schedule. Use explicit authorized selection for delivery.
