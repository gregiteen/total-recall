---
name: total-recall
description: Operate Total Recall memory, instructions, plugin discovery and runtime; route auth/secrets, OpenWiki, CRM and mesh work to their owning plugins.
metadata:
  version: "3.39.1"
  source: total-recall-brain
---

# Total Recall

**Lesson Review & flagging.** A Lesson Review agent reads every session transcript to capture patterns, facts, rules, skill gaps, command gaps, and unresolved problems. Use `total-recall flag "<problem>" [--fix "<how>"]` to queue follow-up fixes for any problem found outside your current task so Metaharness resolves it through the owning repository's protocol.

Run `total-recall --help` first (source checkout: `node bin/total-recall.mjs --help`). Run `total-recall context "task description" --action read,edit,test` before action; read the complete capsule and require `ready:true`. Each applicable rule is delivered as independently verified concise wording or its full original. Capsule size targets never limit rule delivery. Use `total-recall rules concise --status` for coverage. Refresh when the task, action, project, rules or skills change.

## The preflight hook

Every supported harness runs the same gate: its hook calls `total-recall preflight gate --harness <id>` before a tool call and can **block** the tool. A blocked tool means the gate is enforcing a rule, not that the tool is broken. The gate enforces:

- **The receipt.** Run `total-recall tr-preflight --ack --task "<task>" --action read,edit,test` as a standalone command and read everything it prints. Until the session has acknowledged for this repository, working tools are denied. Reads, search, plain Total Recall commands and the preflight/context/rules repair commands stay open.
- **The named task.** An acknowledgment is for the task you named. When the user sends a new instruction, or the action or repository changes, acknowledge again for the new task. Compaction or a cleared session voids it.
- **The rules and skills.** The capsule is the rules for this task. Read all of it. A skill whose rules the session has not received blocks its command until you run `total-recall context --skill <id>`.
- **The project documents.** Editing a file is denied until the session has read the owning project's documents — `docs/projects/<state>/<PROJECT>/` AUDIT, PRD, ARCHITECTURE, DEVELOPMENT_PLAN and PROJECT_TRACKER. Reading one of them satisfies it. At commit time the git plugin also refuses a commit that changes code but leaves the project documents untouched.

A receipt lasts 30 minutes and is per session and per repository. When a tool is denied, the reason names the cause and the exact command to run: run that command, do not retry the blocked tool. A warning does not block; it states a fact about the call. The gate never locks you out of repair.

### How the gate treats shell commands

Many raw shell verbs are refused and steered to their owner: `grep`/`rg`/`ag`, `cat`, `ls`, `find`, `sed`, `awk`, `npx`/`npm`/`pnpm`, `git grep`, `ssh`/`scp`/`gh`, and inline interpreter scripts (`node -e`, `python3 -c`). Use the owning command the denial names.

- **An exact search of tracked files** is `total-recall fs grep "<text>" [paths]`. Run it as its own command, with nothing piped, chained or redirected after it: no `| head`, no `2>&1`, no `;`, no `&&`, no `>`.
- **The same rule applies to a `cd <dir> &&` prefix.** `cd <dir> && total-recall fs grep "<text>" [paths]` is allowed; add a pipe or a redirect after it and the whole line is refused.
- **The `git` owner search** is `total-recall git -c grep.fallbackToNoIndex=false grep … -e '<text>' -- [paths]`, also standalone.
- **Consult before sweeping.** A repository-wide search needs a recent consult first: `total-recall recall "<topic>" --local` or `total-recall openwiki hubs --json`.
- **A refusal is not a retry loop.** When a denial says the line was composed, remove the composition and rerun the command alone — do not retry the piped form and do not reach for another search tool.

Before designing, planning or briefing any build, including a Metaharness dispatch, run `total-recall plugin library` and `total-recall <plugin> --help` for every plugin that could own part of the work. Reuse the owning plugins and name them in the brief; never hand-roll what one owns. The `--help` plugin list and the preflight "Commands for this task" index are partial hints, not the inventory.

For any fact about an agent harness (settings, hooks, CLI flags, memory, permissions), search the cached official documentation first: `total-recall meta-harness docs-search --agent <id> --query "<text>"`, then `docs-read`. `docs-status` shows freshness. Use the web only when the cache lacks the answer or is stale.

Total Recall is working memory and the operation toolbox. Before decisions about credentials, nodes, agents, configuration or earlier user instructions, run `total-recall recall "topic"`. Canonical memory is SSSS Markdown; writes use validated CLI or kernel operations. Never search, edit or copy vault files directly. Derived indexes and compiled instruction surfaces are disposable.

## Route the work to its owner

| Work | Owner and discovery | Read when needed |
| --- | --- | --- |
| Remember, recall, context, compile, dream, proposals, vault | Core portable memory and SSSS contracts | [Memory and instructions](references/memory.md) |
| Credentials, passwords, sessions, passkeys, PATs, encryption, rotation, projections, sync | `total-recall auth --help`; `auth secret --help` | [Auth and secrets](references/auth.md) |
| Documentation hubs and graph ingestion | `total-recall openwiki --help`; `openwiki hubs --json` | [OpenWiki](references/openwiki.md) |
| Nodes, access, enrollment, control server, presence, dispatch | `total-recall mesh --help` | [Mesh](references/mesh.md) |
| Install, author, configure and run plugins | `total-recall plugin --help`; `plugin list --json` | [Plugins](references/plugins.md) |
| Machines, networks, fleet audits and verified hardening | `total-recall security status --json`; owning plugin skill | [Security](references/security.md) |
| Runtime, tests, repair and release evidence | `startup check --json`; owning repo skills | [Operations](references/operations.md) |

Auth ships with the scaffold and owns secret storage, password/session operations, passkeys and PAT lifecycle. See the auth reference for explicit legacy migration, stdin password setup and encrypted uninstall preservation. Core has no secret implementation or legacy execution fallback. Plugin operations require their declared owner. Missing/invalid plugins, failed decryption, failed provider checks and unavailable peers must produce explicit failures. Do not substitute ambient environment credentials, another store, another brain, synthetic topology, or a successful UI badge.

Every capability's implementation, UI, configuration and tests belong to its plugin repository. Core hosts generic loading and memory contracts. An auth manifest declaration is not proof of runtime credential routing; inspect real reads, writes and setup flows. Keep device facts in SSSS entities, never product constants.

## Maintain the documentation during the work

Update the project's AUDIT, PRD, ARCHITECTURE, DEVELOPMENT_PLAN and PROJECT_TRACKER before implementation; append timestamp, actor, action, failures and verification to the final Action Log. Keep project status in progress while required work remains.

Use OpenWiki as part of the workflow: inspect hubs before architecture work, update relevant Markdown hubs from owning source, and ingest with `openwiki ingest <directory> --project` after reviewing the diff. A missing hub directory means missing documentation, not an indexed wiki. Check the CLI import count, errors and exit status; validate retrieval afterwards. Never claim a health probe proves indexing or completeness.

Update this skill and relevant references whenever behavior changes, including OpenWiki, auth/secrets, CRM and plugin boundaries. Synchronize the entrypoint and references into `scaffold/.agent/skills/total-recall/`; publish the same sources through the repository's skill tooling when authorized. Keep detailed procedures in the linked references, not an obsolete second master manual. Record implementation, tested source, package, release, deployment and live provider evidence separately. A version string or configured task proves none of those outcomes.

All suites and quality gates run in background on the configured sanctioned test node. Read its resolved access through Total Recall, verify source identity, inspect actual logs/exit status, clean fixtures and owned jobs. Keep local and cloud brains separate. Deployment and publication require their applicable authorization and owning skills.

Lesson reviews and rule delivery follow the same discipline. A review older than the configured staleness window is archived and re-reviewed against the current HEAD of its owning repository before any finding is acted on, and stale lesson-review and lesson-fix tasks are audited against that HEAD when capacity allows. A chat that already holds a receipt can acknowledge updated applicable rules and continue in the same session without a fresh chat, while mandatory acknowledgment, delivery of the current rules before work and per-chat receipt isolation stay intact.
