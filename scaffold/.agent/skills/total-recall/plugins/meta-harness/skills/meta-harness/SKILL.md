---
name: meta-harness
description: Discover, route, coordinate, review and run coding agent harnesses through Total Recall across mesh nodes.
version: 0.5.29
repo_scoped: false
---

# Metaharness

Fleet maintenance limits each harness to two minutes and verifies its version before reporting it current. A single-harness run with `--agent` can use the full maintenance budget.

Coordinates coding agent harnesses across mesh nodes. `cli-agents` is an alias of `meta-harness`. Run `total-recall meta-harness --help` for flags.

## Rules
1. **Believe the status words.** `ready` was proved by a login probe. `unverified` has no probe, so only a completed run proves it. `needs_auth`, `blocked` and `exhausted` cannot take work; the reason is in `quotaNote` and in `excluded`.
2. **No figure without a source.** `benchmarks` shows only fetched figures with their source and time. A dash means nobody measured it. Adapter quality and cost scores are configured priors, not measurements.
3. **Code is written through `route --execute`, `coordinate --execute` or race**, each on its own `meta-harness/...` branch. Nothing merges into your branch; review it and merge it yourself. `dispatch` keeps edits only with `permissions: {"read": true, "write": true}`; without it the agent works in a disposable checkout and its edits are discarded. The first line dispatch prints to stderr says which (`edits`).
4. **Use the calling harness's native background function.** Give it `total-recall meta-harness orchestrate "<task>" --execute --json` as one command. The command returns the final result and exit status to that background task. Executed `route` and `coordinate`, and `dispatch`, `fork` and `resume`, also return terminal results by default. `--background` (or `--background true`) explicitly detaches for callers that need only a job ID; `--background false` stays attached. `dispatch --stdin` reads JSON `{agent, cwd, prompt, timeoutMs?}`. An attached or remote dispatch runs 5 minutes and a local detached one 60 minutes unless `timeoutMs` changes it; the limits are 90 minutes for a detached or terminal/background-task call (the host passes its timer as TR_PLUGIN_TIMEOUT_MS) and 9 minutes otherwise. Pipeline implementer stages run up to 60 minutes and other stages 15. `resume` and `fork` keep the saved job's deadline, and `--timeout-ms` overrides it within the same limits. Use `cancel <job>` to stop a job and preserve changed work on its branch.
5. **Check the outcome, not the status word.** `running` says the process is alive. A job whose process is gone reads `failed` with `failureKind: lost`. Work is done when the result is `ok`, the branch holds the commit and the gate passed.
6. **Cost and circuit breakers.** dsh, hermes and other metered harnesses bill per token, and `route` warns when it picks one. Before every `dispatch` and `reasoning` run, and in `alerts check` (every 5 minutes), the breakers stop background work above 15 internal agent launches in 15 minutes, 40 background agent launches in 15 minutes (a job's own record and a run that never launched an agent do not count), or 15M new background tokens in 1 hour (cache reads are not counted, because they re-read context already paid for). The operator's own sessions never trip them.
7. **Billing is a policy, never a fallback.** With included usage required, automatic routing uses only subscription harnesses and never moves to paid use. To run a metered harness on purpose, name it: `route "<task>" --execute --agent dsh`. It runs alone, does not escalate to another harness, and still passes every admission check.

## Commands
- `router-benchmark [--k 20] [--repeats 3] [--catalog-samples 24] [--corpus file.json] [--min-recall 0.8] [--min-mrr 0.5] [--max-p95-ms 1000] [--baseline report.json] [--max-recall-drop 0] [--save] --json`: measure actual host capability retrieval separately from owner harness readiness scenarios. No provider or plugin tasks run. Explicit save creates an owner SSSS report/event, separate from execution receipts. API/MCP/router cases and capability refusals are unsupported until the production router supports them.
- `status`, `inspect --node <id>`, `upstream`, `changelog <agent>`, `catalog`, `nodes`: what is installed, signed in and current.
- `quota [--node <id>]`: readiness, measured usage and walls, OpenRouter balance, and memory across the fleet.
- `benchmarks`: pricing, Artificial Analysis indices, SWE-bench Pro, and pass rates from this machine's receipts. Refresh with `maintenance --models`.
- `maintenance --harnesses [--agent <id>] [--dry-run]`: update each installed harness with its own update command (claude, codex, agy, grok, cursor, hermes, pi, cline, openclaw; dsh through npm, forward only), daily on the maintenance node. Hermes is asked first with `hermes update --check`, because its update restarts the gateway. pi, cline, openclaw and dsh wait while a copy is running (`busy`), and a pinned runtime is left to its installer (`managed`).
- `route "<task>" [--jev] [--model <id>] [--agent <id>] [--prefer-local|--prefer-frontier] [--allow-unknown-auth] [--execute [--gate] [--tier fast|full|remote] [--wait]]`: pick a harness; with `--execute`, run it on its branch and escalate on failure. `--agent` runs that harness only. A Codex model must be on the signed-in account's own list; when Codex's configured default is not, Codex is excluded with the reason until the default changes or `--model` names a listed one.
- `coordinate "<task>" --mode pipeline|council|race [--execute] [--gate] [--auto-review] [--allow-same-family] [--background]`: without `--execute` it only reports the plan and its blockers.
- `decompose "<task>"`: the stages and which ready harness takes each.
- `review [<git-range>] [--staged] [--author <id>] [--reviewer <id>] [--thread <id>]`: review by another model family. `NO_DIFF` means there was nothing to review.
- `dispatch --stdin [--background]` accepts a JSON request with `agent`, `cwd` and `prompt`. Set `includedPlanOnly: true` to require a verified local subscription through dispatch and quota replay. Local background callers can supply a unique 32-character lowercase hexadecimal `backgroundKey` to recover the same job receipt after an interrupted handoff.
- `cancel <job>`: stop a running local job by ID prefix or log path. Wait up to 60 seconds for its cancelled result. Finished and unknown jobs return an error. Use `watch <job>` to read progress.
- `reply <job> "<text>"`: steer the running turn or answer its oldest question. `approve <job> <request> allow|deny` answers an approval. Native requests and MCP requests use the same approval policy.
- `watch <job> [--node <owner>] --json`: query the active attempt or terminal failure locally or across the mesh. Use this for an explicit status request. Native background tasks deliver completion to their originating session.
- `interrupt <job>`: stop the current turn and keep its session for `resume`. `goal <job> "<text>"` replaces the running job's goal.
- `fork <job> [--at <turn>] [--background]`: start a new job from the session history on a new branch. Selected turns require native support. `resume <job> "<text>" [--background]` continues a finished session on its saved branch. Both commands keep the parent's history.
- `route`, `coordinate` and `dispatch` accept `--goal`, `--max-turns`, `--max-budget-usd`, `--max-tokens`, `--result-schema <file>`, `--approvals auto|operator|rules` and `--question-timeout-ms`. Dispatch accepts the same fields in camelCase in its stdin JSON (`approvalPolicy` selects approvals). The default goal is the task. Completion requires a separate goal check with concrete evidence. File changes alone do not prove completion. A limit fails the job without escalation. Structured results get one correction turn if validation fails, and the goal check gets the same single correction turn before the job fails. A result or goal reply may be bare JSON or exactly one fenced JSON block, with or without prose around it; no JSON or more than one block is invalid. The goal check carries optional `notes` for unfinished work outside this goal (Codex receives a strict copy of every output schema, with all properties required); notes never fail a job, while a non-empty `remaining` still does.
- `mcp [--approvals auto|operator|rules] [--question-timeout-ms <ms>]`: serve the job's `ask` and `approve` tools over stdio. Metaharness configures this server for Claude and Codex. `watch <job>` includes capabilities, usage, plans, diffs, hooks, model reroutes and waiting requests.
- A routed change gets a review from another model family after its gate and before its push. A blocking finding or an unreadable review stops the push. The job result contains the review.
- A token or USD cap requires measured usage. A harness that cannot report the required usage fails with `failureKind: limit`. A zero USD cap starts no agent turn. Goal checks and JSON corrections count toward job limits. JSON Schema assertions outside the portable validator's supported set fail validation. For DSH only, each `status`/`step_end` frame carries that step's own usage, which is summed across the run (cached input is reported separately and not counted) and checked after every step; `turn_end` counts one turn and `tool_call` starts a step named by its tool, while `tool_result` still ends it. Other harnesses are unchanged.
- `reasoning-config [--agent <id>] [--model <model>] [--max-usage-percent <1-100>] [--enable <id>] [--disable <id>]`: the harness and model for background reasoning such as lesson reviews. With nothing configured, background reasoning is refused; it never falls back to adapter order. Codex reasoning is held, with no model call, while Codex usage is at or above the threshold, and callers retry after 30 minutes. A harness with an operator OpenRouter binding (`openrouter-bind`) may be listed and is billed through it. No flags shows the saved file and the effective order. Rule compaction uses included-plan reasoning only. Each rewrite and verification pass has its own one-turn job.
- `threads list|show|create|close|delete`, `learn`, `alerts check|test [--dry-run]`, `adapter list|add|remove`.
- `reviews`: read the durable review ledger, including selected diff, commit, reviewer, verdict and disposition. Thread deletion does not remove reviews.
- `threads cleanup-fixtures [--dry-run]`: one-time cleanup of exact test fixture titles. The atomic SSSS record lists removed and retained IDs. Real end-to-end job threads stay in place.
- `adoption [--node <id> | --all]`: inspect native gate activity and real managed run receipts separately from installation and login.
- `docs-status`, `docs-refresh`, `docs-search --query <q>`, `docs-read`, `maintenance`, `setup`, `runtime <agent> <maintenance-command>`. Use dispatch for agent tasks and the service owner for gateway changes.

`setup --node <recorded-node>` places documentation maintenance, model maintenance
and quota alerts through the existing daemon. The `maintenance` placement owns
official documentation. Peers use `docs-status`, `docs-read`, and `docs-search` to
query that source through the mesh. Maintenance reports setup, gate, and documentation failures separately.
It also removes job records whose files are all older than 30 days, except jobs
whose process is still alive, so `watch`, `cancel` and `continue` cover the last 30 days.

Managed Codex jobs save resumable history in the `metaharness-jobs` directory under
the native Codex home, outside the interactive chat list. Use Metaharness `watch`,
`resume` and `fork` for those jobs. Internal reasoning sessions remain ephemeral.
Included-plan reasoning budgets reserve space for the full Total Recall startup
capsule. The reasoning allowance, one-turn limit and usage controls still apply.

- `orchestrate "<task>" [--orchestrator <id>] [--execute] [--auto-review] [--gate] [--allow-same-family] [--wait|--background]`: the default for project work. It fans out subagents and returns their verified result to the caller.
- `process <action> [target] [task] [--node] [--cwd] [--name] [--tools] [--setting-sources] [--model] [--tail] [--read-only] [--no-detach] [--allow-unknown-auth]`: manage owned agent processes with SSSS lifecycle records.
- `run-command` (JSON on stdin): run an explicit plugin command through the selected agent and node.
- `chat-target --brains <list>`, `chat-default <adapter> [--url <url>]`: the default Chat harness for the selected brains.
- `priority-cache [--add <checkout>|--remove <checkout>]`: operator only; show or change prioritized checkouts.
- `included-status [--probe codex]`, `included-enforce`, `included-bind-claude`, `included-bind-claude-plan`, `included-bind-claude-token --key <name>`, `included-bind-agy`, `openrouter-bind <agent> <key> --model <id>`: the billing policy and its evidence. Operator only. `included-bind-agy` lets Antigravity run on the signed-in personal Google plan (Free, Pro or Ultra); a bound run is launched with the plan forced and with no Google API key or Cloud project in its environment, and it is refused while Antigravity's saved settings select an API key, paid AI credits or a Cloud project.
- `usage-queue`, `usage-retry <job>`, `usage-cancel <job>`: jobs waiting for included usage.
- `usage-reconcile [--apply]`: preview or archive expired internal reasoning records that have no replay request. Their originating workflows own future retries.
- `agent-user [<name>|--clear]`: the non-root user Claude runs as when Metaharness runs as root on Linux.
- `docs-ensure [--agent <id>]`, `docs-sources`, `docs-read --agent <id> --url <url>`: refresh missing documentation, list approved sources, read cached pages.

Other options: `watch --tail <n>`; `reply|approve|interrupt|goal --local-delivery` (set by remote delivery, not by hand); `learn --void <id> --reason <text>`; `alerts check --threshold <percent>`; `threads --title --summary --status --platform --branch`; `review --allow-unknown-auth`; `coordinate --allow-unknown-auth`; `router-benchmark --core-root <path> --allow-catalog-change`.

Use `--timeout-ms` on route, coordinate, orchestrate or review to bound a remote operation. The calling harness also needs a background-task deadline long enough for the command.

## When something fails
Read `failureKind` on the result. `lost`: the process died without a result; read its branch and events, then run it again. `circuit-breaker`: a breaker stopped it; the message names the limit. `model`: the harness cannot run that model. `limit`: a cap was reached, or the harness cannot report the usage the cap needs (DSH reports no USD). `quota` carries `resetsAt`, and routing avoids that harness until then. `auth` and `not-ready` mean the operator must sign in or install something. These do not count against a harness's pass rate; `agent` and `gate` failures do.
