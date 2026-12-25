---
name: auth
description: "Encrypted credentials, repository bindings, dashboard sign-in and access across brains and machines."
version: 1.3.22
repo_scoped: false
---

# Auth & Secrets

Encrypted credentials, repository bindings, dashboard sign-in and access across brains and machines.

## When to Use

Use the `auth` Total Recall plugin (`total-recall auth`) instead of ad-hoc scripts or raw commands whenever working on auth & secrets tasks.

## Commands

```bash
total-recall auth --help
total-recall auth status  # Display auth system status and active providers
total-recall auth audit  # Audit permissions, session secrets, and credential integrity
total-recall auth rotate  # Generate and securely rotate SESSION_SECRET in store
total-recall auth passkey  # Manage FIDO2 WebAuthn passkeys
total-recall auth google  # Google OAuth status, connect, accounts, refresh and verified disconnect
total-recall auth probe  # Run HTTP 200 health verification probe
total-recall auth session  # Inspect active session tokens
total-recall auth agent  # Sign in an agent CLI that authenticates on its own terminal
total-recall auth secret  # Manage and inspect auth secrets in the Total Recall store
total-recall auth secret sync-grants --json  # Pull only leader-authorized grants into this node's encrypted store; no daemon or login projection
total-recall auth password  # Set dashboard password through encrypted auth store: set --stdin [--force-reset]
total-recall auth key  # Issue, list, revoke and audit scoped tokens; inspect and update role policy
```

Auth is the one owner of secrets. Build every secrets feature in this plugin; never create a second plugin for it.

## Credential lifecycle

Every stored credential is live-tested on a schedule. The manifest task `secret account-sync --remove-dead` runs nightly on each node that has a store: it probes every key at its provider, and a dead key found by the check is reported and removed. A credential is rotated when its class supports rotation: `secret rotation-due` lists what is overdue, then `secret rotate-auto <key>` rotates by whatever method the key's class supports. The nightly `secret rotate-auto --due` does this for keys marked `--auto-rotate` and reports the rest.

After any rotation, find every consumer of the old value before revoking it. `secret remote verify <target> --find-fingerprint <fp>` and `secret diff-env --find-fingerprint <fp>` name each remote and local key that holds it. Deploy the new value to those consumers, then revoke the old key with `secret provider-keys <provider> --revoke <hash>`.

## Master password carriers

Never export `TR_SECRETS_PASSWORD` ambiently, in a shell profile or `/etc/environment`. pm2 keeps the environment a process was first started with and lets it override the app's env file, so a secret exported in a shell is captured by every pm2 app started from it. Keep the password in an owner-only carrier (`~/.agent/tr.env`, the Keychain or a launchd plist) and check with `total-recall auth secret carriers`. After moving a pm2 app's keys into the auth projection with `secret remote import-pm2`, restart the app with a clean environment so it reads only the projection.

## Device pairing API

- A signed-in dashboard starts pairing with `POST /api/devices/pair/start`. The code lasts 120 seconds and is single use.
- `POST /api/devices/pair/claim` accepts a code and a device name, kind and platform. Claiming is rate limited and returns the scoped Bearer key once.
- Pairing from a verified local dashboard or Google session binds the new device to that account for Home profiles. The key can save the account's Home preferences without `config:write`. Existing device records without a verified account remain valid for their original operations. Use a fresh pairing code from the signed-in account to enable Home profiles for such a device.
- `GET /api/devices` needs `devices:read`. `DELETE /api/devices/:id` needs `devices:write` and revokes the key. A dashboard session can toggle `config:write` with `PATCH /api/devices/:id` and a Boolean `config_write` field.
- Auth middleware sets `req.auth.device_id` after verifying the active device and its linked Bearer key. For device identity, consuming routes use this field.
- Auth stores `device:record` documents under `system/devices/`. Validate the document with `total-recall ssss validate --file <doc> --extension src/device.registry.json`.

## Owned Raw Commands

This plugin owns: `security\s+find-generic-password\b`.

## Link Agent Wallet integration — 2026-12-12

For Link wallet enrollment, verify native auth status and request only the required scope. Do not treat wallet authentication as authority to spend. The production Auth integration is pending; never display tokens, payment credentials or device verification codes in logs/docs, and do not use the Stripe merchant API key for Link.

## December 12 — Payments owner implementation and verified Link approval boundary

Architecture decision approved by operator: the new dedicated Payments plugin (tr-plugin-payments / PAYMENTS_PLUGIN) owns provider-independent purchase requests, policy, approval orchestration and operational settlement state. Stripe remains provider-specific Link execution owner, Auth retains grants, Accounting retains evidence/books, AI Models requests replenishment, Automations schedules only explicitly approved policy. This supersedes earlier Stripe-owned orchestration language. Link native authorization is verified on Mac mini. Payments request/quote and provider approval foundation implemented; no merchant checkout execution, live charge, accounting posting or automatic recharge completed.

## December 12 — Auth-owned Link lifecycle and operator-reviewed Accounting evidence

Auth now owns link-status, link-connect and link-disconnect. The native CLI preserves a connected or pending session, requests payment-only enrollment, projects only safe status and validates pairing URL before returning it. Disconnect verifies local session clearing only; remote revocation requires Link Connections. Stripe delegates grant status to Auth. No native token export, duplicate store, or production logout. Focused 4/4 Link tests passed.

## Delegated household voice grants

The native `profile-grants` module exports `createDelegatedVoiceGrants` for trusted in-process application owners. Explicit expiring grants bind an exact HTTPS issuer, tenant and household subject to literal voice scopes; the separate ledger never supplies dashboard, PAT, payment or credential authority. The consuming host must verify its own session, match the issuer to its configured origin, recheck scope and revocation, and never implicitly issue grants. No public grant API is provided.

## Checkpoint witness custody

Trusted native hosts may use the `checkpoint-witness-signer` runtime module. `provisionCheckpointWitnessKey` requires an explicit authorized node/workspace binding, creates a locally held ML-DSA-87 key once and returns only public key and pin. `createCheckpointWitnessSigner` verifies domain-separated receipt shape, current durable head, exact workspace, pin and live custody authorization. The purpose-specific encrypted compartment is excluded from the ordinary Auth inventory, Mesh grants and environment export; normal master-password rotation includes it. Do not copy the compartment across nodes or claim protection against root. Production provisioning requires independent administrative custody and an authorized host lifecycle. No agent-facing private-key export or generic sign endpoint.

## Service credential custody

The `service-credential-custody` runtime module provides a reviewed exact-scope plan and a native owner capability for verified administrative hosts. The key is initially revoked/pending, the named encrypted project-bound credential is created without replacement, and only matching readback and current issuer authority permit activation. No credential value is returned. A rejected or interrupted attempt remains revoked; a leftover encrypted reference must be reviewed before recovery. This is not an unattended CLI, browser, or agent issuance endpoint. The host must supply independently verified operator approval tied to the exact plan digest.
