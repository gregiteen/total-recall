# tr-plugin-wifi

Total Recall plugin for inspecting and managing OS-level Wi-Fi interfaces, scans, saved profiles, and connections on macOS and Linux hosts, locally and across reachable mesh nodes.

## CLI Usage

```bash
total-recall wifi status --json
total-recall wifi diagnose --json
total-recall wifi scan --json
total-recall wifi preferred --json
total-recall wifi fleet --json
total-recall wifi power --state on --json
total-recall wifi connect --ssid "OfficeNet" --secret-key WIFI_PSK_OFFICE --json
total-recall wifi forget --ssid "OldGuest" --json
```

## Standalone Capability Usage

`capability/index.mjs` runs with Total Recall absent:

```js
import { getStatus, scanNetworks, listPreferred } from "./capability/index.mjs";

const status = await getStatus();
console.log(status);
```

## Using this from an agent

Use `total-recall wifi --help` to discover the supported operations. Start with read-only `status`, `diagnose`, `health`, or `recovery`; select a mesh node explicitly when needed. Treat missing or unverified observations as unknown, not as proof of a disconnected host. Use Auth for network credentials; do not put passwords in commands, logs, or memory. Confirm local radio or association changes and respect the remote recovery gate. Only use `observe` when an explicit signed observation is required.

## Reused Owners

- **Credentials:** `total-recall auth secret` (`tr-plugin-auth`)
- **Fleet transport:** `total-recall mesh nodes`, `total-recall mesh exec` (`tr-plugin-mesh`)

## Native secure association
The portable Core scaffold includes the CoreWLAN Swift source but not a machine-specific executable. The macOS native release build must run `npm run build:mac-helper` on a configured Apple toolchain and supply the verified native helper; no runtime compiler or legacy password-in-argv fallback. Run `npm run verify:mac-helper` to check the local build receipt. Association fails closed if the helper or receipt is missing, the source or binary digest changed, permissions are unsafe, or the executable architecture differs from the host Node architecture. The receipt is local build evidence, not a signed publisher attestation. Build on each supported target; do not copy the generated executable or receipt into the portable release. CoreWLAN association is limited to exact open or WPA2/WPA3 personal SSIDs with observable identity. Location or OS permission may prevent verification. Linux requires NetworkManager and Python 3 for the anonymous-pipe activation path; activation targets an existing, uniquely matched personal Wi-Fi profile. New Linux profile provisioning and enterprise credentials are not yet supported. Linux forget refuses active/ambiguous profiles and verifies UUID absence. Native hardware association and packaged release still require isolated verification.

Radio power mutations require OS readback before success. Linux power is host-wide (`scope: all-wifi-radios`), so a request with `--interface` is refused rather than silently changing every radio. macOS targets the selected Wi-Fi interface. Unknown radio observations remain unknown. A successful radio readback is not proof of network or Mesh reachability; independent remote recovery remains required for release acceptance.

Fleet observations have a four-request concurrency ceiling and report `coverage: complete|degraded|unobserved`, per-node `status-error`, `transport-error`, or `unconfigured`, rather than assuming an unsuccessful command proves a host is offline. Disruptive remote power-off, association, and forget are refused even with operator confirmation until an independent recovery mechanism is verified. Local operations and remote power-on/read operations remain available. Missing option values are rejected before dispatch.

`total-recall wifi observe --json` explicitly persists a minimized local passive observation through the host SSSS event API. Strict Auth-backed SSSS signing is required; absent or failed signing produces an error, never an unsigned fallback. The payload includes only timestamp, platform, passive layer states and coarse signal class. No SSID, BSSID, address, interface name, credential or host name is persisted in the payload. Ordinary status and diagnosis do not record events. Remote observation writes, automated collection and alert delivery are not enabled by this operation.

`total-recall wifi recovery --json` (optionally `--node <name>` or `--interface <dev>`) reports read-only recovery prerequisites; Home exposes Recovery Readiness. Linux checks NetworkManager version and checkpoint-rollback permission; a candidate is not proof of successful rollback. macOS reports unsupported when no independent rollback provider exists. All disruptive remote requests remain blocked. No checkpoint creation, rollback, connection mutation or automatic scheduling is performed by this command.

A separate Linux rollback-only laboratory capability is implemented in the standalone adapter. It requires an explicit Wi-Fi interface and distinct active/saved profiles, arms a timed NetworkManager device checkpoint, tests association and verifies restoration. It is not exposed through the CLI, Home or Mesh pending real hardware qualification. Do not run it on a management interface.

`total-recall wifi evidence-status --json` reports local signed-observation host compatibility and policy state without reading private keys or writing events. A configured policy does not verify Auth key availability or event persistence.

`total-recall wifi health --json` returns `wifi.health.v1`, a minimized passive link-health report for authorized consumers; `--node` uses existing Mesh transport. It includes freshness and coarse signal, not identifiers, presence inference, actual reachability or mutation authority. Remote results are revalidated; unverified responses fail closed.

### Native readiness and Home

Use `total-recall wifi helper-status --json` to check the target-local macOS helper. Use `total-recall wifi helper-build --json` for explicit local compilation and verification. Neither performs an association. The Home exposes read-only Link Health, Signing Readiness and Native Helper Readiness. The build is not an automatic lifecycle script or a remote operation.

Fleet coverage distinguishes offline, unsupported-platform, inventory-only unobserved, unconfigured and transport/status failures. Linux hosts with verified absence of registered Wi-Fi in a readable kernel view report not-applicable; they are excluded from eligibleCount, not falsely marked connected. All other unresolved records remain visible and count toward degraded coverage.

macOS preferred-network removal verifies exact saved SSID identity and post-removal absence. Active, ambiguous or unknown/redacted active associations are refused; no remote disruptive operation is enabled by this check.
