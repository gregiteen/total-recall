---
name: wifi
description: Inspect and manage OS-level Wi-Fi interfaces, scans, saved profiles, and connections locally and across mesh nodes through Total Recall.
---

# Wi-Fi Plugin

Use `total-recall wifi` for all local and mesh-fleet Wi-Fi operations instead of invoking raw `networksetup` or `nmcli`.

## Operations

- `total-recall wifi diagnose --json` — Passive typed diagnosis; optional `--node` or `--interface`; DNS, internet and mesh reachability are explicitly untested.
- `total-recall wifi status --json` — Read radio power, link state, SSID (or honest macOS redaction state), security mode, channel, IPv4, and gateway.
- `total-recall wifi scan --json` — Scan nearby wireless networks.
- `total-recall wifi preferred --json` — List saved preferred profiles.
- `total-recall wifi fleet --json` — Inspect Wi-Fi state across known mesh nodes via `total-recall mesh`.
- `total-recall wifi power --state on|off --json` — Toggle the Wi-Fi radio (`write`).
- `total-recall wifi connect --ssid "<name>" --secret-key <AUTH_KEY> --json` — Join a network using a passphrase stored in `total-recall auth secret` or piped via stdin (`write`).
- `total-recall wifi forget --ssid "<name>" --json` — Remove a saved profile (`destructive`).

## Safety rules

1. Never pass Wi-Fi passphrases in command-line arguments or environment variables. Store them with `total-recall auth secret set <KEY>` and reference `--secret-key <KEY>`, or pipe over stdin.
2. Disruptive remote `power --state off`, `connect`, and `forget` are blocked until a verified independent recovery mechanism exists. Operator confirmation alone is insufficient. Remote connect will require `--secret-key` resolved on the target node; stdin is not forwarded. Never work around this restriction through raw Mesh execution.
3. On macOS without terminal Location Services permission, `ssidRedacted: true` is expected while `connected`, `ipv4`, `router`, and `security` remain live. Never treat a redacted SSID as a disconnected interface.

4. macOS association requires the verified native CoreWLAN helper; the portable Core scaffold supplies its source, not a machine-specific executable. Linux requires a uniquely matched saved profile and Python 3 for personal credential activation. Do not fall back to insecure argv-based commands or install a compiler at runtime. Linux forget must match actual SSID, Wi-Fi UUID and interface binding; active or ambiguous profiles are refused. Report native permission or verification failures explicitly. Use the owner package's explicit `npm run build:mac-helper` and `npm run verify:mac-helper` operations on the target Mac. The local build receipt binds compiler identity, source digest, binary digest and architecture; it does not authenticate a remote publisher. Never compile automatically during association.

Radio power mutations require OS readback before success. Linux power is host-wide (`scope: all-wifi-radios`), so a request with `--interface` is refused rather than silently changing every radio. macOS targets the selected Wi-Fi interface. Unknown radio observations remain unknown. A successful radio readback is not proof of network or Mesh reachability; independent remote recovery remains required for release acceptance.

`total-recall wifi observe --json` explicitly persists a minimized local passive observation through the host SSSS event API. Strict Auth-backed SSSS signing is required; absent or failed signing produces an error, never an unsigned fallback. The payload includes only timestamp, platform, passive layer states and coarse signal class. No SSID, BSSID, address, interface name, credential or host name is persisted in the payload. Ordinary status and diagnosis do not record events. Remote observation writes, automated collection and alert delivery are not enabled by this operation.

`total-recall wifi recovery --json` (optionally `--node <name>` or `--interface <dev>`) reports read-only recovery prerequisites; Home exposes Recovery Readiness. Linux checks NetworkManager version and checkpoint-rollback permission; a candidate is not proof of successful rollback. macOS reports unsupported when no independent rollback provider exists. All disruptive remote requests remain blocked. No checkpoint creation, rollback, connection mutation or automatic scheduling is performed by this command. The standalone Linux rollback-only drill remains laboratory-only pending real independent recovery proof. Do not expose it through CLI, Home or Mesh or use it on a management interface.

Use `total-recall wifi evidence-status --json` before explicit evidence recording. It reports unsupported host, missing/invalid policy, or configured policy; it does not prove Auth key access, signature validity or persistence. Never enable automatic recording or delete chain segments as a workaround.

Use `total-recall wifi health --json` for consumer and agent workflows; discover the read-only operation through Composable CLI. Treat stale or unknown evidence as unknown. Link-observed does not establish internet/Mesh reachability, human presence or permission to mutate networking.

`wifi helper-status --json` reads local native helper readiness. `wifi helper-build --json` explicitly builds and verifies it on macOS; never dispatch remotely or infer successful hardware association from a build receipt.
