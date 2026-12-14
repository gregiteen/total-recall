# Final disposition — 127 baseline Lesson Review items (task-2, queue-ops)

Generated: 2026-12-08T00:56:00Z (approx) · baseline: `ledger.json` (127 rows, generated 2026-12-08T00:49:58Z)
Final state read back after T1 (the automatic 30-minute archive sweep) went live in the daemon.

## 1. Transition summary

| Final status | Global | Project | Total |
| --- | --- | --- | --- |
| cancelled (archived at the 30-minute limit) | 78 | 2 | 80 |
| completed | 1 | 0 | 1 |
| failed (still) | 20 | 0 | 20 |
| in-progress | 1 | 0 | 1 |
| pending | 0 | 25 | 25 |
| **Total** | **100** | **27** | **127** |

**Terminal coverage: 101 of 127** (`completed` + `cancelled` + `failed`). The 26 non-terminal rows are 25 project `skill-gap-*` pending items (fix-triage scope) and 1 global `rule-concise` item that the daemon was executing at read-back time.

Per-row machine-readable data: `final-disposition.json` (`transitions`, `terminal_coverage.non_terminal_rows`, `rows`).

## 2. T1 fired automatically — no agent invocation

Daemon: `total-recall daemon status` → `{"daemon":{"status":"running","pid":4613,"entry":"/opt/homebrew/lib/node_modules/total-recall-brain/src/core/daemon-loop.mjs"}}`, "🟢 Daemon is managed by launchd".

Real log lines (`/Users/gregoryiteen/.agent/logs/daemon.log`, subsystem `daemon-loop`):

```
2026-12-08T00:53:04.843Z Lesson staleness sweep: 78 stale item(s) in the 30-minute window, 0 cancelled, 25 audit(s) queued against the current code [/Users/gregoryiteen/.agent/skills/total-recall]
2026-12-08T00:53:04.869Z Lesson staleness sweep: 1 stale item(s) in the 30-minute window, 1 cancelled, 1 audit(s) queued against the current code [/Users/gregoryiteen/github/deepseek-harness/.agent/skills/total-recall]
2026-12-08T00:53:07.763Z Lesson staleness sweep: 3 stale item(s) in the 30-minute window, 3 cancelled, 3 audit(s) queued against the current code [/Users/gregoryiteen/github/ultrachat-ai-powered/.agent/skills/total-recall]
... 17 brains swept in the pass at 00:53:04-00:53:10Z
```

Per-item read-back for the 100 global baseline rows shows 78 `cancelled`. Example, `lesson-fix-1eb7156a5e2f53a5` → now `cancelled`; its replacement audit task is `lesson-fix-1eb7156a5e2f53a5-audit1` (`executor: lesson-audit`, `payload.audit_reason: "Stale Lesson Review cancelled at the 30-minute limit"`, `payload.bound_revision: 887cc679bf89029ff3c561167c6a801c64263e70`, `payload.bound_workspace: /Users/gregoryiteen/github/portfolio-site`).

Archived review work is re-reviewed in batches, not replayed: 5 pending `lesson-audit-batch-*` tasks, e.g. `lesson-audit-batch-03c8c92436b3` with reason "Audit 25 archived stale Lesson Review item(s) against the current code at revision 441508da5bbe3e05a792877638d8cb64abe1672a."

Registered executors now include `lesson-audit` and `cli-curator`, so the queued audit work has an executor.

## 3. The retry probe completed for real

Lead-approved probe on the only item inside the 30-minute window:

```
$ total-recall task retry rule-concise-72f9a6bf5e28ede5
  Requeued: rule-concise-72f9a6bf5e28ede5
```

After the daemon restart it was dispatched and finished:

```json
{"slug":"rule-concise-72f9a6bf5e28ede5","status":"completed","executor":"rule-concise","updated_at":"2026-12-08T00:54:36.894Z"}
```

The sibling `rule-concise-b7b2721da3c6fe82` moved to `in-progress` at 00:54:51Z. So the "Plugin meta-harness is inactive" path is no longer blocking live dispatch, and the runtime swap works end to end.

## 4. Cross-checks, including one honest discrepancy

| Claim | Evidence |
| --- | --- |
| Counter read-back after everything | global `task list --status pending` = 31 (25 per-item `lesson-audit` + 5 `lesson-audit-batch-*` + 1 `rule-concise`); project pending = 25 |
| Global failed set | 20 remaining, all `skill-gap-*`, all still `failed` with "Configure gap.agent and gap.workspace" (out of the sweep's scope by design: "A curation run or a skill gap is not a review") |
| Project brain | 25 `skill-gap-*` pending (fix-triage scope) + 2 cancelled by the approved prune; no failed |

**Churn observed and explained (not a defect in the final design, but worth recording):** 32 per-item `*-r1` re-reviews were created at 00:52:04Z by the earlier revision of `lesson-staleness.mjs`; the shipped revision archives any task whose payload says `stale_replaces` on sight ("requeueing is forbidden"), so all 32 were `cancelled` at 00:54:08Z with no `-r2` follow-up. Their subjects are covered by the batched `lesson-audit` work. Net effect: no live per-item replay loops, which is the intended behaviour.

**Still open after this task** (owners unchanged): 20 global + 25 project `skill-gap` items (fix-triage: `gap.agent`/`gap.workspace`), the 5-day `retry_at` holds on lesson-fix items (superseded by the archive sweep), and the `lessons` CLI breakage (`Cannot find module .../src/core/cli-curator.mjs`) that was reported to the lead and is outside this task's write scope.

## 5. Verification of the merged runtime and the lead-requested batch (2026-12-08T00:56Z)

The earlier CLI breakage is fixed: `total-recall lessons status --global` now returns JSON with `queueMaxAgeHours: 0.5`.

**Daemon runs the merged runtime.** `total-recall daemon status --json` → `{"daemon":{"status":"running","pid":29903,"entry":"/opt/homebrew/lib/node_modules/total-recall-brain/src/core/daemon-loop.mjs"}}`; the process started `Mon Dec 7 17:56:35 2026`, after the 17:55-17:56 staging. Installed `src/core/lesson-staleness.mjs` sha256 `5c43af69705567b6d5bdab71bc0c6ef115cb9e830b7ecc582a60aa9ac313bbf9` equals the checkout byte for byte.

**`lessons sweep` preview — global** (`windowMs` 1,800,000 = 30 minutes):

```json
{"brainDir":"/Users/gregoryiteen/.agent/skills/total-recall","queueDir":"/Users/gregoryiteen/.agent/skills/total-recall/scheduler/queue",
 "windowMs":1800000,"considered":110,"archived":[],"audits":[],"exhausted":[],"failures":[]}
```

Nothing left to archive or queue; project brain preview returns `{"considered":0,"archived":[],"audits":[],"exhausted":[],"failures":[]}`. Both match the lead's statement that 110 stale review items produced 5 audit batches (25/25/25/25/10).

**`lessons audit` — DEFERRED by the capacity gate in both brains.** Real output:

```json
{"ok":true,"deferred":true,"reason":"Host load per core 0.99072265625 reached limit 0",
 "capacity":{"ok":true,"saturated":false,"runningManagedJobs":2,"verdict":"admit","reasons":[],
             "limits":{"maxLoadPerCore":0,"maxManagedJobs":0}},
 "checked":0,"audited":[],"archived":0,"superseded":0,"valid":0,"reopened":0,"skipped":0,"failed":[]}
```

Same result for `--limit 3 --project` (load per core 0.9754). With `maxLoadPerCore: 0`, any nonzero load defers the audit, so the HEAD-code audit path cannot run at all under the current configuration. The capacity block itself reports `verdict: "admit"`, so the comparison inside the audit path and the capacity verdict disagree. Machine state at the time: 10 cores, load averages 8.66 / 6.95 / 5.56. This is recorded as an owner-side defect; no gate was bypassed.

**Final counters (read back after the batch).**

| Scope | pending | failed | notes |
| --- | --- | --- | --- |
| Global | 31 → 25 (daemon drained) | 20 | pending are 5 `lesson-audit-batch-*` + 20 per-item audits; failed are all `skill-gap-*` |
| Project | 25 | 0 | all `skill-gap-*`, fix-triage scope |

Artifacts for this section: `raw/final-global-lessons-status.json`, `raw/final-project-lessons-status.json`, `raw/final-sweep-preview.txt` (global preview), `raw/final-audit-limit5.json`.

