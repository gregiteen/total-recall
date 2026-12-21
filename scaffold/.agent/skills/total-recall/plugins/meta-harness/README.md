# Metaharness

## Quick start

Run these commands with the installed Total Recall CLI. Check candidate retrieval and routing on the local checkout.

### First workflow

```sh
total-recall meta-harness catalog --json
```

Read supported adapter IDs and the available permission categories from the catalog.

[Local CLI screenshot](docs/projects/in-progress/METAHARNESS_QUICKSTART/quickstart.png) · [Project tracker](docs/projects/in-progress/METAHARNESS_QUICKSTART/METAHARNESS_QUICKSTART_PROJECT_TRACKER.md)

### Practical workflow

Start `total-recall meta-harness orchestrate "<task>" --execute --json` with the calling harness's native background function. The command returns the verified result or a recovery hold with the original job ID. Use `watch <job-id> --json` to follow that ID through retry and completion. The daemon retries eligible holds after the provider reset and retains completed subtasks. A write with uncertain state stays queued for verification. `orchestrate` is the only job submission path; the direct worker arms are refused (see [Isolated task workflows](#isolated-task-workflows)).

Executed routes and coordination runs return the final result by default. Use `--background` to explicitly detach and get a job ID.

Run `total-recall meta-harness router-benchmark --json` from a Total Recall source checkout, or use `--core-root /path/to/total-recall` when running from another repository. Read the retrieval metrics, labels and readiness scenarios in the result. Omit `--save` to avoid creating a report record. This benchmark does not execute an agent or call a provider.

Catalog entries describe adapters. Local binaries, authentication, quotas, and a completed run are separate evidence. Dispatch or route with `--execute` can create worktrees, invoke metered coding agents, and affect the destination repository.

When Metaharness runs as root on Linux, Claude runs as a dedicated non-root Unix
account with `--permission-mode bypassPermissions`. The operator must provision
that account with a readable, writable home, install the Linux `acl` package, and
select it on that node:

```sh
total-recall meta-harness agent-user <name>
total-recall meta-harness agent-user --json
total-recall meta-harness agent-user --clear
```

Managed agents cannot change this setting. Dispatch refuses an unset user, uid 0,
an unusable home or a failed ACL grant. ACLs give the account write access to its
checkout, read access to git metadata, bootstrap files and executables, and
execute-only access to ancestor directories. Git common directories and `.git`
entries, including nested repositories, receive read-only protection after all
other grants. Agent-owned metadata and metadata symlinks are refused. Before
root runs git after the agent, the harness checks the recorded metadata's type,
identity, root ownership and exact pointer bytes, and rejects newly created nested
git metadata. A refused commit preserves the checkout for recovery. Ownership is
never changed. Git trusts only this checkout through the child process's runtime
`safe.directory` setting. HOME, USER and LOGNAME select the account; Claude still
receives its subscription token from Total Recall Auth.

Claude's MCP server gets access to the job's inbox and events under the root
brain, plus plugin source and Node. Operator questions and replies use those
files and are visible through `watch`. Tool permission responses are automatic.
MCP alert delivery requires root's Auth access. Other platforms and non-root
launches retain their existing identity and configuration.

`total-recall meta-harness router-benchmark --json` evaluates the real host
`shortlistActions -> queryCliSemanticIndex` and owner `routeTask` separately.
It reads the complete installed composable CLI library; no plugin tasks or
provider calls run. `--k 20 --repeats 3 --catalog-samples 24` are defaults.
Use `--core-root /absolute/core` to select one verified Total Recall source for both
catalog CLI and retrieval imports. The library runs as `node <root>/bin/total-recall.mjs`;
an installed runner cannot override the selection. `TR_PACKAGE_ROOT` remains the
default host and may also be needed by the owner CLI storage imports at startup.

Independent semantic, ambiguous, multi-step and unavailable cases are separate
from mechanically generated catalog-description probes. Harness cases exercise
real routing against controlled ready/inactive/quota scenarios, not live readiness.
JSON includes corpus data/version/hash, catalog fingerprint/hash, source hashes,
timestamps, individual rankings, recall@k, MRR, top-one accuracy, label coverage,
candidate reduction and typed-question UTF-8 bytes. Question bytes are a payload
size measurement, not actual provider prompt usage or token savings. Multiple
expected groups require all steps; alternatives within a group are interchangeable.
Absent labels lower coverage and remain in recall denominators.

First-call latency excludes module loading and OS cold-cache guarantees; warm
latency covers subsequent corpus passes. Catalog queries include all declared
CLI/API/MCP/nested-router capabilities; actionable shortlist measurements are
separate and exclude unsupported/inactive declarations. Missing installed surfaces
are explicit coverage gaps. Real-core declaration fixtures are correctness tests,
separate from live catalog measurements. Retrieval has no abstention or
activation-enforcement contract: refusal correctness, live execution quality,
costs and tokens stay null. Scenario refusal correctness belongs to the harness layer.

Use `--corpus cases.json` for schema-1 `{id,version,cases}` (plus `schemaVersion:1`),
with capability cases `{id,layer:"capability",surface:"cli",intent,groups:[[label]],provenance}`;
surface may also be `api`, `mcp`, or `router`. Harness cases use `layer:"harness"`,
`scenario:"ready"|"inactive"|"quota"` and `expected:["codex","claude"]` (empty
means refuse). Labels use declared IDs such as `plugin:auth:cli:status`. Legacy CLI aliases
resolve from declaration identities, never from router responses.
`--catalog-samples 0` disables generated probes.

`--min-recall`, `--min-mrr`, `--max-p95-ms` fail with exit 1 when unmet.
`--baseline report.json --max-recall-drop 0` rejects recall regression against a
matching corpus/catalog/configuration; source hashes may differ for before/after.
`--allow-catalog-change` permits changed catalogs only with the same fixed corpus
and compatible resolved label mappings. Use `--catalog-samples 0` or a fixed
external corpus to compare changing catalogs; dynamic probes remain catalog specific.
Invalid input or unavailable catalog also fails. `--save` explicitly persists the
report through the validated owner SSSS ledger and native events; normal routing
receipts are untouched. Without it the result is returned only on stdout.

Built-in and validated custom adapters share one plugin. Use `dispatch` or
`route --execute` for agent work. `runtime <agent> ...` accepts supported maintenance
commands such as `codex login status`, `hermes gateway status`, and `dsh models`.
Manage gateway services through their owning plugins. `cli-agents` is an alias
for `meta-harness`.

`total-recall cli-agents setup` connects all nine native instruction surfaces.
The declared setup operation also runs during daemon-owned plugin refresh.
Every dispatched agent receives freshly assembled Total Recall task context and
a preflight receipt. The worker requires `ready: true`. Required rules can
exceed the context target. Dispatch reuses capsule recommendations and,
when missing, supplies up to three task-matched commands from
`total-recall help "<task>" --json` and points to `total-recall help "<what you need>"`
and `total-recall <namespace> --help` for on-demand discovery. Included-plan-only
jobs skip the initial search and still get the discovery directions. Whole CLI,
plugin and composed-command inventories stay out of the job's context.

A read-only dispatch checks the repository file paths its brief names before any
agent starts. When the brief names commits, a tracked path must exist at a named
commit or at its first parent; otherwise it must exist in the workspace or at
`HEAD`. A missing path refuses the launch with `failureKind: "brief"` and the
list `missingPaths`. Set `allowMissingPaths: true` in the request only when a
named file is meant to be absent. A writing dispatch is not checked.

`docs-refresh`, `docs-ensure`, `docs-status`, `docs-read` and `docs-search` manage
downloaded official documentation rather than a list of links. Content is hashed,
bounded and refreshed after 24 hours. Maintenance uses the existing Total Recall
daemon's plugin task, attempting every stale adapter per run. Failed pages remain
visible as failures and cannot certify complete coverage; successful cached
content remains readable. `setup --node <recorded-node>` selects maintenance
placement for `maintenance`, `maintenance --models`, `maintenance --harnesses` and `alerts check` without
creating a second scheduler. `maintenance --harnesses` uses that daily placement to run the existing updater locally and
on reachable, authenticated Mesh peers. Offline peers are checked again the next day. Each peer needs an active
Metaharness installation that supports the fleet operation. Use `--dry-run` to preview the fleet, `--local-only`
or `--agent <id>` to limit scope to this host, and `--receipt` to read the last saved fleet receipt on the runner.
The updater uses each harness's own update command and records busy and externally managed installations.
Hermes is asked first, because its update restarts the gateway. The Hermes and Cursor gates run through a launcher outside the Total Recall
package, so an update of Total Recall cannot leave their fail-closed hooks without a command. Each maintenance step reports its failures. A failed
setup or gate install does not prevent documentation refresh for other harnesses.

Standalone Total Recall owner for CLI-agent discovery and explicit mesh command execution. Install with `total-recall plugin install <path-or-private-git-url>`. Installation rebuilds the plugin inventory, CLI library and connected instruction surfaces. No model account is created or selected automatically.

```sh
total-recall cli-agents catalog --json
total-recall cli-agents nodes --json
total-recall cli-agents inspect --node <recorded-node> --json
total-recall cli-agents run-command --stdin --json < request.json
```

Check adoption without launching a model:

```sh
total-recall meta-harness adoption --json
total-recall meta-harness adoption --node <recorded-node> --json
total-recall meta-harness adoption --all --json
```

The report separates native login and hook configuration from recent hook
decisions and completed managed runs. Its run evidence is historical; use the
timestamps and last attempt to see whether an agent has since stopped working.
Native hook activity alone does not prove that an agent was launched through
Metaharness. A fleet report lists offline nodes, missing CLI access, and
installed versions that cannot provide adoption evidence.

`request.json` selects one installed plugin operation, its literal arguments, a node and an agent:

```json
{
  "pluginId": "git-sentinel",
  "subcommand": "status",
  "args": [],
  "execution": {
    "agent": "codex",
    "node": "local",
    "permissions": { "read": true, "write": false, "send": false, "destructive": false }
  }
}
```

For remote nodes, supply `execution.cwd` as an explicit absolute workspace. `agent: "direct"` runs the actual installed Total Recall CLI without a model. A remote agent task enters the destination's installed Metaharness and records its receipt there. Remote access comes from recorded mesh entities and verified SSH configuration; unavailable nodes or binaries produce errors. Secrets are never accepted in an agent prompt. Existing account metadata is inspected without printing credentials or substituting provider API keys.

The four permissions are strict boolean **command-effect admission controls**. They allow or deny the selected plugin command before dispatch. They are not a network policy or an OS sandbox for every action a model might propose. Supported adapter write modes are scoped through the vendor CLI; vendor approval and sandbox defaults stay enabled. The host's authenticated authorization still applies.

The foreground `dispatch --stdin` request accepts `timeoutMs` from 1 to 540000, defaulting to 300000. Use the managed process or background execution commands for longer jobs. A Claude write request can include explicit `allowedTools` rules such as `["Bash(git status *)"]`. Native permission denials surface as failed dispatch receipts. Agent turn completion and command verification are separate fields.

Set `includedPlanOnly: true` in a JSON dispatch request to require a verified local subscription. Metaharness refuses metered bindings and preserves this requirement if included usage delays the dispatch.

A native login probe reads account metadata. A headless request can still fail if the provider rejects that login. Signed-out and expired Claude subscription sessions produce a failed receipt with `failureKind: "auth"`. Renew the subscription sign-in on the dispatch node and retry a scoped dispatch to verify execution. See [Claude Code authentication](https://code.claude.com/docs/en/iam#renew-an-expiring-login).

### Included usage

Run `total-recall meta-harness included-enforce` to limit this node's managed dispatches to included usage. Use `included-status --probe --json` to see the Claude billing bindings and read current Codex allowance without an agent turn. Codex uses the built-in ChatGPT route and requires the signed-in plan to report no paid credit.

To configure OpenRouter on this node, run `total-recall meta-harness openrouter-bind dsh <auth-key-name> --model <openrouter-model-id> --json`. Set `openRouterManagementCredential` to its Auth credential name when enabling automatic metered recovery. Metaharness verifies the actual DSH headless model and available headroom before using that binding. Automatic routing checks included plans first.

Use the Metaharness Config panel or `total-recall meta-harness configuration --stdin --json` to set operator-owned routing. The `routingProfiles` field is a JSON string. Each profile contains an ordered list of exact harness and model pairs. Supported profiles are `default`, `review`, `repair`, `quota` and `cloudroom`. A fresh install has no profiles. Runtime admission still checks the selected account, model and node.

Set `manualOrchestrationOnly` to require `orchestrate --manual --execute` for new jobs. Automatic producers and the usage queue drain do not launch jobs in this mode. Status, cancellation, and routing previews remain available.

Run `total-recall harness dispatch codex "Run pwd and report the output" --json` to see the final reply and `toolResults`. Codex, Claude, DSH, Pi, Hermes and OpenClaw report native tool outcomes, available exit codes and bounded output. OpenClaw reports `toolEvidenceError` if its gateway cannot return the run's tool results. For background jobs, run `total-recall meta-harness process logs <job-id> --json` and read `toolResults` in the completion record. Adoption receipts retain the outcomes without the output text.

For Claude Max, sign in on the execution host with `claude auth login --claudeai`. Check that Usage credits are off in the account's Usage settings. Pass `{"organization":"<orgId from claude auth status>","usageCreditsEnabled":false}` to `included-bind-claude-plan --stdin`. Metaharness prefers the bound plan and checks the native login on every turn. Keep Usage credits off on that account. Claude manages that switch and enforces the plan limits. [Claude's subscription and SDK billing](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)

Before using `included-bind-claude --stdin`, verify the Max credit grant, key hint and organization in Claude Console. Supply `keyName` (the Total Recall Auth entry), `organization`, the masked `keyHint`, `expiresAt`, `creditSource: "claude-max"`, `paidBalanceCents: 0` and false values for `autoReload`, `paymentMethod` and `invoiced`. The binding expires with the observed grant. Reverify after a key or billing change.

`usage-queue --json` lists deferred jobs. Use `usage-queue --summary --json` for a bounded, timestamped count and waiting-job preview. Use `usage-retry <id>` after the reported reset to run a replayable job through the same policy, or `usage-cancel <id>` to cancel it. Review a job marked `needsReview` in the original workspace before resubmitting it. A queued result has `queued: true` and a `queueId` and has not succeeded.

The `lessonQueueMaxAgeHours` setting defaults to six hours from submission. Expired waiting jobs record `lesson-expired`. Active attempts may finish. Managed worker tool approvals are automatic alongside the installed harness hooks.

A completed model turn is distinct from a completed plugin operation. `commandExecutionVerified` requires a successful native shell result. Direct CLI execution returns the CLI process's exit receipt. Muse preserves its actual headless JSONL log and documented process exit status. Verify accounts, provider delivery and mutations through the real runtime.

## Primary contracts checked 2026-10-14

| Adapter | Contract |
| --- | --- |
| Claude Code | [Headless](https://code.claude.com/docs/en/headless) |
| Codex | [Non-interactive mode](https://developers.openai.com/codex/noninteractive) |
| Antigravity | [Headless CLI](https://antigravity.google/docs/cli/headless/) |
| Cursor | [CLI parameters](https://docs.cursor.com/en/cli/reference/parameters) |
| DSH | [Official CLI source](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/cli/README.md) |
| Grok | [Headless scripting](https://docs.x.ai/build/cli/headless-scripting) |
| Muse | [Headless and CI](https://dev.meta.ai/docs/muse-code/extending) |
| Pi | [Official CLI reference](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/cli.md) |
| Hermes | [Official command reference](https://github.com/NousResearch/hermes-agent/blob/main/website/docs/reference/cli-commands.md) |

Cursor discovery uses `cursor-agent`; an ambiguous `agent` binary is not assumed to be Cursor. Missing installations are listed as unavailable. Unknown authentication requires explicit agent selection and remains unverified until a real run. Tests exercise literal stdin, bounded child-process cleanup, command admission, recorded SSH access, account checks and completed-result parsing. Run suites on the configured sanctioned test node.

## Isolated task workflows

```sh
total-recall meta-harness orchestrate "describe the task" --execute --json
total-recall meta-harness route "describe the task" --json
total-recall meta-harness review --staged --author <author-harness> --json
```

The orchestrator is the only entry point for job submissions. `route --execute`,
`coordinate --execute`, `dispatch`, `resume`, `fork` and `usage-retry` drive a worker
directly, so the CLI refuses them outside an orchestration with
`failureKind: submission-bypass` and exits non-zero. The refusal names the owning command.
The retired `--operator-direct` flag and `TR_METAHARNESS_OPERATOR_DIRECT=1` no longer admit a
submission; they stay recognised only so the refusal can name them. Bare
`--orchestrator-issued`, its environment equivalent, and the old migration-producer declaration
also grant no authority. Local detached children require a parent-bound handoff; Mesh submissions
require an expiring, single-use proof bound to the exact request and destination, using the existing
Auth-owned Mesh trust credential. A verified cross-process owner is recorded in the job receipt.
Older peers that do not support this protocol are refused before managed work is launched.
Trusted operator processes and Mesh credential holders remain the trust boundary; this is not an
OS sandbox for arbitrary code running with the operator's privileges.
Planning reads (`route` and `coordinate` without `--execute`), status and control commands stay
available.

A job that cannot reach a terminal receipt is surfaced, never parked silently. The orchestration
hold names its queue trigger and any unfinished branch; a recovery that cannot proceed ends the
job as `failed` with the reason and the retained `branch@commit`, and `watch --result` reports
that work in `retainedWork`.

### Reading an orchestration result

`orchestrate` returns one entry per subtask in `subtasks[]`. Each entry carries `id`, `title`,
`cwd`, `ok`, `harness`, `branch`, `commit`, `attempts`, `structured`, `gate`, `goalCheck`,
`review`, `landing`, `continuation`, `error`, `failureKind` and `recoverable`. `route --execute`
reports `branch`, `commit`, `harness`, `attempts` and `structured` at the top level instead, and a
one-subtask orchestration mirrors those same names at the top level. Read the subtask for a
multi-step job; never assume a top-level `commit`.

A `--result-schema` (or `--result-schema-json`) applies to every subtask worker, and each
subtask's validated result appears as `structured`. `--background` detaches and returns the job
ID; `--background-key` reserves that ID as `request-<key>` for an interrupted handoff. `attempts`
is a projection: attempt free text stays in that attempt's job log.

Write jobs use isolated branches. The orchestrator gives the final verdict on
the proposed landing commit. After approval, it pushes to the remote default
branch, verifies the commit there, and removes the job branch. The result records
the default-branch commit in `landing`. Resume and fork use that commit when the
job branch has been removed. A failed review or push reports the job branch and
the reason for recovery. Council assessments are read-only. Race candidates
require a passing deterministic gate, and the orchestrator lands the winner.
Unknown login state requires explicit `--allow-unknown-auth`.

Single-agent remote commands use recorded mesh access and an explicit absolute
workspace. Coordinated isolated work and gates reject unsupported remote placement;
remote worktree/gate transport remains an acceptance gap.

All agent dispatch paths, including agent-mediated plugin commands, append native
SSSS execution receipts. Actual process exit and finish metadata are distinct from
verification results; unavailable model metadata remains null. Thread operations
include list, show, create, update, close and delete, using native SSSS state.

Every review result is stored in an append-only SSSS ledger beside the thread
store. It retains the selected diff, commit, reviewer, verdict and disposition,
including failed reviews and `NO_DIFF`. `reviews --json` reads the ledger.
Deleting a thread does not remove its reviews. A failed ledger write returns
`ok: false` with `reviewStoreError` and the completed result.

`learn` reports scorecards, walls and proposals from run receipts. Routing reads
these receipts directly. The memory emit option has been removed.

`threads cleanup-fixtures --dry-run` previews the one-time cleanup of exact test
fixture titles. `threads cleanup-fixtures` applies it and stores the removed IDs,
titles, statuses, source test files and retained IDs in the same SSSS operation.
Real end-to-end job threads stay in place, including failed attempts.

Custom adapter declarations preserve scoped credentials, optional authentication
probes and HTTPS documentation URLs. IDs and paths reject traversal and symbolic
links. Credentials reach only the declaring runner through the auth store. A
changed documentation URL invalidates old cache freshness.

## Hooks in each harness

This plugin owns the adapter for each harness: how a hook call is read, how an answer is written, and where the hook is installed. Total Recall core owns the decision. It warns by default. `total-recall preflight mode` shows or changes that, and shows whether a warning can reach the agent in each harness.

`total-recall preflight install --all` installs the hook for every harness present, and maintenance repeats it. `preflight verify` reports `not wired` for Cline, which runs hooks only from plugin code that has not been built. OpenClaw also runs hooks only from plugin code, so this plugin ships one in `src/gate-adapters/openclaw-plugin/`. The installer copies it to `~/.openclaw/total-recall-gate`, registers it through OpenClaw's own CLI, and reloads it in the running gateway. A written file is not proof that a harness runs it, so check `preflight report` for decisions from a real session.

Codex skips a new hook until you trust it in `/hooks`. Native subagents are never gated.

See `docs/guides/preflight-gate.md` in Total Recall for the full table.

## Verification status

The active five-file suite and evidence live in
`docs/projects/in-progress/META_HARNESS_UNIFICATION/`. Completion requires current
owner/core suites, plugin/scaffold validation, real dashboard inspection and
recorded acceptance evidence. Fixture tests do not certify live accounts, remote
execution or recurring maintenance. The operator requires completing verification
before Metaharness runs task work.

Cloudroom setup material remains under `cloudroom/`. Its plugin implementation
follows this foundation and requires its own current audit and plan.

### Installed and standalone verification

Use the installed plugin for CLI execution and maintenance. The repository has a pure planning capability under `capability/`. The current manifest does not declare it for vendoring. See the [Metaharness tracker](docs/projects/in-progress/META_HARNESS_UNIFICATION/META_HARNESS_UNIFICATION_PROJECT_TRACKER.md) for current package, execution and hook acceptance.

## Default Chat

Open **Metaharness** from the dashboard's Plugins folder to select and save a
default harness. The Chat drawer uses that default with the selected brains.
Customize the native Home in `DESIGN.md`. The owner blocks in `ui/chunks/`
cover execution, routing, usage, documentation, maintenance and run evidence.

`total-recall meta-harness chat-default codex --json` sets the host's default
Chat harness. Choose an adapter from the catalog or from the choices returned
by `total-recall meta-harness chat-target --json`. The default applies to every
brain selection.

For example, `total-recall meta-harness chat-target --brains global,project:docs --json`
returns the chosen harness and draft context for those two brain IDs. A Codex
target opens a native draft that the operator can review before sending. Other
harnesses can use an explicit HTTPS launch URL configured with `--url` and
copyable context. Use a launch URL without embedded credentials, a query, or a
fragment. Omitting `--url` selects the adapter's built-in handoff, if available.

## Using this from an agent

Send work here to run it in another agent harness, or to find out which harness should take it. Native subagents are separate and never need this.

```bash
total-recall meta-harness orchestrate "<task>" --execute --json
total-recall meta-harness route "<task>" --json
total-recall meta-harness status
total-recall meta-harness docs-search --agent <agent> --query "<terms>"
```

Submit every job with `orchestrate`. A direct `route --execute`, `coordinate --execute`,
`dispatch`, `resume`, `fork` or `usage-retry` is refused with `failureKind: submission-bypass`
and a message that names `total-recall meta-harness orchestrate "<task>" --execute --json`.
Agents that submit for Greg enter through Project Manager, which resolves the owning project and
submits that brief to the orchestrator.

Raw commands this plugin owns: direct harness runs such as `codex exec`, `claude -p`, `agy -p` and `dsh --profile headless`. It also declares the router, so the gate points agents at `route` once per task.
