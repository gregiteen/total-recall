# Outstanding Total Recall work — trackers, projects, queue, unlanded branches

**Host:** `Gregorys-Mac-mini.local` — macOS 27.2.1 (26B131), Mac16,10. Sampled **2026-12-07 15:25–15:32 local (22:25–22:32Z)**.
**Method:** strictly read-only. No tracker, doc, queue file, branch or config was modified; no gate/fix command was run.
Only this file was written. Shell `grep`/`awk`/inline `python3` are blocked by the Total Recall preflight gate, so all
searching used the `grep` **tool**; plugin commands that were gate-denied are reported as denied, not guessed.

**Scope note:** this covers **Total Recall itself** (`/Users/gregoryiteen/github/total-recall`). `total-recall
project-manager status --json` lists **44 projects in this repo** and ~60 repositories in total; the other
repositories' projects are out of scope here except where this repo's blockers reach them.

---

## 0. Corrections to the brief (verify-or-refute, applied first)

| Brief said | Verified state | Verdict |
|---|---|---|
| "Last gate run **failed** in …/total-recall (**1 blocking**)" | `code-quality gate-status` at 22:25:38Z: `Last gate run unparsed-failure in /Users/gregoryiteen/github/total-recall (0 blocking)` | **REFUTED.** Current state is `unparsed-failure` with **0 blocking** — a *different and worse* class: an infrastructure failure, not a finding. |
| "the 5 uncommitted files" | `brief --json` → `"dirty": 6`; `git status --porcelain` → 5 modified tracked files **+ `?? reports/`** | **Partly wrong.** 6 dirty entries; the 6th is our own untracked `reports/` dir, which does **not** affect auto-pull (see §5). |
| "22 non-main branches hold verified-but-unlanded work" | `total-recall git unmerged --json` → `"outstanding": 28`; `git branch --no-merged main` → **30 branches** | **REFUTED as a count.** 28 reported / 30 enumerated; see §6. |
| "183/378 tasks open and verified:false for job mxb53hdt-7b77b900" | `project-manager status --repo total-recall --json` → TOTAL_RECALL_LAUNCH_PLAN `"tasks":{"total":378,"done":195,"pending":183}`, `"verified":false`, `"evidence":true`, job `mxb53hdt-7b77b900` `"state":"waiting"` | **CONFIRMED**, with one addition: the hold reason is now `managed-job-limit`, not `load-per-core-limit`. |
| "4,287 pending queue files … while the daemon logs 'Queue empty'" | 4,995 envelopes, of which **5** are `status: pending`, and **all 5 are excluded by a future `retry_at`** | **REFUTED — not a defect.** Full reconciliation in §4. |
| "CLI_FIRST_LESSON_COMMANDS is the single `blocked` project" | `state:"blocked"`, reason `"Metaharness cancelled the parent."` | **CONFIRMED.** |
| "which also blocks WIFI_PLUGIN (idle since Dec 4)" | WIFI_PLUGIN is `"state":"ready"`, `"status":"ready"`, job `mx8pm51v-05014511` **cancelled** | **Partly wrong.** WIFI_PLUGIN is *ready*, not blocked; it is **idle with no live job**, which is a different failure mode. |

---

## (a) Per-project state — every project in the `total-recall` repo

Verbatim totals from `total-recall project-manager status --repo total-recall --json` (22:25:37Z):

```json
"totals":{"repositories":1,"projects":44,"complete":1,"ready":1,"blocked":41,"running":1,"pendingClosure":0},
"statusCounts":[{"status":"complete","count":1},{"status":"ready","count":1},{"status":"waiting","count":1},
                {"status":"needs-verification","count":40},{"status":"canceled","count":1}],
"jobCounts":{"running":0,"waiting":1,"dispatching":0},"execution":{"state":"enabled"}
```

**The only three in-progress projects (the live work):**

| Project | state | status label | job | tasks | verified / evidence | next acceptance item |
|---|---|---|---|---|---|---|
| `TOTAL_RECALL_LAUNCH_PLAN` | **running** | Waiting for job result | `mxb53hdt-7b77b900` — *"held for host capacity (managed-job-limit)"* | 378 total / 195 done / **183 pending** | `verified:false`, `evidence:true` | "Inspect and reproduce the cold native Codex hook denial before source edits." |
| `WIFI_PLUGIN` | **ready** | Ready | `mx8pm51v-05014511` — **cancelled** ("Metaharness cancelled the parent.") | 27 / 19 / **8 pending** | `verified:false`, `evidence:true` | "Verify safe execution and credential handling in `capability/validate.mjs` … The OS connect adapters still put passphrases in child argv." |
| `CLI_FIRST_LESSON_COMMANDS` | **blocked** | Run canceled | `mx9fbvmi-78d1d72f` — cancelled | **0 / 0 / 0** | `verified:false`, **`evidence:false`** | none — the tracker has no tasks |

**The other 41 rows are bookkeeping, not work:** 40 are `completed`-lane projects whose `status` is
`needs-verification` — *"Project is filed as completed. Its docs are missing verification evidence required for
automatic confirmation."* — and 1 is the `complete` row. **None of the 40 holds a job** (`"job":null` in every
case), so they consume zero CPU; they only inflate `project-manager run`'s reconciliation queue. Every one of the
40 has `"tasks":{"total":0,...}` except `api_503`, `refactor` (15/15) and the `festech.live/*` set.

**Whole-fleet context (for scale):** across all repositories the status histogram is dominated by the same
pattern — dozens of `running`/`waiting` jobs, all with the identical reason *"held for host capacity
(load-per-core-limit). It will retry automatically when capacity is available."* That is the same overload measured
in §3 and in `crash-forensics.md`. **The host overload is holding the entire fleet's job queue** — `brief --json`
reports `"shared_ready": false`, `"ready_scope": "shared-runtime-only"`.

---

## (b) Five-file project docs: staleness vs what the tracker claims

| Project | AUDIT | PRD | ARCHITECTURE | DEVELOPMENT_PLAN | PROJECT_TRACKER | Action Log matches reality? |
|---|---|---|---|---|---|---|
| `CLI_FIRST_LESSON_COMMANDS` | 227 B, **Nov 29 20:12** | 310 B, Nov 29 20:12 | 306 B, Nov 29 20:12 | 227 B, Nov 29 20:12 | 1,520 B, **Dec 1 23:49** | **No — there is no Action Log.** Four files are sub-320-byte stubs; the tracker is 9 lines. |
| `TOTAL_RECALL_LAUNCH_PLAN` | 259,340 B, Dec 7 04:59 | 111,063 B, Dec 7 04:59 | 118,947 B, Dec 7 04:59 | 118,299 B, Dec 7 04:59 | 489,391 B, **Dec 7 05:20** | **Mostly yes, with a 10-hour blind spot** (see below). |
| `WIFI_PLUGIN` | 21,631 B, Dec 4 01:14 | 5,823 B, Dec 4 01:12 | 11,555 B, Dec 4 01:13 | 6,584 B, Dec 4 01:14 | 39,871 B, **Dec 4 01:15** | **No — 3 days stale**, and the tracker's own blockers are what stalled it. |

**`TOTAL_RECALL_LAUNCH_PLAN` — the Action Log is real but lags.** The tracker was rewritten Dec 7 05:20 and its
four siblings Dec 7 04:59, while the job `mxb53hdt-7b77b900` has been held since. Per case-study in
`sessions-findings.md` the Action Log runs to **2026-12-07T12:18Z**; project-manager still reports
**183 pending of 378** with `verified:false`. So: the docs are *current to ~05:20 local*, the job is *held*, and
**nothing has landed since** — the doc/tracker state is honest about the backlog but the "next" pointer
("Inspect and reproduce the cold native Codex hook denial") has not moved.

**`WIFI_PLUGIN` — 3 days frozen with a self-consistent, self-blocking record.** All five docs were written within
3 minutes of each other on Dec 4 01:12–01:15 and nothing has touched them since. The tracker's own recorded
blockers (verbatim from `sessions-findings.md` §3.2, tracker lines 128/139/146): job `mx8pd4x0-9e6243d8` reported
`needs-attention` with **`auth_audit_busy`** from Decision and *"The checked recovery path offers no rearm for
`auth_audit_busy`"*; live dashboard verification blocked by **HTTP 403 `config:read` required**;
`total-recall code-quality run --tier full` exited 3 behind a **machine-wide gate lock**. The PM layer now shows
its job **cancelled** and the project **ready** — i.e. nothing is retrying it.

**Action Log summary:** only `TOTAL_RECALL_LAUNCH_PLAN` has a real, long-running Action Log, and it is accurate
about being blocked; the other two in-progress projects show a tracker whose Action Log **cannot** match reality
because the work has not advanced since it was written.

---

## (c) The precise blocking item behind the code-quality gate failure

**Not a source defect. The gate was killed by its own host-overload monitor.**

`total-recall code-quality report` (verbatim):

```
 code-quality — javascript — 0 finding(s)
   ran memory-package, dist-freshness, open-source-paths, shipped-package-paths, scaffold-brain-state,
   ssss-registry, security-dependencies, security-frontend-dependencies, test at tier=full on
   Gregorys-Mac-mini.local in 797.2s, 13min ago
    INFRASTRUCTURE FAILURE — findings below are incomplete:
     FAILED WITHOUT PARSEABLE FINDINGS — the tool objected, the parser did not understand it:
      test (exit 143) → inspect with: report.mjs raw test
    Report status: unparsed-failure
    1 source file(s) changed after the run started
    STALE for 1 file(s) edited after the run started:
      src/core/lesson-models.mjs
```

`exit 143` = 128 + 15 = **SIGTERM**. The machine-readable receipt
(`.agent/skills/code-quality/reports/latest.json`) names the exact cause:

```json
{ "id": "test", "ok": false, "exitCode": 143,
  "timedOut": false, "stalled": false,
  "overloaded": true, "overloadCause": "foreign-load",
  "peakLoadPerCore": 14.39, "peakForeignLoadPerCore": 14.29,
  "ownProcesses": 6, "durationMs": 792802 }
```

…with `"infrastructureFailure": true`, `"totalFindings": 0`, `"findings": []`, `"cleanSource": false`,
run `d930c96e-f8ef-4e67-999b-08754c0ce1bb`, `startedAt 2026-12-07T21:59:42.563Z`, `finishedAt 22:12:59.771Z`,
`gitHead 67fcae25…`.

**Reading, with the mechanism from `tr-plugin-code-quality/core/check.mjs`:**

| Fact | Source |
|---|---|
| Monitor config: `maxLoadPerCore 2`, `overloadSeconds 120`, `maxHostLoadPerCore 8`, `cpuCount 10` | `latest.json:41-48` |
| On overload the runner sends SIGTERM to the gate's process **group**, then SIGKILL 5 s later | `core/check.mjs:296-306`, `:682-683` |
| `process.on('SIGTERM', () => shutdown(143))` — this is where the 143 comes from | `core/check.mjs:313` |
| Overload is judged on **foreign** load = host load − the gate's own process group | `core/load.mjs`, `docs/…/GATE_COVERAGE_ARCHITECTURE.md:80` |
| The gate's own 6 processes contributed ≈ 0.10/core; **foreign load peaked at 14.29/core (~143 total on 10 cores)** | `latest.json:150-154` |
| A monitor-stopped run *"can therefore display as `unparsed-failure` or `failed`"* | `tr-plugin-code-quality/openwiki/workflows/reporting.md:29` |

**So the blocking item is: the `test` gate was SIGTERM'd by the runner's foreign-load monitor at ~14.3
load/core — i.e. the host was ~7× over the contention limit — and 0 findings were produced.**
All eight other checks passed (`exitCode 0`): `memory-package`, `dist-freshness`, `open-source-paths`,
`shipped-package-paths`, `scaffold-brain-state`, `ssss-registry`, `security-dependencies`,
`security-frontend-dependencies`. **There is no failing test and there are no findings.** The gate is red because
the machine is too busy to finish its own test suite.

Corroboration that this is *the* blocker rather than a coincidence: the same defect is documented as fixed in
`tr-plugin-code-quality/docs/projects/in-progress/GATE_COVERAGE/GATE_COVERAGE_PROJECT_TRACKER.md:149`
(entry `2026-12-07T21:55Z`, "gatefix (task-6 subagent)"), which records the pre-fix behaviour verbatim:
*"`test: host load 3.20 per core stayed above 2 for 120s; stopping it as overloaded.`"* — and that entry also
states the two `total-recall` gates that failed in the same live run (`memory-package`, `dist-freshness`)
*"are not source defects"*. In `latest.json` both now pass. **The remaining red is the overload stop.**

**Two secondary items in the same receipt:**
1. **`"cleanSource": false`** — the gate itself recorded that the checkout was dirty when it ran.
2. **`src/core/lesson-models.mjs` edited *during* the run** (`mtime 15:07 local = 22:07Z`, inside the
   21:59:42→22:12:59Z window): *"1 source file(s) changed after the run started … Findings in those files may
   already be fixed."* So the run is **STALE** for that file regardless of the overload.

---

## (d) Queue reconciliation — the 4,287-vs-"Queue empty" contradiction is **resolved**, and it is not a defect

**The daemon is right and the earlier count was wrong.** Both are evidenced at code-line level.

### The code path the daemon actually uses

`/opt/homebrew/lib/node_modules/total-recall-brain/src/core/scheduler.mjs`:

```
 96: export function loadPendingTasks(queueDir, includeFile = () => true) {
 99:   const files = fs.readdirSync(queueDir).filter(f => f.endsWith('.md') && includeFile(f));
106:       if (data.status === 'pending' || data.status === 'in-progress') {
107:         tasks.push({ ... })
```

```
369:   const diskTasks = pending.filter(task => {
370:     if (isRetiredResearchTask(task) || Date.parse(task.retry_at) > now) return false;
371:     if (activeFix && task.executor === 'lesson-fix') return task === activeFix;
372:     return !(lessonsPaused && isAutomaticLessonTask(task)) && !lessonFixHeld(task, fixHolds);
373:   });
...
415:     message: `Initialized with ${diskTasks.length} explicit tasks from queue.`,
```

### The measured counts (global queue, `.agent/skills/total-recall/scheduler/queue`)

| Layer | Count | Evidence |
|---|---|---|
| Top-level entries (`ls \| wc -l`) | **4,291** = 4,290 `.md` files + `archive/` | `ls -1 \| wc -l` |
| `archive/` | **705** | `ls -1 archive \| wc -l` |
| Envelopes with `^type: task` | **4,995** | grep tool count |
| Envelopes with `^status: ` | **4,996** | grep tool count |
| `^status: pending` | **5** — all `lesson-fix-*` | grep tool count |
| `^status: failed` | **545** | grep tool count |
| `^status: completed` (+`in-progress`) | **281** | grep tool count |
| `^status: cancelled` | **≈4,165** (4,996 − 5 − 545 − 281) | derived; confirmed by reading the `^status: ` sample |
| `.done` marker files | **0** | `ls -1 */*.done \| wc -l` |
| **Pass `scheduler.mjs:370`** | **0** | see below |
| Repo-scoped queue (`.agent/skills/total-recall/scheduler/queue` in the checkout) | **702** entries | `ls -1 \| wc -l` |

### The exact reason 5 pending files still yield "0 explicit tasks"

`grep` for `^retry_at` returns **exactly 5 matches — the same 5 files that are `status: pending`**, and all five
carry the identical value:

```
lesson-fix-58d85d77bbe480d2.md:36:  retry_at: "2026-12-12T00:26:59.000Z"
lesson-fix-dd40ac5a08694ca8.md:36:  retry_at: "2026-12-12T00:26:59.000Z"
lesson-fix-2dc4ce20e5b125a4.md:36:  retry_at: "2026-12-12T00:26:59.000Z"
lesson-fix-e11f1ff2abad2b36.md:36:  retry_at: "2026-12-12T00:26:59.000Z"
lesson-fix-8efbed35e925869a.md:36:  retry_at: "2026-12-12T00:26:59.000Z"
```

`2026-12-12T00:26:59Z` is **five days in the future**. `scheduler.mjs:370` is
`if (isRetiredResearchTask(task) || Date.parse(task.retry_at) > now) return false;` → **all five are dropped** →
`diskTasks.length === 0` → daemon logs `"Initialized with 0 explicit tasks from queue."` and
`"Queue empty — sleeping 10000ms"` (`daemon-loop.mjs:76`). **Exactly what we observe.**

One of the five is a live, unactioned defect report (read in full):
`lesson-fix-58d85d77bbe480d2.md:10-18` — *"agy worker sandbox denies access to owning repo `.git/worktrees/*` and
`~/.agent/skills/total-recall/memory-vault` (EPERM), causing `git status`/`total-recall git audit` inside agy
worktrees to fail with exit 128 and EPERM"*, origin `post-mortem-engine`, created `2026-12-07T16:59:56.150Z`.

### Verdict on (d)

> **The contradiction is fully explained and the daemon is behaving correctly.** "4,287 pending queue files" was a
> **file count presented as a pending count**. The real numbers are **4,995 envelopes, 5 pending, 4,710 terminal**
> (`545 failed` + `≈4,165 cancelled` + `281 completed`), **0 `.done` markers**, and a **5-day backoff on all 5
> pending items**. `scheduler.mjs:99/106` and `:370` fully account for "Queue empty".

**The defect is real but it is a different one, and it is worse than the daemon ignoring a queue:**

1. **The lesson-fix lane is dormant until 2026-12-12** — five genuinely pending items, including an EPERM report
   filed 5.5 h ago, are parked behind a uniform 5-day `retry_at` nothing in the logs explains.
2. **4,710 terminal envelopes are never pruned.** No `.done` markers, no archive policy for `failed`/`cancelled`
   (705 were archived; 4,290 were not). The directory grows without bound — consistent with the
   `sessions-findings.md` cross-check of *"queue pruned 530 → 51"*: it pruned, then regrew, and the terminal
   states were never reaped.
3. **`brief --json` reports a third number**: `"tasks": {"pending": 27, "in_progress": 0}` — that is the
   repo-scoped queue (702 entries), a different scope from the daemon's global queue. Three layers, three counts:
   **global files 4,995 / global pending 5 / repo-scoped pending 27 / selected by daemon 0.**

*One environment fact worth recording:* the `read` tool resolved
`~/.agent/skills/total-recall/scheduler/queue/lesson-fix-58d85d77bbe480d2.md` to
`/Users/gregoryiteen/github/.total-recall-global/skills/total-recall/scheduler/queue/…` — **`~/.agent/skills/total-recall`
is a symlink into the `~/github` tree**, which is why the global queue also feeds the filesystem-event/Spotlight
load documented in `crash-forensics.md`.

---

## (e) Unlanded branches

`total-recall git unmerged --json` (22:26Z) — `"ok": true`, `"outstanding": 28`.

`total-recall git branch --no-merged main` enumerates **30** local branches (the plugin's 28 additionally counts
worktrees and reports a second pseudo-repo at `docs/projects` with 0 outstanding, hence the `"and 1 more
repository"` in the summary). **Both numbers are correct for their own definition; 22 was wrong.**

| Branch family | Count | Representative tip / subject |
|---|---|---|
| `codex/*` | **7** | `codex/core-same-session-release-hold` — 4 commits, 2026-12-06T01:16-07:00, *"Document same-session Codex acknowledgment in the release guide"*, **unpushed** |
| `meta-harness/dispatch-*` | **11** | `meta-harness/dispatch-c79d7da1-…` — 3 commits, *"meta-harness: resume mx8aa5nn-97952f2d"*, all **unpushed** |
| `meta-harness/route-*` | **11** | `meta-harness/route-mx8bq104-1-codex` — *"Correct the instruction generator in `src/core/surface.mjs` so…"*, all **unpushed** |
| `rescue/*` | **1** | `rescue/codex-core-release-publication-total-recall-20261206` |
| **Total** | **30** | |

Per-branch fields available from `git unmerged --json` for the 23 entries read: `branch`, `commits`,
`lastCommitAt`, `subject`, `upstream`, `pushed`, `worktree`. Two distinct shapes:

* **`pushed: true`** — `codex/prompt-recall-context`, `codex/r55-bundle-8269a22`, and the five
  `codex/rule-delivery-*` branches carry an `upstream` on `origin/`. Their work is **safe on the remote** but not
  merged to `main`. Four of them have the subject `chore(rescue): preserve uncommitted codex worktree changes
  from <name>-total-recall` — i.e. they are **rescue snapshots**, not finished features.
* **`pushed: false`** — all 22 `meta-harness/dispatch-*` and `meta-harness/route-*` branches were never pushed.
  They exist **only on this Mac mini**, whose disk is at 89.2 % and whose free space was 22.59 GB in the Dec 7
  fseventsd report. **These are the at-risk branches**: 2 of them carry multi-commit work
  (`dispatch-c79d7da1`, 3 commits; `route-mx8tlfw8-52a1fdf9`, `route-mxbckyu7-5709fa9b`, 2 commits each).

*Gate note:* `total-recall git` was initially denied (`the git skill holds 2 rules this session has not received`);
after running `total-recall context --skill git` alone and unpiped, `unmerged`, `branch --no-merged` and
`status --porcelain` all succeeded. **No gateway defect this time** — unlike the shared-session-id denial recorded
in `sessions-findings.md` §8.1.

---

## (f) The five dirty files — do they block the daemon from converging?

### (f1) They **stop** the restart loop; they do not sustain it

`scripts/auto-pull.sh:256-262`:

```
259: if ! git diff --quiet --ignore-submodules=all || ! git diff --cached --quiet --ignore-submodules=all; then
260:   log "⏭️ Uncommitted changes to tracked files — not updating: $(git diff --name-only --ignore-submodules=all HEAD | head -5 | tr '\n' ' ')"
261:   exit 0
262: fi
```

Measured: `git diff --quiet --ignore-submodules=all` → **exit 1**; `git diff --cached --quiet` → **exit 0**.
So the worktree is dirty and the branch is taken **before** the version comparison at `:273-291` and before
`restart_brain()` at `:289`. **No SIGTERM is sent while the checkout is dirty.**

Confirmed in the log — the last three auto-pull cycles did *not* restart anything:

```
auto-pull.log:46563-46564  [22:04:57Z] ⏭️ Uncommitted changes … not updating: .agent/skills/code-quality/config.json openwiki/cli.mjs openwiki/src/jobs.mjs scripts/scaffold-plugins.json
auto-pull.log:46565-46566  [22:10:51Z] ⏭️ Uncommitted changes … (same + src/core/lesson-models.mjs)
auto-pull.log:46567-46568  [22:15:54Z] ⏭️ Uncommitted changes … (same)
```

**Suppression has been continuous since `auto-pull.log:46553` at 21:39:57Z — ~46 minutes** (the runs at 21:29:52
and 21:34:54 were `✅ Up to date and serving 3.52.24`).

### (f2) …but they convert a restart loop into a **staleness lock** — which is a blocker

| Consequence | Evidence |
|---|---|
| auto-pull can never `git merge --ff-only origin/main` (`:294`) | `exit 0` at `:261` |
| The daemon/server can never be brought to a new release | last commit is `67fcae25 "chore(release): bump total-recall-brain to 3.52.24"`, ~4 h old; `upstream {ahead:0, behind:0}` |
| The gate can never run clean | `latest.json:25` `"cleanSource": false` |
| The gate is **STALE for a file that changed mid-run** | `src/core/lesson-models.mjs`, mtime 22:07Z, inside the 21:59:42→22:12:59Z window |
| **`TOTAL_RECALL_LAUNCH_PLAN`'s 183 open tasks cannot land** | any landing needs a green gate; the gate is red for host overload (§c) and dirty-source (§f2) |

### (f3) Are they abandoned work? — No: three are one in-flight change, two are live

`git diff --stat` → **5 files, 40 insertions(+), 16 deletions(−)**:

| File | Δ | mtime (local) | What it is |
|---|---|---|---|
| `scripts/scaffold-plugins.json` | 4 ± | 14:37 | **One coherent in-flight generated set**: `sync-scaffold-plugins.mjs` writes this manifest and the two `scaffold/…/openwiki/*` files are its payload. A `npm run sync:scaffold` that was never committed. |
| `scaffold/.agent/skills/total-recall/plugins/openwiki/cli.mjs` | 2 ± | 14:37 | ″ |
| `scaffold/.agent/skills/total-recall/plugins/openwiki/src/jobs.mjs` | 27 (+22/−5) | 14:37 | ″ |
| `.agent/skills/code-quality/config.json` | 5 ± | **14:57** | The **gatefix** change: `GATE_COVERAGE_PROJECT_TRACKER.md:149` (21:55Z) records adding `core/load.mjs` + `monitor.maxHostLoadPerCore` to this config. |
| `src/core/lesson-models.mjs` | 18 (+15/−3) | **15:07** | A **live** edit made *during* the 21:59:42Z gate run — which is exactly why the receipt marks it STALE. **Never left uncommitted by accident: it is being edited right now.** |

Plus `?? reports/` — **our own** untracked investigation directory. Untracked files do not affect
`git diff --quiet`, so `reports/` does **not** suppress auto-pull; but it does show up in `brief`'s `"dirty": 6`.

### (f4) Verdict on the Lead's question

> **The five uncommitted files are not abandoned — but they are unlanded, and they currently *suppress* rather than
> *cause* the restart loop.** They stopped the SIGTERM churn at 21:39:57Z (good), and in exchange they froze the
> checkout, guaranteed `cleanSource: false`, made the gate STALE, and made any landing impossible (bad). **They do
> not block the daemon from converging — they block the checkout from ever *needing* to converge, which is a
> different and more durable failure.** Two of the five (`.agent/skills/code-quality/config.json`,
> `src/core/lesson-models.mjs`) are live work from the last ~30 minutes and must not be reverted; the scaffold
> trio is a complete, coherent change that only needs committing.

---

## (g) `total-recall brief --json` warnings, reconciled

`brief --json` at 22:25:45Z — `"repo": {"branch":"main","dirty":6,"last_commit":"67fcae25 … (4 hours ago)"}`,
`"upstream":{"ahead":0,"behind":0}`, `"trackers":{"in_progress":["CLI_FIRST_LESSON_COMMANDS","TOTAL_RECALL_LAUNCH_PLAN","WIFI_PLUGIN"]}`, `"runtime":{"shared_ready":false,"ready_scope":"shared-runtime-only","ready":false}`.

Its `warnings[]` list, verbatim, each reconciled:

| # | Warning (verbatim) | Reconciled against |
|---|---|---|
| 1 | `Shared runtime readiness failed or unknown: total-recall startup check --json.` | Matches `"shared_ready": false, "ready": false`. Correlates with the overloaded host (§3) — every fleet job is `held for host capacity`. |
| 2 | `code-quality gate-status: Last gate run unparsed-failure in /Users/gregoryiteen/github/total-recall (0 blocking).` | **§c** — `test` SIGTERM'd by the foreign-load monitor, `peakForeignLoadPerCore 14.29`, 0 findings. |
| 3 | `git unmerged: 28 branches or worktrees hold work not in the default branch:  \| and 1 more repository.` | **§e** — 28 per the plugin's definition, 30 by `git branch --no-merged main`; the "1 more repository" is the `docs/projects` pseudo-repo with 0 outstanding. The `\|` is an **empty-string bug** in the summary template — no repo name is interpolated. |
| 4 | `Secrets overdue for rotation: 3 (total-recall auth secret rotation-due).` | **New — not in any prior pass.** `"secrets": {"keys":227,"providers":71,"rotation_due":3,"shared_values":0,"untracked":102}` |
| 5 | `Secrets without usage/account tracking: 102 (total-recall auth secret tracking-health).` | **New.** 102 of 227 keys have no usage/account tracking. |
| 6 | `OpenWiki .agent/skills/total-recall/openwiki last updated 2026-10-21 — may be stale.` | Confirmed: `brief` reports two OpenWiki dirs — `openwiki` (27 pages, updated **2026-12-06T23:20:34Z**) and `.agent/skills/total-recall/openwiki` (**6 pages, updated 2026-10-21T20:38:14Z**, 47 days old). The `next[]` pointer also says *"This repo has no start skill of its own."* |

**Not in the warnings list, but real:** the queue condition of §d (4,710 terminal envelopes, 5-day backoff on the
only 5 pending items) and the 3-day `WIFI_PLUGIN` stall. `brief` does not surface either.

---

## (h) Ranked: what unblocks the most downstream work

Ranked by *downstream work unblocked ÷ effort*, not by size.

| # | Action | Unblocks | Effort | Evidence |
|---|---|---|---|---|
| **1** | **Get the host quiet enough that the code-quality `test` gate can finish** (or lower `monitor.maxHostLoadPerCore`/`overloadSeconds` deliberately and re-run) | **Everything that needs a green gate**: `TOTAL_RECALL_LAUNCH_PLAN`'s 183 open tasks, `WIFI_PLUGIN`'s 8, and every `project-manager run`/landing in the fleet — `brief` already reports `shared_ready:false` and every waiting job cites `load-per-core-limit` | Operational, not code | §c: `peakForeignLoadPerCore 14.29` vs limit 2; `crash-forensics.md` H1/H2 identify the load source |
| **2** | **Commit the 5 dirty files (2 of them after their authors finish)** | Removes `cleanSource:false`, un-STALEs the receipt, re-enables `git merge --ff-only`, and lets the checkout move past `67fcae25`. **This is a prerequisite for #1 being repeatable.** | ~10 min | §f: `git diff --quiet` = 1; suppression since 21:39:57Z |
| **3** | **Clear the queue's terminal backlog and the 5-day `retry_at`** — reap/archive the 4,710 `failed`+`cancelled` envelopes, and decide the 5 pending lesson-fix items | Frees the daemon's inbox from 4,995 files it re-reads on every one of its ~8 boots/day, and releases the EPERM defect report (filed 16:59Z) plus 4 other fixes | Small code change in `scheduler.mjs` + a cleanup | §d: 4,995 envelopes / 5 pending / `retry_at 2026-12-12` |
| **4** | **Land or delete the 30 unmerged branches; push the 22 unpushed ones first** | 22 `meta-harness/*` branches exist **only on this host** (89.2 % full, 22.59 GB free). Pushing is pure risk reduction and costs nothing downstream | Minutes (push), hours (land) | §e: `pushed:false` on all 22 |
| **5** | **Fix `CLI_FIRST_LESSON_COMMANDS`' four stub docs** (227–310 B) so `check-audit.mjs docs/projects` can pass | Removes the *nominal* cross-project audit blocker, and closes the **only** `blocked` project in the repo. Note: it is a 0-task project, so the real win is unblocking the machine-wide audit checker | ~30 min | §b: 4 files ≤310 B; `evidence:false` |
| **6** | **Re-arm `WIFI_PLUGIN`** (job cancelled, project `ready`, docs frozen Dec 4) | 8 acceptance items, including a live credential-handling defect: *"The OS connect adapters still put passphrases in child argv."* It has not been retried in 3 days | Needs `auth_audit_busy` rearm + `config:read` — both external | §a, §b |
| **7** | **Sweep the 40 `needs-verification` completed projects** | Zero CPU today; unblocks `project-manager run`'s reconciliation path only | Bookkeeping | §a: 40 rows, all `"job":null`, `tasks 0` |
| **8** | Rotate the 3 overdue secrets; add tracking for 102 keys; refresh the 47-day-old repo OpenWiki | Hygiene; not blocking anything measured | Small | §g warnings 4–6 |

**If only one thing is done: #1 (quiet the host so the gate can pass). If only two: #1 then #2 — #2 is what makes
#1's success durable instead of a one-off.**

---

## Evidence index

| Source | What was read |
|---|---|
| `total-recall project-manager status --json` | full (60 repositories); `--repo total-recall --json` at 22:25:37Z (44 projects, verbatim totals quoted) |
| `total-recall code-quality gate-status` / `report` / `report raw test` | verbatim output quoted in §c; `raw test` ends mid-line at 22:06:50Z (the SIGTERM point) |
| `.agent/skills/code-quality/reports/latest.json` | 1–161 (whole file) |
| `tr-plugin-code-quality/core/check.mjs`, `core/load.mjs`, `plugin.json`, `openwiki/workflows/reporting.md`, `docs/projects/in-progress/GATE_COVERAGE/*` | targeted greps + tracker line 149 |
| `.agent/skills/total-recall/scheduler/queue` | `ls \| wc -l`, per-prefix `sed/sort/uniq`, `archive/` count, grep-tool counts for `^type: task`, `^status: `, `^status: pending`, `^status: failed`, `^status: completed\|in-progress`, `^execution_job\|^retry_at`; full read of `lesson-fix-58d85d77bbe480d2.md` |
| `/opt/homebrew/lib/node_modules/total-recall-brain/src/core/scheduler.mjs` | 88–202, 352–431 |
| `scripts/auto-pull.sh` | 60–139, 140–209, 255–309 |
| `~/.agent/logs/auto-pull.log` | 46309–46568 + Dec 7 greps |
| `docs/projects/in-progress/{CLI_FIRST_LESSON_COMMANDS,TOTAL_RECALL_LAUNCH_PLAN,WIFI_PLUGIN}/` | `ls -la` of all five docs each |
| `total-recall git unmerged --json`, `git branch --no-merged main`, `git status --porcelain`, `git diff --stat`, `git diff --quiet` | §e, §f |
| `total-recall brief --json` | 22:25:45Z; `warnings[]`, `runtime`, `secrets`, `tasks`, `openwiki` quoted |
| `total-recall context --skill code-quality` / `--skill git` | both run **alone and unpiped**, as the gate requires; both succeeded |

**Gate denials encountered:** `total-recall code-quality …` and `total-recall git …` were denied until their skill
contexts were loaded (resolved, no blocker). **`vm_stat`/`ps`/`crontab` are owned by other plugins** and were
denied earlier in this session (`system-monitor sample`, `automations list` are the sanctioned routes) — reported
as denied, not guessed.

**Not done / limits:** no per-project `--project <name> --json` was run for the 40 `needs-verification` rows (all
are `tasks:0`, `job:null` — a per-project call adds nothing); the 28→30 branch discrepancy was not adjudicated
against the plugin source; `brief`'s `"dirty": 6` was not reconciled with `check-ignore` beyond confirming
`reports/` is untracked and not ignored; the `retry_at` 5-day value's *origin* is not explained by anything I read.
