# Runtime, quality and maintenance

This is the maintained operations reference for Total Recall 3.39.1 source. Core owns portable memory/instructions and generic plugin contracts. Auth/secrets, OpenWiki, CRM, mesh and other product capabilities belong to their plugins. Use the main skill's owner table for procedures; this file no longer contains a second obsolete master manual.

Run `startup check --json`, `status --json`, `daemon status`, and relevant plugin status/help. Check configured backend health, authenticated instructions access, selected project/brain, daemon identity, SSSS tooling and freshness separately. A listening port or process is not health. `startup ensure` starts only configured managed stopped services; preserve running/unknown/foreign services. Scope/auth failures are not transport retries.

Startup, status and `/health` distinguish strict local process identity from the background worker explicitly pinned through Mesh. A delegated worker needs matching owner configuration and healthy owner readback; credentials are never forwarded and another delegated response cannot prove ownership. Uncertain placement and conflicting local processes remain failures. `/health` returns immediately from live local process evidence and cached background placement/peer observations; cold or stale placement stays degraded while server readiness remains separate. Peer probes send no credentials or redirects, use a loop-breaking local-only marker and retain a 10-second per-attempt WAN deadline. Startup and status request a fresh observation. This reports worker readiness, not cross-brain synchronization.

Status and doctor ask the port in this host's `brain.json`, never a fixed 3000. The installed command and the server are often two installs (a system service runs from its own checkout), so status names the server as the owner of a daemon it started when that server reports the same PID and entry as running; lifecycle commands keep the strict check and still refuse another install's daemon. `connect <client>` relinks a link of its own that no longer reaches the compiled surface; a generated file is rewritten only with `--force`. `connect` refuses an option it does not know and has no dry run.

`startup check` and `brief` also show what needs attention without affecting readiness: a dashboard bundle older than its frontend sources, and each installed plugin's `startup_check` (for example the git plugin's `unmerged`: branches and worktrees whose work is not in the default branch). Act on those lines; land or report every branch and worktree `total-recall git unmerged` lists before ending work. A server running from a source checkout rebuilds a missing or stale dashboard in the background, keeps serving the current bundle until the new one is complete, never installs dependencies, and reports its state in `/health` `dashboard`.

Before tests/build/release, read the owning test/code-quality skills and actual repository config. Use the sanctioned remote test node, resolved by Total Recall. Run one background checker at a time; honor live locks and never delete another job's lock. Hash/synchronize the exact tested sources, inspect raw completion and exit status, and clean owned test fixtures/jobs. Run full suites for significant changes. Browser mocks do not certify live provider delivery. Never infer publication from a local version bump, a package build or a wrapper exit.

Use the five project files plus source OpenWiki hubs throughout work. Append timestamped actions/failures/verification to the tracker's bottom Action Log. Keep implementation, tests, gates, package, release, deployed source and live evidence distinct. No deferred required work without the user's instruction.

For skills, discover `skill --help`, preserve repository ownership, update entrypoints and relevant references, synchronize scaffold, validate links and command ownership, then refresh context. Never copy a personal memory vault into a scaffold/package or between local/cloud brains.

`skill refresh-platform <id> --global` or `--repo <existing-root>` previews an immutable maintained platform distribution while preserving authored wrapper content and live brain state. Apply only with `--apply --source-hash <reviewed-plan-hash>`. Global scope resolves the configured shared skills anchor; repository and descendant links remain restricted. A pending interrupted refresh is recoverable through the same pinned command; do not delete its receipt or lock. This operation does not replace the whole global skills directory or initialize missing installs. Refresh locks use exclusive generations and recover dead or reused process IDs without removing a live holder. Do not mix refresh callers from releases before and after this lock protocol.

Publication/deployment use the owning push/deploy procedures when authorized. Shared production services require staged health-checked zero-downtime switching and rollback. Do not use a generated restart command as permission to interrupt a serving process.

## Global storage and home orchestration

Use `brain status` to check the current project and physical global storage. Preview `brain relocate-global <dir>` before adding `--apply`. The destination must be a new private directory outside Git on the same filesystem as home. The home skills path links to the relocated tree. Keep repository brains in their own directories.

Run normal preflight from home for global orchestration. Pass a repository working directory when routing repository work through Metaharness. Use `plugin copies` to audit old project copies of shared defaults. `--apply` deletes verified bundled matches. Add `--archive-stale` to retain differing older copies in the replacement archive and use the shared versions.

## Optional developer API

The full server's `/v1/invoke` requires a named auth-owned PAT with a literal `invoke:full` or `invoke:restricted` mode; legacy wildcards and dashboard sessions do not opt in. Full mode requires full grants throughout the issuer chain and intentionally grants trusted host administration, including auth-owned credentials and nested owner execution. Do not describe it as a sandbox or give it to a restricted consumer to bypass a denial.

Restricted `ssss.read` additionally requires `ssss:read` and `brain:server`, uses local server-brain retrieval and spends no provider credits. Restricted `ssss.write` requires `ssss:write` and `brain:server` and creates descriptive facts only through the shared memory owner with generated create-only paths, exact schemas and generator-free local indexing. The same owner supports local `remember fact "content" --confined-fact`. Arbitrary mutation metadata, rule categories, CLI/plugin/composed execution and paid decisions remain unavailable. Capabilities omit denied operations. Fresh role/issuer/expiry/revocation checks, controlled child environment, filesystem permissions, concurrency/time/output bounds and validated SSSS execution audit apply. Mutation errors preserve known commit/index state or report unknown commit state after interruption; effects already committed cannot be rolled back. Provider quotas, broader owner adapters and the complete API/launch journey remain separate acceptance work. Read the shipped `docs/reference/cli-reference.md` developer API contract before migration or execution.

## Uniform dependency updates

`total-recall update --global-packages --apply` updates the machine's installed
CLIs without pinning project consumers. The updater installs into a private
prefix, verifies the staged CLI and its executable files, then exchanges the
installed directory on macOS or Linux. Existing bin links keep their paths.
The exchange uses Python 3 and the filesystem's atomic rename exchange. A
staging error leaves the old package available. Core also executes local SQLite
and bcrypt probes against the actual package dependencies before and after
exchange. If a native dependency fails, the updater rebuilds only its exact
version when the staged Core manifest explicitly approves that script. It can
repair a broken same-version install, never widens the global npm script
policy, and rolls back if post-exchange verification fails. Set `TR_UPDATE_EXCLUDED_ROOTS`
to a JSON list of absolute workspace paths to omit those roots and their
descendants from an explicit propagation run.

Project registration automatically creates and records its stable UUID through the existing identity owner. Malformed/non-object identities are preserved and fail explicitly; provisioning failure must not register an incomplete fallback. `project-id --all` is for legacy reconciliation, not a required step after ordinary registration.

Restricted memory also accepts `project:<uuid>` with the effective auth scope `brain:project-<uuid>` plus its read/write scope. Use existing brain registration/on/off, project-id and auth-key commands. Only registered, enabled, canonical identity-matched brains execute; discovery lists granted usable IDs, never paths. Running work pins and revalidates that binding; removal, disablement or identity/path changes stop continuation. Project-only keys have no implicit server access. Writes retain the closed descriptive fact schema and validated SSSS owner.

Full-mode `decision.run` and `decision.predict` execute the installed owner in bounded children, with auth-owner credential resolution inside the child. Timeout, output overflow, client disconnect and revoked authority terminate local continuation. Decision failure envelopes suppress child diagnostics; credential/provider failures are explicit. Cancellation cannot reverse accepted remote billing. Spending quotas and broader restricted adapters remain separate acceptance work.

Use `total-recall update --all-brains` to plan both SSSS and Total Recall updates across registered brains, installed plugin owners and nested consumers. Add `--apply` to pin the resolved published releases, refresh npm/pnpm locks and verify actual package resolution; `--json` returns per-consumer results and failures. Extra roots use repeatable `--repo` or `TR_SYNC_REPOS`. Every consumer owns a local installation: a shared node_modules link is detached without mutating its former target and restored on failure. A plugin checkout linked into a brain but not registered as a project is only installed on that machine: its dev dependencies are skipped and reported as `shared_install` (it runs under the shared install, which the global and source updates verify), and its runtime dependencies update with `--omit=dev` without writing package.json or the lockfile. Missing versions, unsupported managers, newer previews and verification mismatches fail explicitly. This updates local dependencies; it does not deploy services or merge brains.
