# Executed-evidence notes — task-2 (queue-ops)

Scope: `.tmp-lr/queue/` only. Vault and queue mutation only through the owning CLI.
No queue `.md` file, `src/**` file, or another teammate's `.tmp-lr` folder was written.
Preflight receipts: project dir and `/Users/gregoryiteen/.agent/skills/total-recall` (global brain dir), both `ready:true`.

## 1. What was executed, and what was not

**Executed in the first pass (ledger build): 0 work items.** No `total-recall task retry`, no `total-recall task cancel`, and no executor run was issued while the ledger was built.

**Executed after explicit lead approval (see §5):** one `task retry` probe (`rule-concise-72f9a6bf5e28ede5`) and one `task prune --apply` in the project brain (2 items cancelled). Both are recorded with read-back in §5.

Why the first pass executed nothing:

1. **Every retryable item is stale.** 126 of 126 Lesson Review / rule-curation items are >= 30 minutes old (only `rule-concise-72f9a6bf5e28ede5` was inside the window, at ~5 minutes). Greg's standing rule (recorded as `LESSON-STALE-30M-01`) makes cancel + re-review against current code the correct action for stale items — not retry. Nothing may be cancelled until the T1 capability is live, so the compliant action set was empty.
2. **The installed runtime could not complete a review.** The running package `/opt/homebrew/lib/node_modules/total-recall-brain` (v3.52.24, `lesson-models.mjs` mtime 2026-12-07T12:22) still requires a pinned agent model and throws exactly the observed error. Any retry fails again and burns a fresh retry budget.
3. **Owner-side blockers remained open** for the non-model failure classes (Metaharness activation, skill-manager gap config, code-quality landing).

Read-back counter used for the ledger (independent of the earlier summary): `total-recall task list --status failed` returns **95** global slugs, of which 93 are lesson-scope and 2 are `rule-concise`; `task health --json` reports **5** global pending and **27** project pending.

## 2. Command evidence (real output)

### 2.1 Global brain — `total-recall lessons status --global` (cwd `/Users/gregoryiteen/.agent/skills/total-recall`)

```json
{"brainDir":"/Users/gregoryiteen/.agent/skills/total-recall","paused":false,"heldUntil":null,"fixHoldPaths":[],
 "queue":{"pending":5,"inProgress":0,"failedCount":93,"failedTasks":[...93 entries...],"cancelled":0,"failed":[]},
 "placements":{"pending":19,"saved":7,"conflict":3,"submitted":9,"draft":1},
 "operatorQuestions":[{"placementId":"75f80935b1382923561694bdb7a9f951fe530aa737b248a8b1965bc67dea24a1",
 "slug":"lesson-rule-e355b2da4b160335","question":"Which instruction should apply: draft [lesson-rule-e355b2da4b160335] or the existing instructions [never-use-github-actions]?"}]}
```

Captured verbatim in `raw/global-lessons-status.json`. A repeated plain-text listing confirmed the report is stable, not a one-off.

### 2.2 Project brain — `total-recall lessons status` (cwd `/Users/gregoryiteen/github/total-recall`)

```json
{"brainDir":"/Users/gregoryiteen/github/total-recall/.agent/skills/total-recall","paused":false,"heldUntil":null,
 "fixHoldPaths":[],"queue":{"pending":26,"inProgress":0,"failedCount":0,"cancelled":0,"failed":[]},
 "placements":{"submitted":1},"operatorQuestions":[]}
```

Captured in `raw/project-lessons-status.json`.

### 2.3 Queue-authoritative counters — `total-recall task health --json`

Global (cwd global brain dir):

```json
{"pendingCount":5,"queueDepthThreshold":100,"queueDepthWarning":false,"perKind":{"lesson-fix":5}}
```

Project (cwd project):

```json
{"pendingCount":27,"queueDepthThreshold":100,"queueDepthWarning":true,"perKind":{"skill-gap":26,"onboarding-interview":1},"overBound":["skill-gap"]}
```

**Anomaly for the owner:** the project brain reports `queueDepthWarning: true` with `pendingCount: 27` against `queueDepthThreshold: 100`. The warning does not match the threshold or `overBound:["skill-gap"]`; worth a look in the owning core.
**Count reconciliation:** `lessons status` counts 26 project pending because it counts lesson-scoped executors only; the queue holds 27 (`onboarding-interview` is the extra). The same filter explains 93 vs 95 failed in the global brain (`rule-concise-72f9a6bf5e28ede5`, `rule-concise-b7b2721da3c6fe82`).

### 2.4 Per-row read-back — `total-recall task show <slug>`

127 rows, one `task show` call per slug, run from the owning brain directory. Captures: `raw/global-tasks-all.json` and `raw/project-tasks.json`; the two audit-discovered tasks are in `raw/global-extra-failed-tasks.json`.

Representative outputs:

`lesson-fix-1eb7156a5e2f53a5` (global, failed):

```json
{"slug":"lesson-fix-1eb7156a5e2f53a5","status":"failed","created_at":"2026-12-07T19:01:08.172Z",
 "retry_count":3,"executor":"lesson-fix","kind":"maintenance",
 "payload":{"cwd":"/Users/gregoryiteen/github/portfolio-site", "...":"..."},
 "last_error":"Lessons needs an explicit Metaharness model approved in the AI Models total-recall/lessons profile."}
```

`lesson-fix-2dc4ce20e5b125a4` (global, pending, multi-day hold):

```json
{"slug":"lesson-fix-2dc4ce20e5b125a4","status":"pending","created_at":"2026-12-07T16:11:12.062Z",
 "updated_at":"2026-12-07T16:26:50.165Z","retry_at":"2026-12-12T00:26:59.000Z",
 "last_error":"out of quota until 2026-12-12T00:26:59.000Z"}
```

Five pending global `lesson-fix` items carry that same `retry_at` (2026-12-12T00:26:59.000Z): `lesson-fix-2dc4ce20e5b125a4`, `-58d85d77bbe480d2`, `-8efbed35e925869a`, `-dd40ac5a08694ca8`, `-e11f1ff2abad2b36`. This is the `HOLD-03` multi-day deferral defect the plan describes, visible live on disk.

`rule-concise-72f9a6bf5e28ede5` (global, failed, the only inside-window item):

```json
{"slug":"rule-concise-72f9a6bf5e28ede5","status":"failed","category":"rule-concise","executor":"rule-concise",
 "retry_count":3,"created_at":"2026-12-08T00:46:44.494Z","retry_at":null,
 "last_error":"Plugin meta-harness is inactive"}
```

It failed 3 times within minutes of creation, so it is terminal-failed on a live owner-side blocker, not re-runnable.

`onboarding-interview` (project, pending, legacy envelope):

```json
{"slug":"onboarding-interview","status":"pending","created":"2026-05-26T00:21:03.237Z","title":"Conduct user onboarding interview","category":"onboarding"}
```

The legacy envelope has no `created_at`; the ledger falls back to `created`. It is not Lesson Review work, has no `retry_at`, and was left untouched.

`skill-gap-08356dd438558654` (project, pending) — evidence carries only a session reference:

```json
{"slug":"skill-gap-08356dd438558654","status":"pending","created_at":"2026-12-06T07:37:48.212Z","executor":"skill-manager",
 "category":"skill-engineering","payload":{"topic":"Metaharness improvement handoff",
 "evidence":"session://01a24a26-2743-7bc1-a9ac-6b8e36bc24ce/turns/17-17","description":"The session did not complete the automatic handoff of improvement ideas to the P..."}}
```

### 2.5 Read-back verification of the ledger itself

| Check | Command | Result |
| --- | --- | --- |
| Global pending | `total-recall task health --json` | 5 → ledger 5 |
| Global failed | `total-recall task list --status failed` slug count | 95 → ledger 95 |
| Project pending | `total-recall task health --json` | 27 → ledger 27 |
| Project failed | `total-recall task list --status failed` slug count | 0 → ledger 0 |
| Ledger rows | `jq '.counts.total_items' ledger.json` | 127 = 5+95+27+0 |
| Age buckets | `jq '.counts.by_age_bucket' ledger.json` | `{"gte_30_min":126,"lt_30_min":1}` |
| Failed-class total | sum of `last_error` classes for failed rows | 95 = 93 lesson-scope + 2 rule-concise |

### 2.6 Queue-hygiene dry runs (read-only, nothing applied)

`total-recall task prune --dry-run --json` — global brain:

```json
{"queueDir":"/Users/gregoryiteen/.agent/skills/total-recall/scheduler/queue","applied":false,"planned":0,"cancelled":0,
 "counts":{},"failures":[],"before":{"pendingCount":5,"queueDepthThreshold":100,"queueDepthWarning":false,"perKind":{"lesson-fix":5}},
 "after":{"pendingCount":5,"queueDepthThreshold":100,"queueDepthWarning":false,"perKind":{"lesson-fix":5}},"items":[]}
```

`total-recall task prune --dry-run --json` — project brain:

```json
{"queueDir":"/Users/gregoryiteen/github/total-recall/.agent/skills/total-recall/scheduler/queue","applied":false,
 "planned":2,"cancelled":0,"counts":{"over-depth":1,"expired":1},"failures":[],
 "before":{"pendingCount":27,"queueDepthThreshold":100,"queueDepthWarning":true,"perKind":{"skill-gap":26,"onboarding-interview":1},"overBound":["skill-gap"]},
 "items":[{"slug":"skill-gap-f8c1765ace7dcd16","kind":"skill-gap","reason":"over-depth"},
          {"slug":"onboarding-interview","kind":"onboarding-interview","reason":"expired"}]}
```

The project queue's own planner already identifies two removable items (`skill-gap-f8c1765ace7dcd16` over-depth, `onboarding-interview` expired). Nothing was applied: this task may not cancel anything yet, and `skill-gap-f8c1765ace7dcd16` sits in fix-triage's scope. The lead can authorize `total-recall task prune --apply` in the project brain if the evidence is accepted.

Registered executors (for disposition routing): `rule-concise`, `rule-merge-review`, `rule-applicability-review`, `lesson-review`, `lesson-fix`, `skill-manager`, `dream`, `custom`, `legacy`.

## 3. Blocker verification performed here (read-only)

**STALE-02 (installed runtime lacks the committed fix) — independently reproduced:**

```
$ shasum -a 256 /opt/homebrew/lib/node_modules/total-recall-brain/src/core/lesson-models.mjs \
                /Users/gregoryiteen/github/total-recall/src/core/lesson-models.mjs
74ee271f003b3a9d5c89f420836e13a748e1f0ba5a48f354b0688ad1a2a28f8d  .../total-recall-brain/src/core/lesson-models.mjs
b4c8aa046d8684da657fa15e56782ca6d929317db4039f2652a281a59b0f7da9  /Users/gregoryiteen/github/total-recall/src/core/lesson-models.mjs
$ diff <installed> <checkout> | wc -l
21
```

Installed copy, lines 8-9 (grep tool):

```
agent.enabled !== false && agent.name && agent.model && approved.has(agent.model));
if (!agents.length) throw new Error('Lessons needs an explicit Metaharness model approved in the AI Models total-recall/lessons profile.');
```

Checkout copy, lines 8-21 (grep tool): the comment records the defect and the code uses `if (agent.model) return approved.has(agent.model) ? [agent] : [];`. The checkout fix is real and is not installed. Both packages report version `3.52.24`.

**Metaharness activation — live state disagrees with the persisted failures:**

- `rule-concise-72f9a6bf5e28ede5` failed with `Plugin meta-harness is inactive` at 2026-12-08T00:46:44Z (minutes before this check).
- `total-recall project-manager status --json` at 2026-12-08T00:49:49Z reports `"execution":{"state":"enabled"}` and the 338-line plain status output contains no "disabled"/"inactive"/"Metaharness is" line (grep tool over `raw/project-manager-status.txt`).
- The earlier "Metaharness is disabled" line the lead saw is therefore not present in the current status output, yet the executor-side activation check still fails. That is an owner-side discrepancy, not something this task can fix.

## 4. What remains, and who owns it

| Item | Owner | Trigger for queue-ops |
| --- | --- | --- |
| Install the fixed runtime (or run the daemon from the checkout) | lead (critical path) | retries of `lesson-review` classes become meaningful |
| T1: automatic cancel + re-review of items older than 30 minutes | lead (task-1) | then this task's stale rows can be driven to terminal state and verified |
| Metaharness activation discrepancy (`inactive` from the executor vs `enabled` in Project Manager) | fix-triage | blocker for `lesson-fix` and `skill-gap` |
| `gap.agent` / `gap.workspace` for skill-manager | fix-triage / owning plugin | blocker for 46 `skill-gap` items |
| Project-brain `queueDepthWarning: true` at 27/100 | owning core | anomaly noted in `ledger.md` §2.1 |

Queue-ops stands ready to run the cancel + re-review batch and report per-slug read-back the moment the lead confirms T1 is live; the ledger's `age_buckets_detail.gte_30_min` list (126 slugs) is the exact input for that batch.

## 5. Executed actions (lead-approved), with read-back

### 5.1 `total-recall task retry rule-concise-72f9a6bf5e28ede5` — live probe

Command and its real output (cwd `/Users/gregoryiteen/.agent/skills/total-recall`):

```
$ total-recall task retry rule-concise-72f9a6bf5e28ede5
  Requeued: rule-concise-72f9a6bf5e28ede5
```

Read-back immediately after (`total-recall task show rule-concise-72f9a6bf5e28ede5`):

```json
{"slug":"rule-concise-72f9a6bf5e28ede5","status":"pending","retry_count":0,"created_at":"2026-12-08T00:46:44.494Z",
 "updated_at":"2026-12-08T00:51:22.211Z","retry_at":null,"last_error":"Plugin meta-harness is inactive"}
```

Daemon state at the same time (`total-recall daemon status`):

```json
{"daemon":{"status":"stopped","expected_entry":"/opt/homebrew/lib/node_modules/total-recall-brain/src/core/daemon-loop.mjs","source":"local-pid"}}
  🔴 Daemon is not loaded in launchd
```

**Honest disposition: the task is requeued and `retry_count` reset to 0; it is `pending`, not dispatched.** Because the daemon is stopped, this probe does **not** yet prove or refute the meta-harness activation fix. `last_error` is the retained historical message, not a new failure. The item goes stale at 2026-12-08T01:16:44Z, so the T1 sweep will cover it if it has not run by then.

### 5.2 `total-recall task prune --apply` — project brain (lead-approved)

Command and its real output (cwd `/Users/gregoryiteen/github/total-recall`):

```json
{"queueDir":"/Users/gregoryiteen/github/total-recall/.agent/skills/total-recall/scheduler/queue","applied":true,
 "planned":2,"cancelled":2,"counts":{"over-depth":1,"expired":1},"failures":[],
 "before":{"pendingCount":27,"queueDepthThreshold":100,"queueDepthWarning":true,"perKind":{"skill-gap":26,"onboarding-interview":1},"overBound":["skill-gap"]},
 "after":{"pendingCount":25,"queueDepthThreshold":100,"queueDepthWarning":false,"perKind":{"skill-gap":25}}}
```

Per-slug read-back (`total-recall task show <slug>`):

```json
{"slug":"onboarding-interview","status":"cancelled","updated_at":"2026-12-08T00:51:47.577Z"}
{"slug":"skill-gap-f8c1765ace7dcd16","status":"cancelled","updated_at":"2026-12-08T00:51:47.561Z",
 "reason":"Agent struggled with topic \"metaharness-planner-enforcement\" during a conversation."}
```

Independent counter read-back after the prune: `total-recall task health --json` → `{"pendingCount":25,"queueDepthThreshold":100,"queueDepthWarning":false,"perKind":{"skill-gap":25}}`; `total-recall task list --status pending` → 25 slugs. Captured in `raw/project-prune-apply.json`.

`skill-gap-f8c1765ace7dcd16` reached terminal state by prune (`cancelled`), not by execution; fix-triage was told so their triage table stays accurate.

## 6. Runtime verification after the lead staged T1 (read-only)

Immediately after the lead reported staging four Core files into the running package, `lessons` was re-tested and found broken:

```
$ total-recall lessons status --global
Error executing 'lessons': Cannot find module '/opt/homebrew/lib/node_modules/total-recall-brain/src/core/cli-curator.mjs'
imported from /opt/homebrew/lib/node_modules/total-recall-brain/src/cli/lessons.mjs
$ total-recall lessons --help
Error executing 'lessons': Cannot find module '.../src/core/cli-curator.mjs' ...
```

Cause: the staged `src/cli/lessons.mjs` carries a static import (`import { enqueueCliCuratorRuns, getCliCuratorStatus } from '../core/cli-curator.mjs';`) and `cli-curator.mjs` is absent from the installed package. Its own dependencies are all present (`vault.mjs`, `brain-registry.mjs`, `plugin-loader.mjs`, `post-mortem.mjs`, `task-envelope.mjs`, `internal-sessions.mjs`).

Hash audit of the four staged files against the checkout (`shasum -a 256`):

| File | Installed vs checkout |
| --- | --- |
| `src/core/lesson-models.mjs` | IDENTICAL |
| `src/core/daemon-loop.mjs` | IDENTICAL |
| `src/cli/lessons.mjs` | IDENTICAL |
| `src/core/lesson-staleness.mjs` | DIFFERENT — installed `7172e83e…` (8509 B) vs checkout `0b641c93…` (8753 B) |

The checkout `lesson-staleness.mjs` preserves `task.origin` when re-queueing; the installed copy overwrites it with `agent: 'lesson-staleness'`, which changes how swept `lesson-fix`/`skill-gap` replacements are classified for pause, hold and status reporting.

Daemon-start attribution: the missing module is **not** a daemon crash cause — `daemon-loop.mjs:613` (cli-curator) and `:688` (staleness sweep) both import inside `try/catch` and log warnings only. `/Users/gregoryiteen/.agent/skills/total-recall/logs/system-2026-12-08.jsonl` holds one recent error, `secrets-sync` "Failed to sync granted secrets" at 00:35:52Z, and no daemon start failure. `~/Library/LaunchAgents/com.totalrecall.brain.plist` does not exist, matching `daemon status` → `"status":"stopped"`, "Daemon is not loaded in launchd".

Both points were reported to the lead for repair; queue-ops does not write to the installed package.
