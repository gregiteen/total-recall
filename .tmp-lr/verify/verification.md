# T5 — Independent verification of the final Lesson Review end state (adversarial)

Verifier: `verifier` (task-5). Read-only on production state. Every write in this task is confined to
`.tmp-lr/verify/`.

Method note: the shell gate blocks `grep`/`rg`/`ag`, `sed`, `awk`, `find`, raw `git` and raw `vitest`.
All evidence below was read with the built-in read/glob/grep tools, `total-recall git`,
`total-recall <namespace>` CLI, `jq`, `shasum`, `diff`, `stat`, `ps` and `ls`. No raw `vitest` was run.

---

## Frozen target under verification

| Item | Value |
| --- | --- |
| Checkout | `/Users/gregoryiteen/github/total-recall` |
| HEAD | `012d64468fd7939e41aaeb8f3209feafda9f64ad` |
| Uncommitted fix pass | 10 modified tracked files (listed below) |
| Installed package | `/opt/homebrew/lib/node_modules/total-recall-brain`, version `3.52.24` |
| Install re-staged | 2026-12-08T01:14:37Z (measured by file mtime; lead states 01:16Z) |
| Daemon | pid `5123`, entry `/opt/homebrew/lib/node_modules/total-recall-brain/src/core/daemon-loop.mjs` |
| Daemon restarted | 2026-12-08T01:14:48Z |

The daemon restarted once more during verification, to pid `58687`, at ~01:25:3xZ. That restart reset
the sweep timer and, as it happens, produced the decisive threshold observation in claim 1. All
daemon evidence below names the pid it came from.

Modified tracked files (`total-recall git status --porcelain`, 11 lines including untracked `.tmp-lr/`):

```
 M src/cli/lessons.mjs
 M src/cli/lessons.spec.mjs
 M src/cli/task.mjs
 M src/core/cli-curator.mjs
 M src/core/lesson-staleness.mjs
 M src/core/lessons.mjs
 M src/core/task-envelope.mjs
 M src/core/task-executors.mjs
 M src/server/route-manifest.json
 M vitest.config.ts
?? .tmp-lr/
```

**This target moved during verification.** At 01:14:0xZ the installed package was still the 17:55–17:56
staging and 5 files differed from the checkout; a re-stage at 01:14:37Z and a daemon restart at
01:14:48Z changed the state mid-run. Claims 4 and 5 below were re-measured after that and are reported
against the frozen target above. An earlier daemon, pid `19795`, ran 01:03:03Z–01:14:15Z on the
pre-fix install and was replaced.

---

## Verdict summary

| # | Claim | Verdict |
| --- | --- | --- |
| 1 | The 30-minute rule is automatic; a younger item is not archived | **PASS** |
| 2 | The archive is not a requeue | **PASS** |
| 3 | Archived items' evidence snapshots still exist | **PASS** (with a scope limit) |
| 4 | Batch audits carry the current revision | **PASS (revised)** — fields present and dispatch-time re-resolution landed; `bound_revision` itself is historical |
| 5 | Install parity, nine staged files byte-verified | **PASS at frozen target** — was **FAIL** at 01:14:0xZ |
| 6 | Placements 40/40 terminal, `operatorQuestions` empty | **PASS** (39 global + 1 project) |
| 7 | Adversarial: nothing silently pending, looping, or completed with no model output | **FAIL** — findings A–K below |

Claim 7 is a FAIL because the end state does contain work that was archived without ever running and
because the archive generated more audit work than it resolved (finding J). Claims 1, 2, 3 and 6 pass
as stated. Claims 4 and 5 pass at the frozen target and were both false earlier in the run.

---

## Claim 1 — The rule is automatic — PASS

The sweep is driven by the daemon loop, not by an agent. `src/core/daemon-loop.mjs`:

```
284: const LESSON_STALE_SWEEP_INTERVAL_MS = 5 * 60_000;
732:       if (Date.now() - lastLessonStaleSweep >= LESSON_STALE_SWEEP_INTERVAL_MS) {
747:             const swept = await sweepStaleLessonReviews(brain, { apply: true });
748:             if (swept.considered) logger.info({ subsystem: 'daemon-loop', message: `${formatSweepResult(swept)} [${brain}]` });
```

`ps` and `daemon status` confirm the entry and that no agent is involved:

```
$ ps -p 19795 -o pid,ppid,lstart,etime,command
  PID  PPID STARTED                      ELAPSED COMMAND
19795     1 Mon Dec  7 18:03:03 2026       07:34 /opt/homebrew/bin/node /opt/homebrew/lib/node_modules/total-recall-brain/src/core/daemon-loop.mjs

$ total-recall daemon status
{"daemon":{"status":"running","pid":19795,"entry":"/opt/homebrew/lib/node_modules/total-recall-brain/src/core/daemon-loop.mjs","expected_entry":"/opt/homebrew/lib/node_modules/total-recall-brain/src/core/daemon-loop.mjs","source":"local-pid"}}
```

Consecutive unattended cycles in `/Users/gregoryiteen/.agent/logs/daemon.log`, each ~5–6 minutes apart,
with no CLI or agent invocation between them:

```
2026-12-08T00:53:04.843Z  Lesson staleness sweep: 78 stale item(s) in the 30-minute window, 0 cancelled, 25 audit(s) queued against the current code [/Users/gregoryiteen/.agent/skills/total-recall]
2026-12-08T00:59:22.528Z  Lesson staleness sweep: 110 stale item(s) in the 30-minute window, 0 archived, 0 audit batch(es) queued against the current code [/Users/gregoryiteen/.agent/skills/total-recall]
2026-12-08T01:05:16.616Z  Lesson staleness sweep: 110 stale item(s) in the 30-minute window, 0 archived, 0 audit batch(es) queued against the current code [/Users/gregoryiteen/.agent/skills/total-recall]
2026-12-08T01:10:29.124Z  Lesson staleness sweep: 110 stale item(s) in the 30-minute window, 0 archived, 0 audit batch(es) queued against the current code [/Users/gregoryiteen/.agent/skills/total-recall]
```

The 01:05:16 and 01:10:29 cycles belong to pid 19795 (started 01:03:03Z); the 00:53/00:59 cycles
belong to its predecessor. The sweep also fires on the project brains in the same pass, for example:

```
2026-12-08T01:10:30.046Z  Lesson staleness sweep: 94 stale item(s) in the 30-minute window, 19 archived, 4 audit batch(es) queued against the current code [/Users/gregoryiteen/github/tr-plugin-git/.agent/skills/total-recall]
2026-12-08T01:10:30.590Z  Lesson staleness sweep: 94 stale item(s) in the 30-minute window, 19 archived, 4 audit batch(es) queued against the current code [/Users/gregoryiteen/github/tr-plugin-meta-harness/.agent/skills/total-recall]
```

**An item younger than 30 minutes is NOT archived.** The threshold is `age > maxAgeMs` only
(`src/core/lesson-staleness.mjs:70`), with one deliberate exception noted below. Observed directly:
28 `lesson-fix-*-audit1` audit tasks were created at `2026-12-08T00:53:04.531Z`. The 01:05:16 sweep saw
them at age 12m12s and the 01:10:29 sweep at age 17m25s. Both are under 30 minutes, and the global
brain reported `0 archived` in every one of those three consecutive cycles. The audit task read-back
confirms the age:

```
$ total-recall task show lesson-fix-1eb7156a5e2f53a5-audit1 --global | jq '{created_at,updated_at}'
"created_at": "2026-12-08T00:53:04.531Z",
"updated_at": "2026-12-08T00:53:04.531Z"
```

**Live threshold crossing, same brain, same 25 items, daemon only.** The 25 `lesson-fix-*-audit1`
tasks were created at `2026-12-08T00:53:04.531Z`. Two unattended cycles 5m52s apart bracket the
30-minute boundary exactly:

```
# age 26m46s  -> under the window -> nothing archived
2026-12-08T01:19:50.719Z  Lesson staleness sweep: 110 stale item(s) in the 30-minute window, 0 archived, 0 audit batch(es) queued against the current code [/Users/gregoryiteen/.agent/skills/total-recall]

# age 32m38s  -> past the window -> archived
2026-12-08T01:25:42.768Z  Lesson staleness sweep: 135 stale item(s) in the 30-minute window, 25 archived, 2 audit batch(es) queued against the current code [/Users/gregoryiteen/.agent/skills/total-recall]
```

`considered` moved 110 → 135, `archived` moved 110 → 135 in the status read-back, and the archived
item records the age it was archived at:

```
$ total-recall task show lesson-fix-1eb7156a5e2f53a5-audit1 --global | jq -c '{status,cancelled_at,cancellation_reason}'
{"status":"cancelled","cancelled_at":"2026-12-08T01:25:41.916Z","cancellation_reason":"Stale Lesson Review archived at the 30-minute limit; batched for audit against the current code (age 33m, generation 1)"}
```

No agent, CLI or operator invocation occurred between those two cycles. Both halves of the rule are
therefore observed directly: under 30 minutes it does nothing, past 30 minutes it archives and batches.

Exception, by design and not a defect: `isStaleLessonTask` archives on sight any task carrying
`payload.stale_replaces`, whatever its age (`lesson-staleness.mjs:68`). That is what archived the
`-r1` requeues at age 2 minutes — see claim 2.

---

## Claim 2 — The archive is not a requeue — PASS

Three archived items read back through the owning CLI:

```
$ total-recall task show lesson-review-e91aa1754700-2-11 --global
  "last_error": "Lessons needs an explicit Metaharness model approved in the AI Models total-recall/lessons profile.",
  "retry_count": 3,
  "cancelled_at": "2026-12-08T00:52:03.924Z",
  "cancellation_reason": "Stale Lesson Review cancelled at the 30-minute limit; re-queued as lesson-review-e91aa1754700-2-11-r1 (age 472m, generation 0, was failed)",
  "_filepath": "/Users/gregoryiteen/.agent/skills/total-recall/scheduler/queue/lesson-review-e91aa1754700-2-11.md"

$ total-recall task show lesson-review-e91aa1754700-2-11-r1 --global | jq '{status,created_at,cancelled_at,cancellation_reason,stale_replaces:.payload.stale_replaces}'
{
  "status": "cancelled",
  "created_at": "2026-12-08T00:52:03.942Z",
  "cancelled_at": "2026-12-08T00:54:08.594Z",
  "cancellation_reason": "Stale Lesson Review archived at the 30-minute limit; batched for audit against the current code (age 2m, generation 0)",
  "stale_replaces": "lesson-review-e91aa1754700-2-11"
}

$ total-recall task show lesson-fix-9645b18bd020a41a --global | jq '{status,created_at,cancelled_at,cancellation_reason,retry_count,last_error}'
{
  "status": "cancelled",
  "created_at": "2026-12-07T20:37:53.952Z",
  "cancelled_at": "2026-12-08T00:52:04.737Z",
  "cancellation_reason": "Stale Lesson Review cancelled at the 30-minute limit; re-queued as lesson-fix-9645b18bd020a41a-r1 (age 254m, generation 0, was failed)",
  "retry_count": 3,
  "last_error": "Lessons needs an explicit Metaharness model approved in the AI Models total-recall/lessons profile."
}
```

All three are `cancelled` with a recorded archive reason and a real timestamp.

**No `-r1` requeue survives.** All 78 `-r1` envelopes in the global queue are terminal:

```
$ grep-tool: pattern '^status: (pending|in-progress|failed)' include '*-r1.md'  ->  No matches found
$ grep-tool: pattern '^status: cancelled'                  include '*-r1.md'  ->  Found 78 matches
```

**`payload.stale_replaces` items are archived.** All 78 `-r1` envelopes carry a `stale_replaces` key,
and 32 of them carry the archive reason from the new engine:

```
archived_reason: "Stale Lesson Review archived at the 30-minute limit; batched for audit against the current code (age 2m, generation 0)"
```

The ledger balances exactly: 110 batched items = 78 archived by the legacy 00:52 pass + 32 `-r1`
requeues archived on sight by the new engine at 00:54:08. All 110 batch entries read
`archived_status: cancelled`; 73 of the 110 reasons contain `was failed`.

---

## Claim 3 — Evidence retention — PASS, with a scope limit

Every snapshot path referenced by the five batches was read out of the envelopes with `jq` and tested
for existence:

```
referenced snapshot paths:      110
items with null sessionPath:    46
items with real sessionPath:    64
unique real paths:              32
checked=32 missing=0
```

All 32 unique snapshot files in `/Users/gregoryiteen/.agent/skills/total-recall/lesson-reviews/` still
exist. The 46 `null` entries are `lesson-fix-*` items filed by `total-recall flag`; they never had a
session snapshot, and their evidence travels as the recorded `problem`/`evidence` strings inside the
batch payload. Nothing was deleted. Scope limit: for those 46 items "evidence stays usable" means the
recorded problem text only, not a transcript window.

**`.done` marker check.** None of the 32 archived snapshots carries a `.done` marker:

```
archived snapshots with .done marker: 0
archived snapshots without .done marker: 32
```

That is correct, not a defect. The marker means the review *completed*. Verified against a completed
review, whose `.done` mtime matches its `completed_at` exactly:

```
$ ls -la $R/lesson-review-1594fa7f75e8-23-31.*
-rw-r--r--  24 Dec  7 03:01  lesson-review-1594fa7f75e8-23-31.done
$ total-recall task show lesson-review-1594fa7f75e8-23-31 --global | jq -c '{status,completed_at}'
{"status":"completed","completed_at":"2026-12-07T10:01:03.867Z"}      # 10:01:03Z == 03:01 local
```

The convention is: `.done` present ⇒ review completed (2028 such markers); `.jsonl` present with no
`.done` ⇒ review unfinished and its evidence retained, which is exactly the archived state. Archived
items are `cancelled`, so they must not carry `.done`, and they do not.

The brain's own log carries the same sweep records as the launchd log, so the evidence is not
log-file-specific:

```
$ grep-tool: 'staleness sweep' in $BRAIN/logs/system-2026-12-08.jsonl  ->  Found 68 matches
  {"timestamp":"2026-12-08T01:10:29.124Z",...,"message":"Lesson staleness sweep: 110 stale item(s) in the 30-minute window, 0 archived, 0 audit batch(es) queued against the current code [/Users/gregoryiteen/.agent/skills/total-recall]"}
```

---

## Claim 4 — Batch audits carry the current revision — PASS (revised)

All five batches, read back with the owning CLI:

```
$ for b in 03c8c92436b3 81c04f5a56d2 890645a40917 bd32df062cac dc523474f7a0; do total-recall task show lesson-audit-batch-$b --global | jq -c '{slug,status,priority,items:(.payload.audit_batch|length),bound_revision:.payload.bound_revision,bound_workspace:.payload.bound_workspace,execution_job}'; done
{"slug":"lesson-audit-batch-03c8c92436b3","status":"pending","priority":70,"items":25,"bound_revision":"441508da5bbe3e05a792877638d8cb64abe1672a","bound_workspace":"/Users/gregoryiteen/github/total-recall","execution_job":null}
{"slug":"lesson-audit-batch-81c04f5a56d2","status":"pending","priority":70,"items":25,"bound_revision":"441508da5bbe3e05a792877638d8cb64abe1672a","bound_workspace":"/Users/gregoryiteen/github/total-recall","execution_job":null}
{"slug":"lesson-audit-batch-890645a40917","status":"pending","priority":70,"items":25,"bound_revision":"887cc679bf89029ff3c561167c6a801c64263e70","bound_workspace":"/Users/gregoryiteen/github/portfolio-site","execution_job":null}
{"slug":"lesson-audit-batch-bd32df062cac","status":"pending","priority":70,"items":25,"bound_revision":"887cc679bf89029ff3c561167c6a801c64263e70","bound_workspace":"/Users/gregoryiteen/github/portfolio-site","execution_job":null}
{"slug":"lesson-audit-batch-dc523474f7a0","status":"pending","priority":70,"items":10,"bound_revision":"441508da5bbe3e05a792877638d8cb64abe1672a","bound_workspace":"/Users/gregoryiteen/github/total-recall","execution_job":null}
```

- `audit_batch` entries present: 25 + 25 + 25 + 25 + 10 = **110**. PASS.
- `bound_revision`, `bound_workspace`, `bound_revision_source: read`, `bound_at` present on all five. PASS.
- `priority` is **70** on all five, confirming the promotion landed. PASS.
- `audit_generation: 1`, `audit_reason: Stale Lesson Review archived at the 30-minute limit` on all five.

**Originally FALSIFIED, now remediated.** At 01:12Z this claim was false: `bound_revision` was
`441508da` (5 commits behind HEAD `012d6446`) for three batches and `887cc679` — a revision that does
not exist in `total-recall` at all — for two, and nothing re-resolved it. `src/core/task-executors.mjs`
used the field verbatim:

```
378:     `Audit against the current code at revision ${bound_revision || 'unreadable'} in ${bound_workspace || 'the current checkout'}.`,
```

The landed fix is present in the live file and in the install (lines 488–506):

```
488:   // An audit must read the code as it is when the audit runs, not as it was when the
493:   let promptPayload = task.payload;
494:   if (task.payload?.audit === true) {
495:     const workspace = task.payload.bound_workspace;
496:     const fresh = workspace ? currentCheckoutRevision(workspace) : { revision: null, reason: 'no-workspace' };
497:     promptPayload = {
499:       bound_revision: fresh.revision ?? task.payload.bound_revision,
501:       archived_bound_revision: task.payload.bound_revision ?? null,
502:       dispatch_revision: fresh.revision,
```

So the audit brief is now built from a dispatch-time revision. `bound_revision` remains historical, by
design, and is preserved as `archived_bound_revision`. **Residual limitation:** no batch has dispatched
(`execution_job: null`, `dispatch_revision: null`, `archived_bound_revision: null` on all five), so the
dispatch-time path is verified by code inspection and install parity, not by an observed dispatch.

Note on the batch set: the five batches above are the set named in the task brief and all five were
verified. During the final minutes of verification the sweep added two more
(`lesson-audit-batch-182a4456399e`, `lesson-audit-batch-bb063f775f1e`), both `pending`, `priority 70`,
25 items each, `execution_job: null`. See finding J for why.

---

## Claim 5 — Install parity — PASS at the frozen target (was FAIL)

```
$ snapshot at 2026-12-08T01:15:09Z
HEAD: 012d64468fd7939e41aaeb8f3209feafda9f64ad
  SAME     src/cli/lessons.mjs
  SAME     src/cli/lessons.spec.mjs
  SAME     src/cli/task.mjs
  SAME     src/core/cli-curator.mjs
  SAME     src/core/daemon-loop.mjs
  SAME     src/core/lesson-placement.mjs
  SAME     src/core/lesson-scheduling.mjs
  SAME     src/core/lesson-staleness.mjs
  SAME     src/core/lessons.mjs
  SAME     src/core/task-envelope.mjs
  SAME     src/core/task-executors.mjs
  SAME     src/server/route-manifest.json
  ABSENT   vitest.config.ts
  ABSENT   src/core/lesson-expiry-audit.spec.mjs
  ABSENT   src/core/lesson-placement.spec.mjs
  ABSENT   src/core/lesson-staleness.spec.mjs
  ABSENT   src/core/daemon-loop.spec.mjs
identical=12 differs=0 absent=5
```

Every file that the four landed commits touched, plus the two extra working-tree files, is
byte-identical between the checkout and the install: **0 mismatched**. The five ABSENT entries are
build/test-only files (`vitest.config.ts` and four spec files) that the package does not ship;
`src/cli/lessons.spec.mjs` happens to be present because it was in the staged set, so the install is a
staged overlay rather than a complete package mirror.

Count reconciliation: the lead's statement is "9 files copied, 0 mismatched". I measured 12 SAME. The
nine are the changed source files; my set additionally included `src/cli/lessons.spec.mjs`,
`src/server/route-manifest.json` and `src/core/cli-curator.mjs`, which are also present and identical
in the install. The two figures do not conflict on the substance — nothing mismatched in either set.

The live daemon's entry matches the expected entry:

```
$ total-recall daemon status
{"daemon":{"status":"running","pid":5123,"entry":"/opt/homebrew/lib/node_modules/total-recall-brain/src/core/daemon-loop.mjs","expected_entry":"/opt/homebrew/lib/node_modules/total-recall-brain/src/core/daemon-loop.mjs","source":"local-pid"}}
```

**Originally FALSIFIED at 01:14:0xZ.** Measured before the re-stage, 5 of the 8 non-spec files
differed, because the checkout was being edited during verification (mtimes 18:13:19–18:14:03 local):

```
src/cli/lessons.mjs            DIFFERS  checkout=bcf27c78bd35f271 install=845219f714393a19
src/core/lesson-staleness.mjs  DIFFERS  checkout=220038abd02c6d44 install=5c43af69705567b6
src/core/lessons.mjs           DIFFERS  checkout=923b5b3e78ec66c5 install=cab8e40e3cc44f15
src/core/task-envelope.mjs     DIFFERS  checkout=d3a342afee8151f6 install=868ee12b09c68bc6
src/core/task-executors.mjs    DIFFERS  checkout=9a21bc8e957c451f install=9ba2dd77e3043a74
```

The install was re-staged at 01:14:37Z and the daemon restarted at 01:14:48Z, after which the
comparison above passes. Durability caveat, unchanged by this pass: the install is a staged copy of
the working tree, not a release, so it stays correct only until the next checkout edit.

---

## Claim 6 — Placements 40/40 terminal — PASS

Receipts are read directly from the placement store (`<brain>/memory-inbox/lesson-placements/<64hex>.json`):

```
$ ls $GLOBAL/memory-inbox/lesson-placements/*.json | wc -l      -> 39
$ for f in $GLOBAL/.../*.json; do jq -r '.status' "$f"; done | sort | uniq -c
  20 rejected
  11 applied
   7 saved
   1 superseded

$ ls $PROJECT/memory-inbox/lesson-placements/*.json | wc -l     -> 1
   1 applied
```

39 global + 1 project = **40 receipts**, and every one is in a terminal state
(`rejected`/`applied`/`saved`/`superseded` are all members of `finalStates` in
`src/core/lesson-placement.mjs:26`). No `pending`, `draft`, `conflict`, `held`, `duplicate`,
`submitted` or `archived` receipt exists in either brain.

`operatorQuestions` is empty in both brains:

```
$ total-recall lessons status --global | jq -c '{placements,operatorQuestions}'
{"placements":{"rejected":20,"saved":7,"applied":11,"superseded":1},"operatorQuestions":[]}
$ total-recall lessons status | jq -c '{placements,operatorQuestions}'
{"placements":{"applied":1},"operatorQuestions":[]}
```

The claim's "40/40" is a two-brain total: the global brain alone holds 39. Stated precisely, 40/40
terminal across both brains is confirmed.

---

## Claim 7 — Adversarial pass — FAIL (findings)

### A. The 110 archived items are mostly hard failures, not merely stale reviews

73 of the 110 archive reasons contain `was failed`, and the archived tasks carry a single systemic
cause. `retry_count: 3` with:

```
"last_error": "Lessons needs an explicit Metaharness model approved in the AI Models total-recall/lessons profile."
```

Lesson Review was failing outright because no model was approved for the `total-recall/lessons`
profile. Archiving at 30 minutes keeps the evidence usable, but it also converts a live, actionable
dispatch failure into a quiet terminal state, and the batch audit audits the *subjects* of those
reviews, not the dispatch configuration that stopped them from ever running. Nothing in the end state
records that the review path is misconfigured. **This is the single most important finding: the queue
is now clean, and the reason it was dirty is still in place.**

### B. The audit work the archive owes is queued but not running

```
2026-12-08T01:05:03.332Z  Lesson HEAD audit deferred: Host capacity is saturated
2026-12-08T01:10:09.001Z  Lesson HEAD audit deferred: Host capacity is saturated
```

All five batches remain `status: pending`, `execution_job: null`. 28 further `lesson-fix-*-audit1`
tasks are also pending. Daemon pid 5123 was still booting as a follower at 01:15:28Z. The archive is
complete; the review it owes has not started.

### C. 46 requeued items were cancelled by queue hygiene, not by the archive rule

Of the 78 `-r1` requeues, 32 were archived by the staleness engine and 46 were cancelled by other
paths:

```
$ grep-tool: '^cancellation_reason:' include '*-r1.md'
  -> 32x "Stale Lesson Review archived at the 30-minute limit; batched for audit against the current code (age 2m, generation 0)"
  -> remainder: "Queue hygiene: over-depth"  or  "Task cancelled by task cancel"
```

Those 46 carry no archive reason, so `owesAudit()` does not see them and they are in no batch. No
evidence is lost — the originals they replaced are all batched — but the requeues themselves were
never archived by the rule that forbids requeueing.

### D. The sweep log line over-reports "stale items"

`considered = stale.length + all.filter(owesAudit).length` (`lesson-staleness.mjs:206`). After the
archive completed, every cycle reports `110 stale item(s) in the 30-minute window` even though the
stale set is empty and the 110 are already-archived items whose batch exists. Read literally the log
says 110 items are sitting past the 30-minute window; they are not. The count is a work-owed count,
not a staleness count.

### E. The gate: 8/9 checks passed, and the one failure is a crash, not 5 test failures

```
$ total-recall code-quality report count
 code-quality — javascript — 1 finding(s) (1 error)
   ran memory-package, dist-freshness, open-source-paths, shipped-package-paths, scaffold-brain-state, ssss-registry, security-dependencies, security-frontend-dependencies, test at tier=full on Gregorys-Mac-mini.local in 964.8s
    Report status: failed
    1 blocking finding(s)
    HEAD moved from 441508da to 012d6446
    STALE for 104 file(s) edited after the run started
── by check ──   1  test
── by code ──    1  TEST-FAIL
```

Nine checks ran and eight passed, so "8/9 checks passing" is confirmed. The `test` finding is **not**
5 pre-existing test failures. The full raw output for the check contains no `×`, no `FAIL`, no
`Test Files` summary and no parsed failure of any kind; it ends in a process crash:

```
Error: Invalid package config /Users/gregoryiteen/github/total-recall/package.json.
    at getNearestParentPackageJSON (node:internal/modules/helpers:87:20)
  code: 'ERR_INVALID_PACKAGE_CONFIG'
```

The report itself says `test exited 1 with no parsed findings`. The run started at 17:52:32, exactly
when the sweep apply and the four commits were landing, and 104 files went stale during it; a torn
read of `package.json` is the plausible cause. `package.json` parses cleanly now
(`jq -e '.name, .version'` → `"total-recall-brain"`, `"3.52.24"`), so the failure is transient and
environmental. I could not locate a receipt with id `573ff825` anywhere in the brain or the repo
(glob for `**/*573ff825*` returned no files), so the "5 pre-existing test failures" figure is
**not corroborated by any raw evidence I could reach**.

**No new gate failure is attributable to this work.** The failing check is `test`, its cause is a
concurrent-write crash, and no other check regressed. I did not re-run the suite: raw `vitest` is
gated, the run takes ~16 minutes on the Mac mini, and the lead asked that the daemon not be
disturbed while the batches dispatch.

### F. `task priority` is implemented but undiscoverable

The command works and refuses bad input correctly:

```
$ total-recall task priority
  Error: priority requires <slug> <value> (high | normal | low | absolute | 0-100)
```

but it is absent from the `Commands:` list in `total-recall task --help`, and
`total-recall task priority --help` prints the generic task help with no line for it. A capability
added specifically so an operator can promote starved work cannot be found from the help surface.

### G. The install is a staged overlay, not a release

Claim 5 now passes, but the install remains a hand-staged copy of an uncommitted working tree. There
is no release, no tag and no committed revision that reproduces it, so the next checkout edit
silently de-synchronises the running system again — which is exactly what happened at 01:14:0xZ
during this verification.

### H. Reviews cancelled outside the archive rule lose their evidence

The operator rule guarantees evidence retention for the *archive* path, and that path holds. Reviews
cancelled by any other path do not get that guarantee, and some have no retained evidence at all.
Sampling the first 31 cancelled `lesson-review-*` tasks (not a random sample — list order):

```
sampled cancelled lesson-review tasks: 31  evidence present: 24  dangling: 6
DANGLING: lesson-review-07a4e009c22f-11-14
DANGLING: lesson-review-08c0f76097a1-1-1
DANGLING: lesson-review-0e2f37121235-1-1
DANGLING: lesson-review-13d303bbbce1-1-1
DANGLING: lesson-review-1594fa7f75e8-1-10
DANGLING: lesson-review-1c624bcc79c6-3-3
```

`lesson-review-1594fa7f75e8-1-10` is the clearest case: its envelope still points at
`.../lesson-reviews/lesson-review-1594fa7f75e8-1-10.jsonl`, but neither that file nor a `.done`
marker exists. Its `cancellation_reason` is `Task cancelled by task cancel`, so the archive rule
never saw it and it is in no batch. There are 4320 cancelled tasks in the global queue. The 110
archived items are safe; the surrounding cancelled population is not.

### I. The archive can never discharge its audit debt, and `exhausted` is unreachable

`owesAudit(task)` reads `task.payload.audit_generation` and requires it to be below
`LESSON_STALE_MAX_GENERATIONS` (3). The `-auditN` chain does carry a generation — the item archived in
claim 1 reads `generation 1` — but the 110 original archived reviews carry no such field at all:

```
$ total-recall task show lesson-review-e91aa1754700-2-11-r1 --global | jq -c '{payload_audit_generation:(.payload.audit_generation // "ABSENT")}'
{"payload_audit_generation":"ABSENT"}
```

Nothing writes the field back onto an archived review, because `auditBatchFor` sets
`audit_generation` on the *batch*, not on the items it audits. So the 110 originals are counted as
owing an audit forever. Confirmed with a read-only preview:

```
$ total-recall lessons sweep --global          # preview, no --apply
{"considered":110,"archived":0,"audits":0,"exhausted":0,"failures":0}
```

- `considered` is pinned at 110 permanently. Every cycle will log `110 stale item(s) in the
  30-minute window` forever, long after nothing is stale (see finding D).
- The `exhausted` branch and `LESSON_STALE_MAX_GENERATIONS` are dead code on this path: generation
  never advances, so the replacement limit can never be reached.
- The sweep is idempotent and creates no work, so this is a permanent reporting defect, not a leak.

### J. The archive archived its own audit work, then generated replacement audit work

This is the most serious adversarial result. `isLessonReviewWork()` classifies by slug prefix:

```
39: export function isLessonReviewWork(task) {
41:   if (REVIEW_EXECUTORS.has(task?.executor)) return true;
42:   return slug.startsWith('lesson-review-') || slug.startsWith('lesson-fix-');
43: }
```

A `lesson-fix-*-audit1` task is an *audit*, but its slug starts with `lesson-fix-`, so the staleness
rule treats it as review work. All 25 of them were pending, none had dispatched (`execution_job:
null`), and all were past the window — so the 01:25:42 sweep archived every one of them:

```
{"status":"cancelled","cancelled_at":"2026-12-08T01:25:41.916Z","cancellation_reason":"Stale Lesson Review archived at the 30-minute limit; batched for audit against the current code (age 33m, generation 1)"}
```

The audit work the archive owed was therefore destroyed before it ran, and because an archived item
with the stale reason still owes an audit, the same cycle queued **two brand-new batches to audit the
archived audits**:

```
$ ls $Q/lesson-audit-batch-*.md
lesson-audit-batch-03c8c92436b3.md   22847 bytes  18:14
lesson-audit-batch-182a4456399e.md   49548 bytes  18:25   <- new
lesson-audit-batch-81c04f5a56d2.md   22840 bytes  18:14
lesson-audit-batch-890645a40917.md   41620 bytes  18:14
lesson-audit-batch-bb063f775f1e.md   40313 bytes  18:25   <- new
lesson-audit-batch-bd32df062cac.md   38074 bytes  18:14
lesson-audit-batch-dc523474f7a0.md   10068 bytes  18:14
```

`archived` went 110 → **135** and the global brain now holds **7** pending audit batches whose item
slots total 160 for 135 owed items:

```
{"slug":"lesson-audit-batch-03c8c92436b3","status":"pending","priority":70,"items":25,"execution_job":null}
{"slug":"lesson-audit-batch-81c04f5a56d2","status":"pending","priority":70,"items":25,"execution_job":null}
{"slug":"lesson-audit-batch-890645a40917","status":"pending","priority":70,"items":25,"execution_job":null}
{"slug":"lesson-audit-batch-bd32df062cac","status":"pending","priority":70,"items":25,"execution_job":null}
{"slug":"lesson-audit-batch-dc523474f7a0","status":"pending","priority":70,"items":10,"execution_job":null}
{"slug":"lesson-audit-batch-182a4456399e","status":"pending","priority":70,"items":25,"execution_job":null}
{"slug":"lesson-audit-batch-bb063f775f1e","status":"pending","priority":70,"items":25,"execution_job":null}
```

The batch slug is a hash of the owed set, so when the owed set grows the chunk boundaries move and
the old slugs stop describing any current chunk. `sweepStaleLessonReviews` never cancels a batch it
supersedes, so the original five remain pending alongside the two replacements and the grouping is no
longer a clean partition — audit work is now duplicated as well as delayed. The chain is bounded
(batch slugs do not start with `lesson-review-`/`lesson-fix-`, so batches are not themselves archived),
but the rule's intent — archive so the evidence gets audited — was defeated for 25 items, and the
end state now contains more audit work than it started with.

### K. The receipt surface verifies nothing, so "completed" cannot be distinguished from "completed with no output"

The task brief requires `total-recall lesson-receipt-verify <lesson-task>` for representative items.
Run against three items spanning the end state, it returns no verifiable record for any of them:

```
$ total-recall lesson-receipt-verify lesson-review-e91aa1754700-2-11 --global
{"task":"lesson-review-e91aa1754700-2-11","status":"cancelled","source":"e91aa1754700/turns/2-11","receipt":"not-recorded","placements":[],"attempts":[],"rules":[],"job":null,"command":null}

$ total-recall lesson-receipt-verify lesson-fix-9645b18bd020a41a --global
{"task":"lesson-fix-9645b18bd020a41a","status":"cancelled","source":"flag:2026-12-07T20:37:53.754Z","receipt":"not-recorded","placements":[],"attempts":[],"rules":[],"job":null,"command":null}

$ total-recall lesson-receipt-verify lesson-review-1594fa7f75e8-23-31 --global
{"task":"lesson-review-1594fa7f75e8-23-31","status":"completed","source":"1594fa7f75e8/turns/23-31","receipt":"not-recorded","placements":[],"attempts":[],"rules":[],"job":null,"command":null}
```

Eight of eight sampled **completed** lesson reviews return `receipt: "not-recorded"` with zero
attempts, zero rules, `job: null` and `command: null`:

```
lesson-review-1594fa7f75e8-23-31   {"status":"completed","receipt":"not-recorded","attempts":0,"rules":0,"job":null,"command":null}
lesson-review-1a4c1ea76533-1-1     {"status":"completed","receipt":"not-recorded","attempts":0,"rules":0,"job":null,"command":null}
... 6 more, all identical
```

`execution_job` is also null on those completed tasks, and their `result` field is only the envelope's
requested landing config (`{"land":"inbox","promote_via":"draft"}`), not an outcome record.

This matters because the task explicitly asks me to report "completed with no model output" as a
failure rather than accept it, and the owning CLI cannot answer the question. Scoped honestly: I
checked the receipt surface, `execution_job`, and `memory-inbox/pending` (newest artifact 09:24 local,
while those reviews completed at 10:01:03 and 10:20:21). I did not exhaustively trace every possible
landing path — the vault did receive two `remember`-CLI writes at 09:59:53/56, but their provenance is
`source.type: remember-cli` / `session_id: remember-session`, which is an explicit agent write, not a
review. So I cannot assert that those reviews produced nothing; I can assert that **no owning surface
records what they produced**, which makes the end state unverifiable through the CLI that exists for
exactly that purpose.

Environmental note observed in the brain log during verification, unrelated to this work but relevant
to the next gate run: `{"subsystem":"watchdog","message":"Disk space >80% used. Log rotation advised."}`.

---

## What could not be proven

1. **A live audit dispatch.** No batch had dispatched by the end of verification, so
   `dispatch_revision`, `archived_bound_revision` and `dispatch_at` are unpopulated and the
   dispatch-time revision re-resolution is verified by code inspection plus install parity only, not
   by observing a real audit run against a current revision.
2. **Receipt `573ff825`.** No file matching that id exists under the global brain or the checkout, and
   the gate report exposes no such id.
3. **The "5 pre-existing test failures".** No raw evidence supports it. The only raw failure signal is
   the `ERR_INVALID_PACKAGE_CONFIG` crash, with `no parsed findings`. I did not re-run the suite to
   enumerate failures, so I cannot say whether five specs would fail on a clean run — only that this
   receipt does not show them.
4. **That the review path is repaired.** I verified the queue end state. I did not verify that an
   approved model now exists for the `total-recall/lessons` profile, and finding A says the failure
   mode that produced 73 of the 110 archives is a configuration condition, not a code condition.
5. **That the batches will run.** They are priority 70 and pending, but dispatch is gated on host
   capacity, which was saturated at 01:05 and 01:10 and is outside this task's control.
6. **Exhaustive per-item `task show`.** The five batches were read in full through `jq`, and three
   archived items were read individually through the CLI. The remaining items were verified from the
   batch payloads (`archived_status`, `archived_reason`, `sessionPath`) rather than one CLI call each.
7. **Any state after 2026-12-08T01:25:57Z.** The target moved three times during this run — the install
   was re-staged, and the daemon restarted twice (pid 19795 → 5123 → 58687). These results describe the
   frozen target above plus the two sweep cycles observed at 01:19:50Z and 01:25:42Z, and nothing later.
8. **That the five-original-batch grouping still partitions the owed set.** It does not: after the
   01:25:42 sweep the global brain holds 7 pending batches totalling 160 item slots for 135 owed items.
   I did not attempt to determine which items are now double-covered, because that requires deciding
   which of the seven batches will actually run, and none has dispatched.
9. **That the audit debt is ever discharged.** With `archived` at 135, `pending` at 18 and no batch
   dispatched, the end state is "archived and awaiting audit", not "audited". Whether the rule's
   purpose is met depends on dispatch, which was still capacity-gated when verification ended.
10. **What any Lesson Review actually produced.** `lesson-receipt-verify` returns
   `receipt: "not-recorded"` for every item I tried, cancelled and completed alike, so the receipt
   criterion could only be reported as "the owning surface records nothing", not as a verified
   outcome. See finding K.
