# Storage

Total Recall's unified storage observation and recovery-evidence plugin. Version 0.1.1 is an observation-only release candidate; it does not authorize production cleanup, transfer, deletion or backup changes.

Operator volume policy is configuration, not source: `settings.json` in the plugin state directory (or an explicit `TR_STORAGE_SETTINGS` path) carries `volumeProtection` — a map from mount path to protection class such as `music-only` or `backup-protected` — and `pressureTargetVolume`, the external candidate volume. Commands resolve the shared operator state, never a repository-local copy.

## Start here

```sh
total-recall storage --help
total-recall storage status --json
total-recall storage pressure --target 40GiB --json
total-recall storage inventory --json
total-recall storage mounts --json
total-recall storage backup-health --json
total-recall storage cleanup-plan --json
total-recall storage placement-plan --size 10GB --reserve 5GiB --json
```

Open the Storage plugin Home for the same read-only workflows. It distinguishes current measurements, shared capacity pools, quota, estimated versus observed recovery, protected destinations and missing evidence. Auth owns account connections; Google Accounts owns Drive browsing; Mesh owns remote transport; System Monitor owns reclamation. No automatic schedules or file mutations are enabled.

Use terminal-only `source-file-plan --file /absolute/file` and `directory-plan --directory /absolute/directory` for explicit metadata inspection. Directory scans are bounded and incomplete scans do not produce a full-directory placement estimate. Both commands request positive protection evidence from System Monitor; no reference observed does not mean inactive. `drive-browse`, `shared-drives` and `drive-scan` accept scoped account and folder inputs; see command help. `copy-drill` and `restore-drill` are terminal-only, isolated generated-data tests, not production recovery proof. The latter requires an available Restic executable. `cross-pool-drill --destination /designated/fixture-parent` verifies generated 64 KiB fixture copy and restoration across independently observed pools. Use only an explicitly approved writable fixture parent. It rejects mount roots, aliases, protected, same-pool and insufficiently verified destinations; it never accepts a production source file.

## Using this from an agent

Use `total-recall storage --help` to discover the supported commands before inspecting capacity, backup health, file metadata or placement. Prefer `--json` for machine-readable results. Treat unread, partial and estimated evidence as distinct from verified measurements. Storage owns observation and recovery previews; System Monitor owns cleanup execution, Mesh owns transport, Auth owns credentials, and Google Accounts owns Drive access. Do not treat a placement or cleanup plan as authority to move or delete files. The generated-data copy and restore drills are terminal-only, isolated checks. No raw shell commands are claimed by Storage; its manifest declares the tasks it owns.

## Development and verification

Use the declared npm lockfile (`npm ci`), Total Recall preflight, Project Manager, SSSS and the configured code-quality gates. Run `npm test` and `total-recall code-quality run --tier full`. Browser acceptance uses the existing Core Playwright dependency and cached Chromium with `node test/browser-home.mjs <core-checkout>`. The test uses the native frame contract, real read-only CLI queries and controlled failure fixtures; it is not authenticated-dashboard acceptance. The optional staged-runtime and CLI arguments allow the Core package verifier to exercise installed code.

The runtime package allowlist excludes project documentation, tests, generated agent state and local credentials. Core owns bundle synchronization and clean-install verification. Preserve the canonical checkout and local brain; never copy private state into an artifact. Publish or share only an independently verified, explicitly authorized candidate through Plugin Manager.

## Home and extension

The native Home panel is declared in the manifest and follows DESIGN.md. Use manifest-scoped read operations; keep credentials and private provider data out of routing metadata. Terminal-only actions are not available in Home. Use the existing SSSS chunk framework for future reusable blocks rather than creating a second UI registry.

The five Project Manager documents under docs/projects define full product scope, including later gated cloud providers, activity-aware safe offload, signed receipts and production recovery. A passing observation-only release does not close those later requirements.
