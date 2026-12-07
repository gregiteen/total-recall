# Outstanding MetaHarness jobs — full inventory and true status (task-5)

**Host:** Gregorys-Mac-mini.local · observed 2026-12-07 22:25Z–22:32Z (15:25–15:32 America/Denver)
**Method:** `total-recall meta-harness` CLI (capacity-status, active-sessions, usage-queue, successors, configuration, included-status), on-disk job state under `~/.agent/skills/total-recall/config/meta-harness/`, `plutil -p` for JSON structure, the `grep` tool for content search, and `git` in each owning repo.
**Read-only:** no job was cancelled, retried, resumed, reordered or dispatched; no signals sent; no sudo. Machine load during this pass: **0.59 load/core** (`capacity-status`, 22:25:28Z).
**Write scope:** this file only.

### Gate note (why these commands are available here)
Task-3 recorded `total-recall meta-harness` as gate-denied. For this task I ran `total-recall context --skill meta-harness` alone, unpiped, with nothing chained or redirected — it returned `skill-rules:meta-harness rules:6` — and every MetaHarness command then ran normally. **No CLI access was denied**, so no fallback-only limitation applies; on-disk state was used as corroboration, not as a substitute.

---

## 1. The eight job ids from the transcript sweep — authoritative state

Ledger status comes from `total-recall meta-harness usage-queue` (the authoritative store). `.status.json` is the on-disk per-attempt record. Where the two disagree, the disagreement is stated.

| # | job id | ledger status | ledger reason | canRetry | queuedAt | finishedAt | on-disk `.status.json` | Classification |
|---|--------|---------------|---------------|----------|----------|------------|------------------------|----------------|
| 1 | `mxb53hdt-7b77b900` | **cancelled** | host-capacity | **false** | 2026-12-06T01:05:16.186Z | **2026-12-06T01:07:33.546Z** | `state: queued`; `"Job mxb53hdt-7b77b900 is held for host capacity (managed-job-limit). It will retry automatically when capacity is available."` | **terminally failed** (stale "will retry" text) |
| 2 | `mx9f7oa9-71a107bb` | **cancelled** | host-capacity | **false** | 2026-12-04T20:12:55.280Z | *(none)* | `state: queued`; `"Job mx9f7oa9-71a107bb is held for host capacity (load-per-core-limit). It will retry automatically when capacity is available."` | **terminally failed** (oldest host-capacity row) |
| 3 | `mxdlpa3r-85a7c9be` | **cancelled** | cancelled | **false** | 2026-12-07T18:25:39.346Z | 2026-12-07T19:52:02.351Z | `state: queued`; result `"Agent step failed"` / `failureKind: agent`; sub-task t1 `"Cancelled by SIGTERM."` | **terminally failed** — *not* "held" |
| 4 | `mxdldjig-f42f6577` | *(attempt-level; not a ledger row)* | — | — | job start 2026-12-07T18:16:31.881Z | 2026-12-07T18:17:59.039Z | `state: cancelled`, `harness: usage-retry`, `"Cancelled by SIGTERM."` | **terminally failed** |
| 5 | `mxdia1m8-9412c3b2` | **cancelled** | cancelled | **false** | 2026-12-07T16:49:49.683Z | 2026-12-07T18:17:58.685Z | `state: queued`; `"Antigravity did not report a version (timeout)"` / `failureKind: not-ready` | **terminally failed** |
| 6 | `mxdl5uis-2e5d9845` | **cancelled** | agent | **false** | 2026-12-07T18:10:32.918Z | 2026-12-07T18:16:36.775Z | `"Agent returned no completed result."` | **terminally failed** |
| 7 | `mxdl5yl6-4232d061` | **cancelled** | agent | **false** | 2026-12-07T18:10:38.108Z | 2026-12-07T18:16:37.409Z | `"Agent returned no completed result."` | **terminally failed** |
| 8 | `mxdidgmg-8ad47325` | *(attempt-level route record)* | — | — | route started 2026-12-07T16:53:34.344Z | last event 16:58:20.053Z | `state: failed`, `harness: agy`, 475 events, `failureKind: goal` | **stalled / unfinished attempt** |

### Verbatim sources for the contested claims

`mxb53hdt-7b77b900` — the earlier pass said "held for host capacity" with stale retry text. **Confirmed, from two independent authoritative sources:**

```
$ total-recall meta-harness successors mxb53hdt-7b77b900
{"ok":true,"original":"mxb53hdt-7b77b900","sessionId":null,"successors":[
 {"id":"mxb54jan-3d1d2911","operation":"usage-retry","startedAt":"2026-12-06T01:06:06.626Z",
  "finished":true,"ok":false,"failureKind":"host-capacity"}]}
```
```
~/.agent/skills/total-recall/config/meta-harness/jobs/mxb53hdt-7b77b900.status.json
{
  "state": "queued",
  "harness": "orchestrate",
  "pid": 27556,
  "started_at": "2026-12-06T01:05:16.533Z",
  "last_event_at": "2026-12-06T01:05:16.534Z",
  "events": 2,
  "result": {
    "ok": false,
    "queued": true,
    "queueId": "mxb53hdt-7b77b900",
    "error": "Job mxb53hdt-7b77b900 is held for host capacity (managed-job-limit). It will retry automatically when capacity is available.",
    "failureKind": "host-capacity"
  }
}
```

**Verdict:** the "will retry automatically" text is **stale and false**. The retry already happened (`mxb54jan-3d1d2911`), it finished `ok:false / host-capacity`, and the ledger records the orchestration as `cancelled / host-capacity` with `canRetry:false`, finished **2026-12-06T01:07:33.546Z** — matching the Launch Plan tracker's terminal-cancellation reading. `mx9f7oa9-71a107bb` carries the identical stale text and has no `finishedAt` at all after ~50 hours.

`mxdidgmg-8ad47325` — the branch-only id the sweep could not resolve. It **does** have a route attempt record; it simply is not a top-level ledger row. Verbatim:

```
~/.agent/skills/total-recall/config/meta-harness/jobs/route-mxdidgmg-8ad47325-1-agy.status.json
{ "state": "failed", "harness": "agy", "pid": 55347,
  "session_id": "bae9322b-8b35-48be-8e4c-91077f47f08d",
  "started_at": "2026-12-07T16:53:34.344Z", "last_event_at": "2026-12-07T16:58:20.053Z",
  "events": 475,
  "result": { "ok": false, "failureKind": "goal", "error":
    "Apply on the Mac mini: `mesh exec 100.64.0.2` failed with EPERM, so the change has not been deployed or run there.\n
     Cancel the 2 stale onboarding-interview tasks on the Mini. Not done.\n
     Prune the 532-item backlog on the Mini. Not done.\n
     Verify on the Mini that `automations status --local --json` shows pendingCount below 100 and queueDepthWarning false. Not done; only fixture tests show this.\n
     Port the plugin edits to the owning repo /Users/gregoryiteen/github/tr-plugin-automations and coordinate with t3 on shared files. The sandbox blocks that path, so only the bundled copy was edited.\n
     Run the owning repos' full test suites and gates on the Mini. Only the targeted specs were run, locally." } }
```
Its session record shows the goal: durable task-queue hygiene (dedupe by task key, stale-item TTL, bounded per-kind depth, an `automations queue prune --dry-run/--apply` command, `pendingCount`/`queueDepthWarning` in `automations status`).

**Chain:** `mxdidgmg-8ad47325` is the route attempt for sub-task **t4** of `mxdldjig-f42f6577`, whose `parentJob` is **`mxdia1m8-9412c3b2`**:
```
$ ~/.agent/.../jobs/mxdldjig-f42f6577.log
{"job":"mxdldjig-f42f6577","pid":11431,"operation":"usage-retry","startedAt":"2026-12-07T18:16:31.881Z",
 "title":"Portfolio Site: Audit, reduce, and automate governance of…","repo":"portfolio-site",
 "parentJob":"mxdia1m8-9412c3b2"}
```

`mxdlpa3r-85a7c9be` — the earlier pass called it `held`. **It is not held:** the ledger row is `cancelled / reason: cancelled / canRetry: false`, finished 19:52:02.351Z, and its own log records `"Cancelled by SIGTERM."` Its last status result is `"Agent step failed"` (`failureKind: agent`).

---

## 2. What is genuinely outstanding: 4 `waiting` rows, all blocked by the Code Quality gate

`total-recall meta-harness active-sessions` returns **`"sessions": []`** (no live managed job) and `capacity-status` returns **`"runningManagedJobs": 0, "verdict": "admit"`**. The only non-terminal ledger rows are four `waiting` orchestrations:

| job id | queuedAt | finishedAt | nextRetryAt | overdue at 22:28:50Z | canRetry | needsReview | reason |
|--------|----------|------------|-------------|----------------------|----------|-------------|--------|
| `mxdmcgbq-45038cb8` | 18:43:40.513Z | 19:00:12.841Z | 19:05:12.827Z | **3 h 23 m** | false | true | gate |
| `mxdmkc8v-865e1266` | 18:49:48.487Z | 19:06:36.526Z | 19:16:36.512Z | **3 h 12 m** | false | true | gate |
| `mxdoqu12-baae58bd` | 19:50:50.671Z | 20:27:52.062Z | 20:47:52.046Z | **1 h 41 m** | false | true | gate |
| `mxdosls4-c9452c4c` | 19:52:13.574Z | 20:49:01.770Z | 20:59:01.755Z | **1 h 29 m** | false | true | gate |

Verbatim rows (from the ledger table in Appendix A):

```
"mxdmcgbq-45038cb8" | "Orchestrator" | "waiting" | "gate" | false | "2026-12-07T19:05:12.827Z" | "portfolio-site" | "2026-12-07T18:43:40.513Z" | "2026-12-07T19:00:12.841Z"
"mxdmkc8v-865e1266" | "Orchestrator" | "waiting" | "gate" | false | "2026-12-07T19:16:36.512Z" | "portfolio-site" | "2026-12-07T18:49:48.487Z" | "2026-12-07T19:06:36.526Z"
"mxdoqu12-baae58bd" | "Orchestrator" | "waiting" | "gate" | false | "2026-12-07T20:47:52.046Z" | "portfolio-site" | "2026-12-07T19:50:50.671Z" | "2026-12-07T20:27:52.062Z"
"mxdosls4-c9452c4c" | "Orchestrator" | "waiting" | "gate" | false | "2026-12-07T20:59:01.755Z" | "portfolio-site" | "2026-12-07T19:52:13.574Z" | "2026-12-07T20:49:01.770Z"
```

The four gate failures, verbatim:

- **`mxdmcgbq-45038cb8`** — `exit_code 2`, `failedGates: ["test","jsn-test"]`, revision `da14f33939b7a39965d13def05e4c5e323a75b5b`, runId `b43a76f5-b4d8-496e-ad20-abcd5cc95f2a` (117.1 s, 2 blocking findings).
- **`mxdmkc8v-865e1266`** — `exit_code 3`:
  `"[code-quality] A check is already running (machine-wide lock, pid 9295, state=alive, started 2026-12-07T18:58:25.421Z). This is deliberate: only one check may run at a time."`
- **`mxdoqu12-baae58bd`** — `exit_code 2`, `failedGates: ["test","jsn-test"]`, revision `bf61d1e293f84df078eaa0a926c6acdce7543d9a`, runId `67270929-5d84-4702-8cfa-33c78c227ef5` (125.1 s).
- **`mxdosls4-c9452c4c`** — `exit_code 2`, `stoppedGates: [{"id":"test","reason":"overloaded"}]`:
  `"[code-quality] test: host load 2.22 per core stayed above 2 for 120s; stopping it as overloaded. OVERLOADED HOST (stopped by the monitor)"` — while `ssss-validate` passed, `0 error(s), exit 0`.

So of the four: **two failed on the same two portfolio-site test gates**, **one was refused by the machine-wide gate lock**, and **one was stopped purely because the host was overloaded**. None of them is blocked by capacity or by usage quota at the time of observation.

---

## 3. Quantification

`total-recall meta-harness usage-queue` emits a ledger of **733 top-level job records** (Nov 10 2026 → Dec 7 2026):

| status | count |
|--------|-------|
| cancelled | **530** |
| failed | **166** |
| completed | **33** |
| waiting | **4** |
| **total** | **733** |
| *in-flight* | **0** |

Parse validation: 733 rows, 733 distinct ids, 0 rows with an empty status. (An earlier naive pass counted 815 "status" keys because sub-task `gate` objects carry their own `status` key — that histogram was discarded.)

Cancellation reasons among the 530 cancelled rows (top): `quota` 110, `decision` 76, `host-capacity` 64, `execution` 44, `agent` 39, `gate` 27, `review-unavailable` 22, `landing` 21, `not-ready` 18, `auth` 17, `lost` 16, `goal` 14.

Attempt-level records in `~/.agent/skills/total-recall/config/meta-harness/jobs/`:

| family | `*.status.json` count |
|--------|----------------------|
| `session-*` | 6,636 |
| `route-*` | 1,029 |
| `resume-*` | 659 |
| `dispatch-*` | 2 |
| **all `*.status.json`** (single non-recursive listing) | **14,059** |

Directory total: **54,010** files.

**Unresolved rows:** 27 ledger jobs have **no `finishedAt`**. The oldest is `daa91418-6548-45ee-85a2-730a5c7331c2` queued **2026-12-03T08:22:21.376Z** (`included-usage-exhausted`, repo `gro-crm`) — the archived legacy reasoning class described in the plugin AUDIT as having no replay request. The oldest unresolved *orchestration* is `mx9f7oa9-71a107bb` (2026-12-04T20:12:55.280Z, host-capacity).

**The queue is not receiving new work:** the newest ledger row is `mxdqy9ed-aef20ace0` queued **2026-12-07T20:52:36.470Z** — nothing new for ~1 h 36 m at observation time (22:28:50Z).

**Capacity is not the constraint:** `total-recall meta-harness configuration` returns `"maxLoadPerCore":0, "maxManagedJobs":0` (caps disabled) with `retryMaxAttempts: 5`, `retryBackoffBaseMinutes: 5`, `retryBackoffMaxMinutes: 120`.

---

## 4. MetaHarness branches — the brief's "15" is stale

```
$ git -C <repo> branch --list 'meta-harness/*' | wc -l ; git branch --merged main --list 'meta-harness/*' | wc -l
```

| owning repo | `meta-harness/*` branches | merged into `main` |
|-------------|---------------------------|--------------------|
| total-recall | **23** | **0** |
| portfolio-site | 28 | 0 |
| tr-plugin-meta-harness | 19 | 1 |
| tr-plugin-git | 4 | 0 |
| tr-plugin-cloudroom | 2 | 0 |
| **total** | **76** | **1** |

**Correction:** the brief said 15 `meta-harness/*` branches in `total-recall`; the live count is **23** there and **76** across the five owner repos, with only **1** ever merged.

---

## 5. Completed-but-unlanded work (named branch and commit)

A sub-task whose goal check passed, whose commit exists in its owning repo, but which is **not an ancestor of `main`**:

| commit | job / sub-task | owning repo | branch holding it |
|--------|----------------|-------------|-------------------|
| `4e6fecba8fde328fd3184ba3f90645d03cf8222b` | `mxdotvxc-d7fa7efc` / t1 | portfolio-site | `meta-harness/route-mxdp6kna-6e791d26-1-dsh` |
| `01893bf7f2090ba81ab85052967027aef65cd797` | `mxdosls4-c9452c4c` / t1 | tr-plugin-meta-harness | `meta-harness/route-mxdp5lbq-ffce2fd8-1-dsh` |
| `59ccc1e83e391fac380a37dad92c542c138cbdd0` | `mxdpgyce-63974d45` / t1 | tr-plugin-meta-harness | `meta-harness/route-mxdpixk1-79969c92-1-dsh` |
| `33ed960a85c5e99c84c806a5a7877fc87924e5d3` | `mxdmkc8v-865e1266` / t1 | tr-plugin-git | `meta-harness/route-mxdmmph8-dd872a69-1-agy` |
| `a6510dc56ce992adc62522051cb40c0eaa4af7e5` | `mxdqy9ed-aef20ace0` / t1 | tr-plugin-cloudroom | `meta-harness/route-mxdr15bo-300eb26d-1-dsh` |

Verbatim check (each commit tested in its own repo):

```
mxdotvxc/t1 portfolio   4e6fecba…  commit   NOT-in-main | on: meta-harness/route-mxdp6kna-6e791d26-1-dsh
mxdosls4/t1 mh          01893bf7…  commit   NOT-in-main | on: meta-harness/route-mxdp5lbq-ffce2fd8-1-dsh
mxdpgyce/t1 mh          59ccc1e8…  commit   NOT-in-main | on: meta-harness/route-mxdpixk1-79969c92-1-dsh
mxdmkc8v/t1 git         33ed960a…  commit   NOT-in-main | on: meta-harness/route-mxdmmph8-dd872a69-1-agy
mxdqy9ed/t1 cloudroom   a6510dc5…  commit   NOT-in-main | on: meta-harness/route-mxdr15bo-300eb26d-1-dsh
```

**Counter-examples that matter:** not every failed orchestration lost its work. Three commits from the same families are already ancestors of `main`:

```
mxdmcgbq/t1 portfolio   ae7c2486…  commit   IN-MAIN | on: *main, meta-harness/route-mxdp0fhv…, meta-harness/route-mxdp6kna…
mxdmcgbq/t2 portfolio   93e805e0…  commit   IN-MAIN | on: *main, meta-harness/route-mxdp0fhv…, meta-harness/route-mxdp6kna…
mxdr0r8d/t1 portfolio   fc2e9f1b…  commit   IN-MAIN | on: *main
```

`mxdidgmg-8ad47325`'s branch tip `015fa0aa` ("meta-harness: unfinished attempt by agy") also exists in `total-recall` and is **not** in `main`, but its own goal check says the work is *not done*, so it is an unfinished attempt rather than completed-but-unlanded.

---

## 6. The two "orphaned resume drivers" — leaked TEST FIXTURES, not abandoned jobs

**Answer: they are leaked capacity-test fixtures. They do not indicate any abandoned MetaHarness job.**

Processes at 22:26Z:

```
  PID  PPID USER         STARTED                      ELAPSED      TIME  %CPU    RSS COMMAND
86275     1 gregoryiteen Mon Dec  7 14:53:54 2026       32:15   0:00.59   0.0   3680 /opt/homebrew/Cellar/node/26.14.0/bin/node /var/folders/.../T/resume-driver-spec-1eGiiH/harness.mjs --profile headless --json -
94641     1 gregoryiteen Mon Dec  7 14:56:04 2026       30:05   0:00.54   0.0   3664 /opt/homebrew/Cellar/node/26.14.0/bin/node /var/folders/.../T/resume-driver-spec-Ck5qX1/harness.mjs --profile headless --json -
```

Each temp directory contains exactly two files, and the fixture logs its own identity:

```
$ ls -la /var/folders/.../T/resume-driver-spec-1eGiiH
-rw-r--r--  6054 Dec  7 14:53 harness.mjs
-rw-r--r--   158 Dec  7 14:53 runs.jsonl

$ cat runs.jsonl
{"pid":86275,"kind":"start","args":["--profile","headless","--json","-"],"input":"Brief","file":null,"prompt":"Brief","count":0}
{"pid":86275,"kind":"armed"}

$ head -8 harness.mjs
import fs from 'node:fs';
const args = process.argv.slice(2), id = process.env.FAKE_ID, mode = process.env.FAKE_MODE;
const log = value => fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ pid: process.pid, ...value }) + '\n');
...
$ tail -8 harness.mjs
  result();
  // dsh-cap must keep running so only the metaharness cap can stop it.
  if (mode !== 'dsh-cap') clearInterval(hold);
```

The driver is a **fake harness** driven by `FAKE_ID` / `FAKE_MODE` / `FAKE_LOG`, emitting synthetic agent payloads (`'Done 雪'`, `usage {input:3, output:2}`, cost `0.04`). Its own comment states the design intent: in `dsh-cap` mode it **keeps running so that only the MetaHarness managed-job cap can stop it** — this is the test that exercises managed-job capacity accounting. Both processes were started by a test run at 14:53:54 and 14:56:04 local, logged `armed`, and were never reaped.

They are therefore: (a) **real leaks** — 2 idle processes, 0.59 s and 0.54 s of CPU in ~30 minutes, ~3.6 MB each, reparented to launchd; but (b) **test fixtures**, not production jobs, and **not evidence of abandoned orchestration work**. No ledger job id corresponds to them. They are worth cleaning up; they are not a queue condition.

---

## 7. Is the MetaHarness queue draining, stalled, or idle?

**Verdict: the drain scheduler is alive and running every 5 minutes, but the outstanding queue is STALLED — the 4 remaining rows are unreplayable as recorded, and the drain correctly reports `idle`.**

Evidence that the drain runs:

```
$ tr-plugin-meta-harness/plugin.json (lines 2083-2088)
    {
      "intent": "Resume held managed jobs when host capacity and included usage allow",
      "schedule": "*/5 * * * *",
      "command": "usage-drain",
      "timeout_ms": 60000
    }
$ tr-plugin-meta-harness/test/maintenance.test.mjs:41
assert.equal(manifest.tasks.find(task => task.command === 'usage-drain')?.schedule, '*/5 * * * *');
```

```
$ grep usage-drain ~/.agent/logs/daemon.log       # 261 matches in the retained window
{"timestamp":"2026-12-07T21:33:12.851Z",...,"message":"meta-harness:usage-drain slot 2026-12-07T14:30 ok"}
...
{"timestamp":"2026-12-07T22:05:58.891Z",...,"message":"meta-harness:usage-drain slot 2026-12-07T15:05 idle"}
{"timestamp":"2026-12-07T22:12:30.040Z",...,"message":"meta-harness:usage-drain slot 2026-12-07T15:10 idle"}
{"timestamp":"2026-12-07T22:16:08.383Z",...,"message":"meta-harness:usage-drain slot 2026-12-07T15:15 idle"}
{"timestamp":"2026-12-07T22:20:48.143Z",...,"message":"meta-harness:usage-drain slot 2026-12-07T15:20 idle"}
{"timestamp":"2026-12-07T22:25:45.798Z",...,"message":"meta-harness:usage-drain slot 2026-12-07T15:25 idle"}
```

Evidence that it cannot help the four waiting rows:

```
$ grep 'mxdmcgbq|mxdmkc8v|mxdoqu12|mxdosls4|mxb53hdt|mx9f7oa9' ~/.agent/logs/daemon.log
No matches found
```

```
$ total-recall meta-harness capacity-status
{"ok":true,"observedAt":"2026-12-07T22:25:28.817Z","loadPerCore":0.590966796875,"saturated":false,
 "runningManagedJobs":0,"verdict":"admit","reasons":[],
 "limits":{"maxLoadPerCore":0,"maxManagedJobs":0}}

$ total-recall meta-harness active-sessions
{"ok":true,"observedAt":"2026-12-07T22:25:29.528Z","sessions":[],"recent":[ ... 8 rows, all 20:53Z–21:33Z ... ]}
```

The drain runs to the latest slot (22:25:45Z = 15:25 local), the node admits work (load/core 0.59, zero managed jobs), and four `waiting` jobs with retry times 1.5–3.5 hours in the past are still parked — because every one of those rows is **`canRetry: false`**. The scheduler skips them by construction, logs `idle`, and nothing else in the system retries them. This is a **stalled queue with idle capacity**, not a saturated one and not a draining one.

---

## 8. The oldest stuck job and the one blocking condition that matters

**Oldest unresolved row:** `daa91418-6548-45ee-85a2-730a5c7331c2`, queued **2026-12-03T08:22:21.376Z** (~4 days), `included-usage-exhausted`, repo `gro-crm` — the archived legacy reasoning class (explicitly non-replayable).
**Oldest stuck meta-harness orchestration:** `mx9f7oa9-71a107bb`, queued **2026-12-04T20:12:55.280Z** (~50 h), `cancelled / host-capacity`, `canRetry:false`, still displaying the false "will retry automatically" text.
**Oldest of the four actually `waiting`:** `mxdmcgbq-45038cb8`, queued 18:43:40.513Z, gate-blocked, 3 h 23 m past its own retry time.

**The blocking condition that matters most: the full-tier Code Quality gate cannot go green on this host, and a failed gate leaves the orchestration `waiting` with `canRetry:false` — so the 5-minute drain can never pick it up.** All four outstanding jobs carry `reason: gate`; two died on the same two portfolio-site gates (`test`, `jsn-test`, exit 2), one was refused by the machine-wide gate lock (exit 3, holder pid 9295), and one was stopped by the load monitor for running above 2 load/core. Capacity holds and quota walls — the causes the earlier pass assumed — are **not** what is holding anything right now:

| assumed blocker | live evidence |
|-----------------|---------------|
| host capacity | `verdict: admit`, `loadPerCore 0.59`, `maxLoadPerCore/maxManagedJobs = 0` |
| included usage | `included-status` shows `claudePlan` verified with `usageCreditsEnabled:false`, claude token bound, `agy` bound to `google-personal`; nothing waiting on `reason: quota` |
| the drain not running | 261 drain slots logged, latest at 22:25:45Z |

### What would unblock it (no action taken — read-only task)

1. **Repair the portfolio-site `test` and `jsn-test` gates** — they account for three of the four gate failures. Determine whether the failures are real regressions or environment artifacts (one worker's own verifier evidence claims 7 failures pre-exist on pristine `main` and that the branch fixes one — that claim is an attempt record, not independent proof).
2. **Run heavy gates only below the overload threshold and one at a time** — `mxdosls4` was killed at 2.22 load/core and `mxdmkc8v` was refused by the machine-wide lock (pid 9295). Both are self-inflicted losses on a busy host.
3. **Operator review of the four `needsReview:true` rows.** They will not self-retry (`canRetry:false`); each needs re-issue/resume under its existing job id, or explicit cancellation.
4. **Land or discard the five stranded commits and the 76 unmerged `meta-harness/*` branches** (only 1 of 76 ever merged).
5. **Fix the stale retry text** on host-capacity rows (`mx9f7oa9`, `mxb53hdt`) — `.status.json` still advertises automatic retry for jobs the ledger terminally cancelled, which is exactly what misled the earlier transcript sweep.

---

## 9. Caveats and what was not done

- **Read-only.** No job was cancelled, retried, resumed, reordered or dispatched; no process signalled; no sudo; no NFS.
- Every status quoted is from an authoritative store — the `usage-queue` ledger, the per-job `.status.json`, the daemon log, or `git` — with the verbatim text shown. Nothing is inferred from a transcript.
- The full 733-row ledger table is preserved as **Appendix A** below; regenerate with:
  `total-recall meta-harness usage-queue > /tmp/q.json && plutil -p /tmp/q.json` (structure) — the table in Appendix A was produced by an indent-aware parse of that pretty-printed structure, keying top-level record starts on lines with exactly 4 leading spaces ending in `{` and reading only indent-6 keys, which excludes sub-task `gate.status` values.
- Attempt-level totals are **family counts**, not a full union: a catch-all `*.status.json` shell glob exceeded `ARG_MAX` (returned 0 behind a suppressed error), so the 14,059 total came from a single non-recursive `find -maxdepth 1`. No recursive filesystem scan was run.
- The machine was recently saturated; this pass added only bounded CLI calls, two `ps` reads and directory listings. Load at 22:25Z was 0.59/core.
- One scratch out-of-scope JSON dump created while probing CLI output shape (`os-automations.json`, from task-3) had already been removed; **this task wrote only this file**.

---

## Appendix A — complete `usage-queue` ledger (733 rows)

Columns: `id | role | status | reason | canRetry | hostCapacityPending | nextRetryAt | repo | queuedAt | finishedAt | title`

# A. usage-queue ledger — one row per top-level job record
#    id | role | status | reason | canRetry | hostCapacityPending | nextRetryAt | repo | queuedAt | finishedAt | title
"970706ad-3c4c-4014-b9c1-8e5049411e65" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:34:10.151Z" | "2026-11-30T20:27:11.388Z" | "Total
"7af59ea8-feed-45f4-8c3a-61fcef0583f6" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:34:39.290Z" | "2026-11-30T20:27:11.388Z" | "Total
"5a30bd4b-34c9-4a08-996d-eb72e28cbed4" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:35:16.849Z" | "2026-11-30T20:27:11.388Z" | "Total
"3cb045fc-0ecc-43ef-9754-ce1641acb78e" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:35:51.458Z" | "2026-11-30T20:27:11.388Z" | "Total
"4b02efa8-1ca0-49c5-b089-30522b6afa01" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:36:50.362Z" | "2026-11-30T20:27:11.388Z" | "Total
"7db9542f-a780-433a-9f11-3e1007c2165f" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:37:15.527Z" | "2026-11-30T20:27:11.388Z" | "Total
"53fb7e7e-7bb5-4b97-af8d-7ea797a2b01a" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:37:52.085Z" | "2026-11-30T20:27:11.388Z" | "Total
"5b1844b6-9016-4e22-bbed-0623ea734828" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:38:16.065Z" | "2026-11-30T20:27:11.388Z" | "Total
"17ddef7c-ff12-42e0-b655-2c44f146eb26" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:38:43.819Z" | "2026-11-30T20:27:11.388Z" | "Total
"7544440e-ef51-4f7d-b81c-7796d6f4ae11" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:39:29.093Z" | "2026-11-30T20:27:11.388Z" | "Total
"b4d6ac0f-f372-4111-9725-30578152cc3f" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:40:25.836Z" | "2026-11-30T20:27:11.388Z" | "Total
"13a1046f-61c3-413a-ab97-3483b779a731" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:40:52.003Z" | "2026-11-30T20:27:11.388Z" | "Total
"80aa07a5-98e3-42b1-85b2-cf2b527ef64a" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:41:30.419Z" | "2026-11-30T20:27:11.388Z" | "Total
"e8c65ef9-3121-43e8-bbc9-9c451a2860e4" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:41:57.771Z" | "2026-11-30T20:27:11.388Z" | "Total
"e04af0fb-3f4a-433c-a978-acee9c7df6b0" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:42:39.275Z" | "2026-11-30T20:27:11.388Z" | "Total
"cbe9addb-6484-4650-a56c-eea18b1e9210" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:43:10.832Z" | "2026-11-30T20:27:11.388Z" | "Total
"a6e27068-bd3a-47c6-90a9-d25c99d24f7a" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:44:23.184Z" | "2026-11-30T20:27:11.388Z" | "Total
"d32e4c04-541a-4388-a598-0187096462f2" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:44:53.561Z" | "2026-11-30T20:27:11.388Z" | "Total
"6ab3ec5a-8566-4a94-a921-29f9e49770fa" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:45:31.047Z" | "2026-11-30T20:27:11.388Z" | "Total
"5bd6b5e6-7a63-4ff0-a6b7-dfdb37bffc84" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:45:54.064Z" | "2026-11-30T20:27:11.388Z" | "Total
"eed69dc0-9b98-4415-b183-93a6158e4118" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:46:19.041Z" | "2026-11-30T20:27:11.388Z" | "Total
"0f75de3d-9c49-4473-ad0d-e96913bde17d" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:46:55.507Z" | "2026-11-30T20:27:11.388Z" | "Total
"685a833f-12dd-4144-937c-7cd2a1a79e80" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:47:38.806Z" | "2026-11-30T20:27:11.388Z" | "Total
"39e6aa3c-6603-4558-a214-beed67a24db3" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:48:12.835Z" | "2026-11-30T20:27:11.388Z" | "Total
"ce88eb2d-24b1-4cc0-a3a4-879bd2d4fe75" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:48:39.596Z" | "2026-11-30T20:27:11.388Z" | "Total
"4288688d-dd2e-499d-8ca9-81ed84685ecd" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:49:02.223Z" | "2026-11-30T20:27:11.388Z" | "Total
"ad8833b4-54ed-4076-b5d7-d1af66e15944" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:49:36.183Z" | "2026-11-30T20:27:11.388Z" | "Total
"915f8aa2-2830-4b6f-a491-4f34fd478293" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:50:03.850Z" | "2026-11-30T20:27:11.388Z" | "Total
"7a44aa93-699a-4ab9-a672-9a113a1570d8" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:51:04.191Z" | "2026-11-30T20:27:11.388Z" | "Total
"787b8610-3bc4-49eb-8b05-8a7028c179dd" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:51:28.895Z" | "2026-11-30T20:27:11.388Z" | "Total
"01a36665-45b6-4ef8-9346-8a3489ad2059" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:52:04.445Z" | "2026-11-30T20:27:11.388Z" | "Total
"e4ae1bed-babd-4967-9833-554dd838beb6" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:52:27.207Z" | "2026-11-30T20:27:11.388Z" | "Total
"a0fe6987-a35d-4ac1-8753-8f557dda4dea" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:52:56.804Z" | "2026-11-30T20:27:11.388Z" | "Total
"b78dfe42-3e3a-4323-9a12-d00a65e7f8a4" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:53:34.199Z" | "2026-11-30T20:27:11.388Z" | "Total
"dd946627-4cfa-4ed5-b2cd-db54726fba5e" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:54:21.109Z" | "2026-11-30T20:27:11.388Z" | "Total
"a7a05f4e-7570-4615-83d5-03f149a2e1fc" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:54:56.484Z" | "2026-11-30T20:27:11.388Z" | "Total
"e0471e27-a5b9-46f1-9f3d-e019be6ae7cd" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:55:22.645Z" | "2026-11-30T20:27:11.388Z" | "Total
"b3637536-5f30-44da-89c7-b58097d3cee1" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:55:45.682Z" | "2026-11-30T20:27:11.388Z" | "Total
"e828982c-35b8-492a-b4df-765a924db42f" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:56:20.355Z" | "2026-11-30T20:27:11.388Z" | "Total
"6b4e1acd-90e6-42a2-80a6-eb590bb1201c" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:56:46.684Z" | "2026-11-30T20:27:11.388Z" | "Total
"79f80113-58e4-496e-9fb7-6f6c766a76ff" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:57:42.108Z" | "2026-11-30T20:27:11.388Z" | "Total
"ef20de54-a870-43a7-b111-605052b2e249" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:58:05.763Z" | "2026-11-30T20:27:11.388Z" | "Total
"ed0f8ae8-6931-4a33-b88f-841af40b187f" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T03:58:31.369Z" | "2026-11-30T20:27:11.388Z" | "Total
"42cb2362-fd21-41ae-a0f2-09ecc9c9b9a6" | "Reasoning" | "failed" | "included-usage-exhausted" | false |  |  | "total-recall" | "2026-11-10T04:06:54.793Z" | "2026-11-30T20:27:11.388Z" | "Total
"daa91418-6548-45ee-85a2-730a5c7331c2" | "Dispatch" | "cancelled" | "included-usage-exhausted" | false |  |  | "gro-crm" | "2026-12-03T08:22:21.376Z" |  | "Gro
"bfc84086-1c93-485e-8d38-c4582fe27d0d" | "Dispatch" | "cancelled" | "included-usage-exhausted" | false |  |  | "chronosphere" | "2026-12-03T08:22:22.478Z" |  | "Chronosphere:
"52e09954-dde0-45a6-95f0-7cac61da3386" | "Dispatch" | "cancelled" | "included-usage-exhausted" | false |  |  | "gro-crm" | "2026-12-03T09:22:36.184Z" |  | "Gro
"53f76a44-8330-4963-9784-29bb94174996" | "Dispatch" | "cancelled" | "included-usage-exhausted" | false |  |  | "chronosphere" | "2026-12-03T09:22:37.805Z" |  | "Chronosphere:
"a2c69a99-78d8-4851-996b-1251ebbecf99" | "Dispatch" | "cancelled" | "included-usage-exhausted" | false |  |  | "gro-crm" | "2026-12-03T10:22:35.663Z" |  | "Gro
"b2ffa03b-ca08-4421-92ad-2191241f7294" | "Dispatch" | "cancelled" | "included-usage-exhausted" | false |  |  | "chronosphere" | "2026-12-03T10:22:36.732Z" |  | "Chronosphere:
"mx8d7s0x-311f6adf" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "tr-plugin-meta-harness" | "2026-12-04T02:29:14.540Z" | "2026-12-04T02:30:11.756Z" | "Read-only
"mx8dd9jt-583ff8b3" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "meta-harness-dispatch-GBfmLP" | "2026-12-04T02:33:30.533Z" | "2026-12-04T02:34:32.191Z" | "Meta
"mx8dgoo5-d08c2cf7" | "Orchestrator" | "cancelled" | "execution" | false | false |  | "portfolio-site" | "2026-12-04T02:36:10.094Z" | "2026-12-06T01:03:50.128Z" | "Metaharness
"mx8dkwiy-0273ee1f" | "Orchestrator" | "cancelled" | "not-ready" | false |  |  | "tr-plugin-meta-harness" | "2026-12-04T02:39:26.902Z" | "2026-12-04T03:48:59.106Z" | "In
"mx8erwpx-6e10ebf8" | "Orchestrator" | "cancelled" | "review-unavailable" | false | false |  | "tr-plugin-operator-alerts" | "2026-12-04T03:12:53.367Z" | "2026-12-06T01:03:50.695Z" | "Operator
"mx8etjib-5c42a384" | "Orchestrator" | "cancelled" | "execution" | false |  |  | "festech.live" | "2026-12-04T03:14:10.777Z" | "2026-12-04T04:06:14.735Z" | "Festech.live:
"mx8ewuyk-f0b1e3ec" | "Orchestrator" | "cancelled" | "landing" | false | false |  | "meta-harness-uWYDW8" | "2026-12-04T03:16:44.641Z" | "2026-12-06T01:03:51.910Z" | "Meta
"mx8ey2yw-e8e892e5" | "Orchestrator" | "cancelled" | "review-unavailable" | false | false |  | "total-recall" | "2026-12-04T03:17:41.575Z" | "2026-12-06T01:03:55.818Z" | "Total
"mx8f25a9-c3367cf1" | "Orchestrator" | "cancelled" | "review-unavailable" | false |  |  | "tr-plugin-meta-harness" | "2026-12-04T03:20:51.142Z" | "2026-12-04T03:31:27.603Z" | "Metaharness:
"mx8f2zsq-02b71309" | "Orchestrator" | "cancelled" | "limit" | false | false |  | "portfolio-site" | "2026-12-04T03:21:30.727Z" | "2026-12-06T01:03:51.221Z" | "Portfolio
"mx8f3nh9-88d3d4b9" | "Orchestrator" | "cancelled" | "execution" | false | false |  | "github" | "2026-12-04T03:22:01.446Z" | "2026-12-06T01:03:53.134Z" | "Github:
"mx8f5b7p-66723421" | "Orchestrator" | "cancelled" | "landing" | false | false |  | "portfolio-site" | "2026-12-04T03:23:19.225Z" | "2026-12-06T01:03:52.480Z" | "Finish
"mx8f6cx3-13e6db1a" | "Orchestrator" | "cancelled" | "lost" | false | false |  | "total-recall" | "2026-12-04T03:24:07.824Z" | "2026-12-06T01:03:53.741Z" | "Fix
"mx8f8iyn-84b315b5" | "Orchestrator" | "cancelled" | "execution" | false | false |  | "meta-harness-xxBljF" | "2026-12-04T03:25:48.879Z" | "2026-12-06T01:03:54.301Z" | "Meta
"mx8f9nux-ef0199c7" | "Orchestrator" | "cancelled" | "decision" | false | false |  | "meta-harness-fxer8W" | "2026-12-04T03:26:41.808Z" | "2026-12-06T01:03:54.852Z" | "Meta
"mx8f9tc2-a22b9dfa" | "Orchestrator" | "cancelled" | "cancelled" | false |  |  | "meta-harness-Slqco5" | "2026-12-04T03:26:49.015Z" | "2026-12-04T03:32:30.701Z" | "Meta
"mx8faacy-e6771e78" | "Orchestrator" | "cancelled" | "execution" | false | false |  | "meta-harness-u0O4nX" | "2026-12-04T03:27:11.143Z" | "2026-12-06T01:05:33.182Z" | "Meta
"mx8fbl5h-ffb3c72b" | "Orchestrator" | "cancelled" | "limit" | false | false |  | "tr-plugin-openwiki" | "2026-12-04T03:28:12.107Z" | "2026-12-06T01:03:55.415Z" | "OpenWiki:
"mx8fdm7c-3dc74da7" | "Orchestrator" | "cancelled" | "execution" | false | false |  | "meta-harness-wDiy3P" | "2026-12-04T03:29:46.399Z" | "2026-12-06T01:03:56.468Z" | "Meta
"mx8fez2m-39496920" | "Orchestrator" | "cancelled" | "cancelled" | false |  |  | "meta-harness-KxUrzT" | "2026-12-04T03:30:49.757Z" | "2026-12-04T03:32:11.573Z" | "Meta
"mx8fm4e0-56d9e117" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-system-monitor" | "2026-12-04T03:36:23.540Z" | "2026-12-04T03:36:48.785Z" | "System
"mx8fr68o-10bff9b8" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "festech.live" | "2026-12-04T03:40:18.867Z" | "2026-12-04T07:02:33.232Z" | "Festech.live:
"mx8fsghb-75c8d46b" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "festech.live" | "2026-12-04T03:41:18.788Z" | "2026-12-04T07:23:05.490Z" | "Festech.live:
"mx8ftcbp-0ac105c9" | "Orchestrator" | "cancelled" | "landing" | false |  |  | "tr-plugin-meta-harness" | "2026-12-04T03:42:00.080Z" | "2026-12-04T03:52:05.633Z" | "Fix
"mx8ftgh7-0fe4dc8f" | "Orchestrator" | "cancelled" | "lost" | false | false |  | "tr-plugin-operator-alerts" | "2026-12-04T03:42:05.395Z" | "2026-12-06T01:03:57.002Z" | "Operator
"mx8ftqul-004cb923" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "festech.live" | "2026-12-04T03:42:18.895Z" | "2026-12-04T07:50:59.700Z" | "Festech.live:
"mx8fuh03-284617d8" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-system-monitor" | "2026-12-04T03:42:52.791Z" | "2026-12-04T03:45:30.490Z" | "System
"mx8fv84s-ae203cb5" | "Orchestrator" | "cancelled" | "continuation-needs-review" | false |  |  | "festech.live" | "2026-12-04T03:43:27.943Z" | "2026-12-04T08:44:57.397Z" | "Festech.live:
"mx8fwc1o-a03255c8" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "gro-crm" | "2026-12-04T03:44:19.691Z" | "2026-12-04T07:02:06.866Z" | "Gro
"mx8fwf8g-f86f3e76" | "Orchestrator" | "cancelled" | "execution" | false | false |  | "portfolio-site" | "2026-12-04T03:44:24.518Z" | "2026-12-06T01:05:34.413Z" | "Portfolio
"mx8fxmwq-1772caf0" | "Orchestrator" | "cancelled" | "review-unavailable" | false | false |  | "gro-crm" | "2026-12-04T03:45:20.441Z" | "2026-12-04T16:06:33.620Z" | "Gro
"mx8fyxhh-7fc20b7f" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "hedgehog" | "2026-12-04T03:46:20.740Z" | "2026-12-04T07:27:05.659Z" | "Hedgehog:
"mx8fz0v7-98d0c0eb" | "Orchestrator" | "cancelled" | "lost" | false | false |  | "tr-plugin-system-monitor" | "2026-12-04T03:46:25.119Z" | "2026-12-06T01:03:57.621Z" | "System
"mx8fzaid-db516fbb" | "Orchestrator" | "cancelled" | "admission-unavailable" | false |  |  | "tr-plugin-openwiki" | "2026-12-04T03:46:37.629Z" | "2026-12-04T04:15:37.592Z" | "Second
"mx8g07e5-e034dc0c" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "iiiii-holdco" | "2026-12-04T03:47:20.261Z" | "2026-12-04T06:55:44.771Z" | "Iiiii
"mx8g0aup-0bba5bae" | "Orchestrator" | "cancelled" | "agent" | false | false |  | "portfolio-site" | "2026-12-04T03:47:25.424Z" | "2026-12-06T01:03:58.185Z" | "Portfolio
"mx8g1hvv-fcbbd3f5" | "Orchestrator" | "cancelled" | "review-unavailable" | false | false |  | "portfolio-site" | "2026-12-04T03:48:20.548Z" | "2026-12-04T16:16:21.068Z" | "Portfolio
"mx8g2sfd-33ac7e37" | "Orchestrator" | "cancelled" | "quota" | false | true |  | "portfolio-site" | "2026-12-04T03:49:20.827Z" | "2026-12-04T18:52:46.962Z" | "Portfolio
"mx8g43yn-55a7a92f" | "Orchestrator" | "cancelled" | "goal" | false | false |  | "portfolio-site" | "2026-12-04T03:50:22.512Z" | "2026-12-04T19:16:58.817Z" | "Portfolio
"mx8g5elu-5d6982a7" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "ssss" | "2026-12-04T03:51:22.924Z" | "2026-12-04T07:10:13.464Z" | "Project
"mx8g5xnh-3f83b47f" | "Orchestrator" | "cancelled" | "cancelled" | false |  |  | "meta-harness-BlcHL4" | "2026-12-04T03:51:49.603Z" | "2026-12-04T04:02:14.746Z" | "Meta
"mx8g6ovn-fc536d61" | "Orchestrator" | "cancelled" | "continuation-needs-review" | false |  |  | "ssss" | "2026-12-04T03:52:22.858Z" | "2026-12-04T08:50:25.889Z" | "Project
"mx8g7no3-ede9538c" | "Orchestrator" | "cancelled" | "not-ready" | false |  |  | "tr-plugin-meta-harness" | "2026-12-04T03:53:08.490Z" | "2026-12-04T04:25:42.290Z" | "Fix
"mx8g7zbv-103ee7fc" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "total-recall" | "2026-12-04T03:53:23.140Z" | "2026-12-04T07:01:57.529Z" | "Total
"mx8g8228-b97bd6ea" | "Orchestrator" | "cancelled" | "lost" | false | false |  | "meta-harness-9g1oRH" | "2026-12-04T03:53:27.012Z" | "2026-12-06T01:03:58.776Z" | "Meta
"mx8g8m0n-7dfd35f4" | "Orchestrator" | "cancelled" | "lost" | false | false |  | "total-recall" | "2026-12-04T03:53:52.529Z" | "2026-12-06T01:03:59.430Z" | "Total
"mx8g99gs-f5877f08" | "Orchestrator" | "cancelled" | "execution" | false |  |  | "total-recall" | "2026-12-04T03:54:22.921Z" | "2026-12-04T08:55:52.658Z" | "Total
"mx8g9r0f-e75bfcf8" | "Orchestrator" | "cancelled" | "lost" | false |  |  | "tr-plugin-meta-harness" | "2026-12-04T03:54:45.695Z" | "2026-12-04T04:53:47.114Z" | "Metaharness:
"mx8gakc2-c0ccfc23" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "total-recall-store" | "2026-12-04T03:55:23.707Z" | "2026-12-04T07:51:03.838Z" | "Total
"mx8gbxcn-dafca6d9" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-ai-models" | "2026-12-04T03:56:27.836Z" | "2026-12-04T06:55:36.053Z" | "AI
"mx8gd7ye-b9ca1279" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-auth" | "2026-12-04T03:57:28.414Z" | "2026-12-04T08:04:44.823Z" | "Project
"mx8ge35m-936361fe" | "Orchestrator" | "completed" | <null> | false |  |  | "meta-harness-lUp7iU" | "2026-12-04T03:58:08.043Z" | "2026-12-04T04:41:46.528Z" | "Meta
"mx8gei73-2cdf0564" | "Orchestrator" | "cancelled" | "continuation-needs-review" | false |  |  | "tr-plugin-auth" | "2026-12-04T03:58:27.525Z" | "2026-12-04T08:28:13.002Z" | "Project
"mx8gevwn-c96c6ccd" | "Orchestrator" | "cancelled" | "lost" | false | false |  | "total-recall" | "2026-12-04T03:58:45.485Z" | "2026-12-06T01:04:00.082Z" | "Total
"mx8gfsre-3518cec1" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-auth" | "2026-12-04T03:59:27.845Z" | "2026-12-04T08:59:48.601Z" | "Project
"mx8gh3vw-70762d44" | "Orchestrator" | "cancelled" | "execution" | false |  |  | "tr-plugin-automations" | "2026-12-04T04:00:28.885Z" | "2026-12-04T08:23:12.674Z" | "Project
"mx8ghiuv-4ded2e37" | "Orchestrator" | "cancelled" | "not-ready" | false | false |  | "tr-plugin-project-manager" | "2026-12-04T04:00:48.302Z" | "2026-12-06T01:04:00.827Z" | "Project
"mx8gi7dd-deb66b85" | "Orchestrator" | "cancelled" | "cancelled" | false |  |  | "meta-harness-DIIoAa" | "2026-12-04T04:01:20.077Z" | "2026-12-04T04:08:11.655Z" | "Meta
"mx8gikmz-430e8f63" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-automations" | "2026-12-04T04:01:37.323Z" | "2026-12-04T07:10:18.710Z" | "Automations:
"mx8gjcxn-59bbd8fb" | "Orchestrator" | "cancelled" | "cancelled" | false |  |  | "meta-harness-DIIoAa" | "2026-12-04T04:02:13.999Z" | "2026-12-04T04:09:03.697Z" | "Meta
"mx8gjt3c-1f36fc84" | "Orchestrator" | "cancelled" | "continuation-needs-review" | false |  |  | "tr-plugin-automations" | "2026-12-04T04:02:34.932Z" | "2026-12-04T08:41:51.606Z" | "Project
"mx8gkfv5-7c2fca4c" | "Orchestrator" | "cancelled" | "cancelled" | false |  |  | "meta-harness-Ph3v5F" | "2026-12-04T04:03:07.416Z" | "2026-12-04T04:05:40.225Z" | "Meta
"mx8gl758-85e72c04" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-automations" | "2026-12-04T04:03:40.395Z" | "2026-12-04T07:51:13.580Z" | "Project
"mx8gmdty-610a5854" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-cloudroom" | "2026-12-04T04:04:35.136Z" | "2026-12-04T07:02:36.653Z" | "Project
"mx8gn8aq-c0a842e4" | "Orchestrator" | "cancelled" | "not-ready" | false | false |  | "github" | "2026-12-04T04:05:14.624Z" | "2026-12-06T01:04:01.845Z" | "Github:
"mx8gnnub-663d1f26" | "Orchestrator" | "cancelled" | "execution" | false |  |  | "tr-plugin-cloudroom" | "2026-12-04T04:05:34.603Z" | "2026-12-04T08:56:00.704Z" | "Project
"mx8gp9yh-287ea7c1" | "Orchestrator" | "cancelled" | "execution" | false |  |  | "tr-plugin-code-quality" | "2026-12-04T04:06:53.380Z" | "2026-12-04T09:01:33.793Z" | "Code
"mx8gq691-013f4af7" | "Orchestrator" | "cancelled" | "execution" | false | false |  | "tr-plugin-project-manager" | "2026-12-04T04:07:31.881Z" | "2026-12-06T01:04:02.767Z" | "Project
"mx8gqdrs-6fb68c04" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-code-quality" | "2026-12-04T04:07:41.575Z" | "2026-12-04T07:23:28.775Z" | "Code
"mx8grp28-e78ac554" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-code-quality" | "2026-12-04T04:08:42.921Z" | "2026-12-04T07:27:15.895Z" | "Code
"mx8grv0w-b0087fb4" | "Orchestrator" | "cancelled" | "execution" | false | false |  | "tr-plugin-mesh" | "2026-12-04T04:08:51.761Z" | "2026-12-06T01:04:04.612Z" | "Mesh:
"mx8gszcd-47decbb5" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-collab" | "2026-12-04T04:09:43.142Z" | "2026-12-04T06:55:41.820Z" | "Collab:
"mx8guo22-e35d0047" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-composable-cli" | "2026-12-04T04:11:01.822Z" | "2026-12-04T06:55:56.562Z" | "Composable
"mx8gvoc5-44e6ac50" | "Orchestrator" | "cancelled" | "execution" | false |  |  | "tr-plugin-composable-cli" | "2026-12-04T04:11:48.660Z" | "2026-12-04T11:37:24.564Z" | "Composable
"mx8gwr77-cd7597ae" | "Orchestrator" | "cancelled" | "not-ready" | false |  |  | "tr-plugin-meta-harness" | "2026-12-04T04:12:39.257Z" | "2026-12-04T04:16:43.383Z" | "Metaharness:
"mx8gwzzn-de87d7ad" | "Orchestrator" | "cancelled" | "lost" | false |  |  | "tr-plugin-composable-cli" | "2026-12-04T04:12:50.336Z" | "2026-12-04T07:15:42.980Z" | "Composable
"mx8gy9f2-1a077ea0" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-creative-search" | "2026-12-04T04:13:49.219Z" | "2026-12-04T07:59:37.815Z" | "Creative
"mx8gyrps-5f556f3c" | "Orchestrator" | "cancelled" | "decision" | false | false |  | "total-recall" | "2026-12-04T04:14:18.880Z" | "2026-12-06T01:04:03.696Z" | "Total
"mx8gznvj-34256bc6" | "Orchestrator" | "cancelled" | "lost" | false |  |  | "tr-plugin-decision" | "2026-12-04T04:14:54.635Z" | "2026-12-04T07:15:42.980Z" | "Project
"mx8h0z8r-f8e862d2" | "Orchestrator" | "cancelled" | "execution" | false |  |  | "tr-plugin-decision" | "2026-12-04T04:15:56.024Z" | "2026-12-04T11:37:27.213Z" | "Project
"mx8h1mt9-d468c03a" | "Orchestrator" | "cancelled" | "not-ready" | false | false |  | "meta-harness-2nbK0H" | "2026-12-04T04:16:26.833Z" | "2026-12-06T01:04:05.554Z" | "Meta
"mx8h1xsi-5fefbb5a" | "Orchestrator" | "cancelled" | "lost" | false | false |  | "meta-harness-YJiz1Q" | "2026-12-04T04:16:41.263Z" | "2026-12-06T01:04:13.064Z" | "Meta
"mx8h28lw-3068cd0d" | "Orchestrator" | "cancelled" | "execution" | false |  |  | "tr-plugin-deploy" | "2026-12-04T04:16:54.909Z" | "2026-12-04T11:37:20.866Z" | "Project
"mx8h3it9-0506925d" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-deploy" | "2026-12-04T04:17:54.788Z" | "2026-12-04T07:17:20.649Z" | "Project
"mx8h4tqv-879d24bb" | "Orchestrator" | "cancelled" | "not-ready" | false |  |  | "tr-plugin-design" | "2026-12-04T04:18:55.512Z" | "2026-12-04T09:14:19.798Z" | "Project
"mx8h52zq-e7788884" | "Orchestrator" | "cancelled" | "lost" | false |  |  | "tr-plugin-meta-harness" | "2026-12-04T04:19:09.036Z" | "2026-12-04T04:53:47.114Z" | "Metaharness:
"mx8h63w0-3ed72582" | "Orchestrator" | "cancelled" | "execution" | false |  |  | "tr-plugin-domains" | "2026-12-04T04:19:56.593Z" | "2026-12-04T07:28:02.398Z" | "Project
"mx8h7eeh-4ef8fa5e" | "Orchestrator" | "cancelled" | "execution" | false |  |  | "tr-plugin-dsh" | "2026-12-04T04:20:55.571Z" | "2026-12-04T08:23:16.604Z" | "Project
"mx8h8oyy-c40a72b1" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-embeddings" | "2026-12-04T04:21:55.885Z" | "2026-12-04T07:09:53.531Z" | "Project
"mx8h9z3w-10577e72" | "Orchestrator" | "cancelled" | "execution" | false |  |  | "tr-plugin-git" | "2026-12-04T04:22:55.738Z" | "2026-12-04T08:29:39.891Z" | "Project
"mx8hbetn-c29f3e20" | "Orchestrator" | "cancelled" | "continuation-needs-review" | false |  |  | "tr-plugin-git" | "2026-12-04T04:24:02.818Z" | "2026-12-04T08:36:58.257Z" | "Project
"mx8hckno-1cc17c05" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-google-accounts" | "2026-12-04T04:24:56.942Z" | "2026-12-04T07:02:57.004Z" | "Google
"mx8he04m-2bba5cdb" | "Orchestrator" | "cancelled" | "execution" | false |  |  | "tr-plugin-gro-crm" | "2026-12-04T04:26:03.965Z" | "2026-12-04T12:05:34.113Z" | "Gro
"mx8hf962-519ac444" | "Orchestrator" | "cancelled" | "review-unavailable" | false |  |  | "tr-plugin-hermes" | "2026-12-04T04:27:02.040Z" | "2026-12-04T11:45:36.786Z" | "Project
"mx8hgkvx-b07223d8" | "Orchestrator" | "cancelled" | "not-ready" | false | false |  | "tr-plugin-image-generator" | "2026-12-04T04:28:04.047Z" | "2026-12-04T15:29:19.361Z" | "Image
"mx8hhtbe-7fc3599b" | "Orchestrator" | "cancelled" | "agent" | false |  |  | "tr-plugin-maps" | "2026-12-04T04:29:01.475Z" | "2026-12-04T08:08:56.795Z" | "Project
"mx8hj4lm-0a376981" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-marketing" | "2026-12-04T04:30:02.821Z" | "2026-12-04T07:10:22.491Z" | "Project
"mx8hkfbh-aac7d008" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-mesh" | "2026-12-04T04:31:03.349Z" | "2026-12-04T07:17:13.610Z" | "Project
"mx8hn6sv-f08afd60" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-meta-harness" | "2026-12-04T04:33:12.221Z" | "2026-12-04T04:33:39.601Z" | "Metaharness:
"mx8homqq-4d051983" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-meta-harness" | "2026-12-04T04:34:19.645Z" | "2026-12-04T04:35:08.509Z" | "Project
"mx8hr07d-c477f653" | "Orchestrator" | "cancelled" | "continuation-needs-review" | false |  |  | "tr-plugin-okf" | "2026-12-04T04:36:10.338Z" | "2026-12-04T08:37:47.208Z" | "Project
"mx8hs98e-eed03ec9" | "Orchestrator" | "cancelled" | "continuation-needs-review" | false |  |  | "tr-plugin-okf" | "2026-12-04T04:37:08.892Z" | "2026-12-04T08:41:57.307Z" | "Project
"mx8hthsm-ff004489" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-mesh" | "2026-12-04T04:38:06.524Z" | "2026-12-04T07:51:07.429Z" | "Project
"mx8hut7o-03db3a45" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-meta-harness" | "2026-12-04T04:39:07.997Z" | "2026-12-04T04:39:37.419Z" | "Metaharness:
"mx8hw3qn-d8b90095" | "Orchestrator" | "cancelled" | "execution" | false |  |  | "tr-plugin-openclaw" | "2026-12-04T04:40:08.318Z" | "2026-12-04T08:29:38.627Z" | "Project
"mx8hxccw-8640ec37" | "Orchestrator" | "cancelled" | "execution" | false |  |  | "tr-plugin-openclaw" | "2026-12-04T04:41:06.031Z" | "2026-12-04T12:02:09.745Z" | "Project
"mx8hymfl-dd4a6cb2" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-openwiki" | "2026-12-04T04:42:05.803Z" | "2026-12-04T07:28:57.767Z" | "Project
"mx8hzxwr-a1624ffb" | "Orchestrator" | "cancelled" | "execution" | false |  |  | "tr-plugin-openwiki" | "2026-12-04T04:43:07.164Z" | "2026-12-04T05:31:20.966Z" | "Project
"mx8i2kd4-98d519f8" | "Orchestrator" | "cancelled" | "continuation-needs-review" | false |  |  | "tr-plugin-openwiki" | "2026-12-04T04:45:09.564Z" | "2026-12-04T08:41:49.896Z" | "Project
"mx8i3sqp-e81a9890" | "Orchestrator" | "cancelled" | "execution" | false |  |  | "tr-plugin-openwiki" | "2026-12-04T04:46:07.039Z" | "2026-12-04T12:22:23.099Z" | "OpenWiki:
"mx8i523u-b26d550c" | "Orchestrator" | "cancelled" | "quota" | false | true |  | "tr-plugin-openwiki" | "2026-12-04T04:47:05.879Z" | "2026-12-04T19:42:48.276Z" | "Project
"mx8i5h9q-2efec04f" | "Orchestrator" | "cancelled" | "cancelled" | false |  |  | "tr-plugin-system-monitor" | "2026-12-04T04:47:25.518Z" | "2026-12-04T05:54:36.092Z" | "System
"mx8i5x2z-47700adf" | "Orchestrator" | "cancelled" | "landing" | false |  |  | "tr-plugin-meta-harness" | "2026-12-04T04:47:46.166Z" | "2026-12-04T05:24:40.154Z" | "Metaharness:
"mx8i6hxx-be5bd1cf" | "Orchestrator" | "cancelled" | "continuation-needs-review" | false |  |  | "tr-plugin-operator-alerts" | "2026-12-04T04:48:13.086Z" | "2026-12-04T08:37:40.500Z" | "Operator
"mx8i7nl2-3f115c22" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-operator-alerts" | "2026-12-04T04:49:07.070Z" | "2026-12-04T07:50:53.248Z" | "Operator
"mx8i8dj3-084efef8" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "tr-plugin-meta-harness" | "2026-12-04T04:49:40.697Z" | "2026-12-04T05:01:09.135Z" | "Fix
"mx8i8yai-4e91c345" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-page-notes" | "2026-12-04T04:50:07.635Z" | "2026-12-04T07:23:32.686Z" | "Page
"mx8ia866-0c9939b1" | "Orchestrator" | "cancelled" | "execution" | false |  |  | "tr-plugin-phone" | "2026-12-04T04:51:07.242Z" | "2026-12-04T08:56:06.060Z" | "Project
"mx8ibjfo-df797ca4" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-phone" | "2026-12-04T04:52:08.246Z" | "2026-12-04T08:17:56.221Z" | "Project
"mx8icsap-c9206228" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-phone-companion" | "2026-12-04T04:53:06.376Z" | "2026-12-04T07:34:54.062Z" | "Phone
"mx8ie2j7-e74fe435" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-meta-harness" | "2026-12-04T04:54:06.354Z" | "2026-12-04T04:54:29.400Z" | "Metaharness:
"mx8iff4m-773877f9" | "Orchestrator" | "cancelled" | "continuation-needs-review" | false |  |  | "tr-plugin-plugin-manager" | "2026-12-04T04:55:09.481Z" | "2026-12-04T08:31:02.403Z" | "Plugin
"mx8ign7i-7ff2c054" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-security" | "2026-12-04T04:56:06.480Z" | "2026-12-04T07:38:56.435Z" | "Project
"mx8ihylo-f466b020" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-meta-harness" | "2026-12-04T04:57:07.906Z" | "2026-12-04T04:57:27.359Z" | "Metaharness:
"mx8ij82k-b7b38711" | "Orchestrator" | "cancelled" | "review-unavailable" | false | true |  | "tr-plugin-security" | "2026-12-04T04:58:06.755Z" | "2026-12-04T19:56:19.719Z" | "Project
"mx8ikhwd-1ffe50c9" | "Orchestrator" | "cancelled" | "quota" | false | true |  | "tr-plugin-signing" | "2026-12-04T04:59:07.090Z" | "2026-12-04T18:57:28.722Z" | "Project
"mx8iltr0-059f138f" | "Orchestrator" | "cancelled" | "quota" | false | true |  | "tr-plugin-skill-manager" | "2026-12-04T05:00:08.232Z" | "2026-12-04T19:17:17.057Z" | "Skill
"mx8in1xp-87a66ab4" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-meta-harness" | "2026-12-04T05:01:05.425Z" | "2026-12-04T05:01:17.187Z" | "Metaharness:
"mx8ioca0-04ea278c" | "Orchestrator" | "cancelled" | "decision" | false | true |  | "tr-plugin-skill-manager" | "2026-12-04T05:02:05.527Z" | "2026-12-04T05:02:25.868Z" | "Skill
"mx8iocze-f93ca8ae" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "tr-plugin-operator-alerts" | "2026-12-04T05:02:06.495Z" | "2026-12-04T05:17:19.489Z" | "Continue
"mx8ion5v-edae4f6d" | "Orchestrator" | "cancelled" | "execution" | false | false |  | "total-recall" | "2026-12-04T05:02:19.697Z" | "2026-12-06T01:04:06.385Z" | "Fix
"mx8ioww3-a03c0cd4" | "Orchestrator" | "cancelled" | "execution" | false |  |  | "tr-plugin-meta-harness" | "2026-12-04T05:02:32.243Z" | "2026-12-04T05:51:12.726Z" | "Metaharness:
"mx8ipmnj-2ec6f206" | "Orchestrator" | "cancelled" | "decision" | false | true |  | "tr-plugin-skill-manager" | "2026-12-04T05:03:05.683Z" | "2026-12-04T05:03:26.474Z" | "Skill
"mx8iqxv0-8d41b4ed" | "Orchestrator" | "cancelled" | "quota" | false | true |  | "tr-plugin-ssss" | "2026-12-04T05:04:06.979Z" | "2026-12-04T19:16:48.711Z" | "Project
"mx8is81a-33966313" | "Orchestrator" | "cancelled" | "decision" | false | true |  | "tr-plugin-stripe" | "2026-12-04T05:05:06.726Z" | "2026-12-04T05:05:25.411Z" | "Project
"mx8it0m5-bab56464" | "Orchestrator" | "cancelled" | "landing" | false | false |  | "total-recall" | "2026-12-04T05:05:43.832Z" | "2026-12-06T01:04:07.182Z" | "Total
"mx8ithc0-94f186ea" | "Orchestrator" | "cancelled" | "decision" | false | true |  | "tr-plugin-system-monitor" | "2026-12-04T05:06:05.363Z" | "2026-12-04T05:06:24.049Z" | "System
"mx8iuref-436535fd" | "Orchestrator" | "cancelled" | "decision" | false | true |  | "tr-plugin-system-monitor" | "2026-12-04T05:07:05.066Z" | "2026-12-04T05:07:17.053Z" | "System
"mx8ivbbr-6c3e1d48" | "Orchestrator" | "cancelled" | "cancelled" | false |  |  | "tr-plugin-meta-harness" | "2026-12-04T05:07:30.868Z" | "2026-12-04T05:54:26.679Z" | "Metaharness:
"mx8iw286-a38dcfde" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-system-monitor" | "2026-12-04T05:08:05.803Z" | "2026-12-04T05:08:26.418Z" | "System
"mx8ixcnd-81b4a67a" | "Orchestrator" | "cancelled" | "decision" | false | true |  | "tr-plugin-text" | "2026-12-04T05:09:05.971Z" | "2026-12-04T05:09:24.561Z" | "Project
"mx8iynjo-f1bd6ec6" | "Orchestrator" | "cancelled" | "decision" | false | true |  | "tr-plugin-text" | "2026-12-04T05:10:06.807Z" | "2026-12-04T05:10:27.654Z" | "Project
"mx8iywmm-7adc12cf" | "Orchestrator" | "cancelled" | "execution" | false | false |  | "total-recall" | "2026-12-04T05:10:18.490Z" | "2026-12-06T01:04:08.185Z" | "Total
"mx8izmzo-b8776111" | "Orchestrator" | "cancelled" | "quota" | false | false |  | "portfolio-site" | "2026-12-04T05:10:52.851Z" | "2026-12-06T01:04:09.064Z" | "Finish
"mx8izx9h-2ae623e3" | "Orchestrator" | "cancelled" | "decision" | false | true |  | "tr-plugin-tickets" | "2026-12-04T05:11:06.069Z" | "2026-12-04T05:11:24.643Z" | "Project
"mx8j17nt-c8791477" | "Orchestrator" | "cancelled" | "decision" | false | true |  | "tr-plugin-tr-transcribe" | "2026-12-04T05:12:06.216Z" | "2026-12-04T05:12:18.173Z" | "Tr
"mx8j2hn9-08d28152" | "Orchestrator" | "cancelled" | "decision" | false | true |  | "tr-plugin-translator" | "2026-12-04T05:13:05.802Z" | "2026-12-04T05:13:25.007Z" | "Project
"mx8j3s8b-49d1f0a1" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-system-monitor" | "2026-12-04T05:14:06.140Z" | "2026-12-04T05:14:35.099Z" | "System
"mx8j52pw-5b734ab0" | "Orchestrator" | "cancelled" | "decision" | false | true |  | "tr-plugin-vibebrain-remote" | "2026-12-04T05:15:08.147Z" | "2026-12-04T05:15:28.928Z" | "VibeBrain
"mx8j6cpf-8e00541e" | "Orchestrator" | "cancelled" | "decision" | false | true |  | "festech.live" | "2026-12-04T05:16:05.954Z" | "2026-12-04T05:16:26.414Z" | "Festech.live:
"mx8j7ou0-adafbd0c" | "Orchestrator" | "cancelled" | "decision" | false | true |  | "festech.live" | "2026-12-04T05:17:09.220Z" | "2026-12-04T05:17:29.436Z" | "Festech.live:
"mx8j8xi4-5f7db949" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "festech.live" | "2026-12-04T05:18:06.280Z" | "2026-12-04T05:18:26.912Z" | "Festech.live:
"mx8j9abu-a46f813b" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "tr-plugin-meta-harness" | "2026-12-04T05:18:24.192Z" | "2026-12-04T05:55:37.469Z" | "Metaharness:
"mx8ja7v1-0ce028aa" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-system-monitor" | "2026-12-04T05:19:06.358Z" | "2026-12-04T05:19:26.888Z" | "System
"mx8jbirx-409a13f2" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "festech.live" | "2026-12-04T05:20:07.090Z" | "2026-12-04T05:20:27.806Z" | "Festech.live:
"mx8jcsm5-3a523f88" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "festech.live" | "2026-12-04T05:21:11.475Z" | "2026-12-04T05:21:32.487Z" | "Festech.live:
"mx8je2q2-f18677cd" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "festech.live" | "2026-12-04T05:22:06.307Z" | "2026-12-04T05:22:27.854Z" | "Festech.live:
"mx8jfd87-9f526178" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "festech.live" | "2026-12-04T05:23:06.525Z" | "2026-12-04T05:23:27.912Z" | "Festech.live:
"mx8jfqgf-dfe2c978" | "Orchestrator" | "cancelled" | "landing" | false | false |  | "total-recall" | "2026-12-04T05:23:23.863Z" | "2026-12-06T01:04:09.973Z" | "Total
"mx8jgnym-781868e7" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "portfolio-site" | "2026-12-04T05:24:07.151Z" | "2026-12-04T05:24:28.974Z" | "Portfolio
"mx8jj0i8-a14f9024" | "Orchestrator" | "cancelled" | "cancelled" | false |  |  | "tr-plugin-meta-harness" | "2026-12-04T05:25:56.692Z" | "2026-12-04T05:54:35.374Z" | "Metaharness:
"mx8jjjsj-b9ad2899" | "Orchestrator" | "cancelled" | "cancelled" | false |  |  | "tr-plugin-meta-harness" | "2026-12-04T05:26:21.765Z" | "2026-12-04T05:54:42.503Z" | "Continue
"mx8jkzt5-2e895a8b" | "Orchestrator" | "cancelled" | "landing" | false | false |  | "total-recall" | "2026-12-04T05:27:29.084Z" | "2026-12-06T01:04:10.707Z" | "Stop
"mx8joe1g-0b76f50f" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-system-monitor" | "2026-12-04T05:30:07.574Z" | "2026-12-04T05:30:29.622Z" | "System
"mx8jqxqd-27ccfa15" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "portfolio-site" | "2026-12-04T05:32:06.337Z" | "2026-12-04T05:32:27.878Z" | "Portfolio
"mx8jtew7-54434899" | "Orchestrator" | "cancelled" | "agent" | false | false |  | "portfolio-site" | "2026-12-04T05:34:01.962Z" | "2026-12-06T01:04:15.643Z" | "Portfolio
"mx8jxzsd-d1b31423" | "Orchestrator" | "cancelled" | "quota" | false | false |  | "portfolio-site" | "2026-12-04T05:37:35.855Z" | "2026-12-06T01:04:16.190Z" | "Portfolio
"mx8jy92p-d5fcb8ae" | "Orchestrator" | "cancelled" | "quota" | false | false |  | "total-recall" | "2026-12-04T05:37:48.165Z" | "2026-12-06T01:04:11.516Z" | "Total
"mx8jyntn-91e8fb43" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "portfolio-site" | "2026-12-04T05:38:06.789Z" | "2026-12-04T05:38:27.962Z" | "Portfolio
"mx8k19y7-9beacf3c" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-system-monitor" | "2026-12-04T05:40:08.803Z" | "2026-12-04T05:40:35.686Z" | "System
"mx8k1grk-67589964" | "Orchestrator" | "cancelled" | "quota" | false | false |  | "total-recall" | "2026-12-04T05:40:17.683Z" | "2026-12-06T01:04:12.117Z" | "Total
"mx8k7okg-432360ba" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-system-monitor" | "2026-12-04T05:45:07.665Z" | "2026-12-04T05:45:30.273Z" | "System
"mx8klhgx-bdea2ee2" | "Orchestrator" | "completed" | <null> | false |  |  | "tr-plugin-meta-harness" | "2026-12-04T05:55:51.594Z" | "2026-12-04T06:04:50.718Z" | "Metaharness:
"mx8kp2p1-0e3f9d9f" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "tr-plugin-meta-harness" | "2026-12-04T05:58:39.344Z" | "2026-12-04T06:22:48.970Z" | "Metaharness:
"mx8ksc5t-dab6be90" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "tr-plugin-meta-harness" | "2026-12-04T06:01:11.364Z" | "2026-12-04T06:42:02.328Z" | "Continue
"mx8kt7wt-4af9008d" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "tr-plugin-meta-harness" | "2026-12-04T06:01:52.433Z" | "2026-12-04T06:21:44.374Z" | "Metaharness:
"mx8kunr7-97b200fd" | "Orchestrator" | "cancelled" | "lost" | false | false |  | "total-recall" | "2026-12-04T06:02:59.570Z" | "2026-12-06T01:04:12.652Z" | "Finish
"mx8kvz0m-08ed1fc7" | "Orchestrator" | "cancelled" | "agent" | false |  |  | "tr-plugin-operator-alerts" | "2026-12-04T06:04:00.844Z" | "2026-12-04T06:45:36.579Z" | "Operator
"mx8kymuq-36e2cbf6" | "Orchestrator" | "cancelled" | "agent" | false |  |  | "tr-plugin-meta-harness" | "2026-12-04T06:06:05.224Z" | "2026-12-04T06:30:16.422Z" | "Metaharness:
"mx8m15tu-beacfe89" | "Orchestrator" | "cancelled" | "cancelled" | false |  |  | "tr-plugin-meta-harness" | "2026-12-04T06:36:02.517Z" | "2026-12-04T06:44:02.465Z" | "Fix
"mx8m87yy-e6ea65f9" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-meta-harness" | "2026-12-04T06:41:31.869Z" | "2026-12-04T06:41:52.925Z" | "Metaharness:
"mx8meqfu-66b1641f" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-meta-harness" | "2026-12-04T06:46:35.754Z" | "2026-12-04T06:46:56.175Z" | "Metaharness:
"mx8mglx6-ccaf3e0c" | "Orchestrator" | "completed" | <null> | false |  |  | "tr-plugin-operator-alerts" | "2026-12-04T06:48:03.211Z" | "2026-12-04T07:02:55.105Z" | "Operator
"mx8mk7ah-3f78bce0" | "Orchestrator" | "cancelled" | "decision" | false | true |  | "tr-plugin-cloudroom" | "2026-12-04T06:50:50.892Z" | "2026-12-04T06:51:11.891Z" | "Project
"mx8mqmmf-e915b3cc" | "Orchestrator" | "cancelled" | "goal" | false | true |  | "tr-plugin-operator-alerts" | "2026-12-04T06:55:52.125Z" | "2026-12-04T17:49:00.058Z" | "Operator
"mx8mt7ud-a82b169d" | "Orchestrator" | "cancelled" | "cancelled" | false |  |  | "tr-plugin-meta-harness" | "2026-12-04T06:57:51.561Z" | "2026-12-04T06:59:34.761Z" | "Metaharness:
"mx8mvs15-57fef3a1" | "Orchestrator" | "cancelled" | "quota" | false | true |  | "tr-plugin-operator-alerts" | "2026-12-04T06:59:51.038Z" | "2026-12-04T17:38:25.785Z" | "Operator
"mx8mycwh-1aa94449" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "tr-plugin-operator-alerts" | "2026-12-04T07:01:53.324Z" | "2026-12-04T07:32:52.715Z" | "Operator
"mx8n0wm7-2d4d5d84" | "Orchestrator" | "cancelled" | "execution" | false |  |  | "tr-plugin-cloudroom" | "2026-12-04T07:03:50.198Z" | "2026-12-04T09:01:40.528Z" | "Project
"mx8n0zj8-d4fc2e57" | "Orchestrator" | "completed" | <null> | false |  |  | "tr-plugin-meta-harness" | "2026-12-04T07:03:54.085Z" | "2026-12-04T07:04:59.468Z" | "Metaharness:
"mx8n0zj5-d9175c80" | "Orchestrator" | "cancelled" | "lost" | false | false |  | "tr-plugin-meta-harness" | "2026-12-04T07:03:55.275Z" | "2026-12-06T01:04:13.716Z" | "Metaharness:
"mx8n2l2g-c8f2296f" | "Orchestrator" | "cancelled" | "decision" | false | false |  | "meta-harness-dispatch-11zFnU" | "2026-12-04T07:05:08.520Z" | "2026-12-06T01:04:14.135Z" | "Meta
"mx8nhyux-ba138b42" | "Orchestrator" | "cancelled" | "execution" | false | false |  | "total-recall" | "2026-12-04T07:17:08.347Z" | "2026-12-05T00:32:22.634Z" | "Total
"mx8nlhlh-c5617c5a" | "Orchestrator" | "cancelled" | "execution" | false |  |  | "tr-plugin-cloudroom" | "2026-12-04T07:19:50.497Z" | "2026-12-04T12:02:11.266Z" | "Project
"mx8o7cok-f0297954" | "Orchestrator" | "cancelled" | "execution" | false |  |  | "ssss" | "2026-12-04T07:36:50.620Z" | "2026-12-04T09:01:45.198Z" | "Project
"mx8ofolc-9eecaac7" | "Orchestrator" | "cancelled" | "quota" | false | true |  | "ssss" | "2026-12-04T07:43:19.265Z" | "2026-12-04T17:38:05.902Z" | "Project
"mx8or9ht-23fd13a9" | "Orchestrator" | "cancelled" | "quota" | false | true |  | "ssss" | "2026-12-04T07:52:19.574Z" | "2026-12-04T12:18:14.499Z" | "Project
"mx8p1jru-928d824a" | "Orchestrator" | "cancelled" | "quota" | false | true |  | "ssss" | "2026-12-04T08:00:19.465Z" | "2026-12-04T08:11:46.477Z" | "Project
"mx8p449j-f1a359b6" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "total-recall" | "2026-12-04T08:02:19.362Z" | "2026-12-04T08:14:45.524Z" | "Total
"mx8p6p4w-12905e99" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "total-recall" | "2026-12-04T08:04:21.459Z" | "2026-12-04T08:14:55.932Z" | "Total
"mx8pakx8-3718f9a6" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "total-recall" | "2026-12-04T08:07:20.900Z" | "2026-12-04T08:17:24.827Z" | "Total
"mx8pd4x0-9e6243d8" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "total-recall" | "2026-12-04T08:09:20.188Z" | "2026-12-04T08:09:44.850Z" | "Total
"mx8pefog-e9862ffc" | "Orchestrator" | "cancelled" | "execution" | false |  |  | "tr-plugin-auth" | "2026-12-04T08:10:20.826Z" | "2026-12-04T12:02:11.865Z" | "Project
"mx8pm51v-05014511" | "Orchestrator" | "cancelled" | "agent" | false |  |  | "total-recall" | "2026-12-04T08:16:20.172Z" | "2026-12-04T08:17:22.739Z" | "Total
"mx8pop8a-bf7a02d8" | "Orchestrator" | "cancelled" | "execution" | false |  |  | "tr-plugin-auth" | "2026-12-04T08:18:19.573Z" | "2026-12-04T12:22:24.444Z" | "Project
"mx8pr9e7-b48b9816" | "Orchestrator" | "cancelled" | "quota" | false | true |  | "tr-plugin-auth" | "2026-12-04T08:20:19.037Z" | "2026-12-04T12:18:50.864Z" | "Project
"mx8pskfg-ac5c1678" | "Orchestrator" | "cancelled" | "goal" | false | true |  | "tr-plugin-automations" | "2026-12-04T08:21:19.988Z" | "2026-12-04T12:50:01.786Z" | "Project
"mx8pv4gw-82a6c850" | "Orchestrator" | "cancelled" | "continuation-needs-review" | false |  |  | "tr-plugin-automations" | "2026-12-04T08:23:19.292Z" | "2026-12-04T08:50:35.346Z" | "Project
"mx8pxp7k-c8455a2c" | "Orchestrator" | "cancelled" | "agent" | false | true |  | "tr-plugin-automations" | "2026-12-04T08:25:19.462Z" | "2026-12-04T08:26:20.563Z" | "Project
"mx8q09t8-e2ae0f19" | "Orchestrator" | "cancelled" | "execution" | false |  |  | "tr-plugin-cloudroom" | "2026-12-04T08:27:19.476Z" | "2026-12-04T12:05:31.817Z" | "Project
"mx8q2v2k-9aff363d" | "Orchestrator" | "cancelled" | "quota" | false | true |  | "tr-plugin-operator-alerts" | "2026-12-04T08:29:20.371Z" | "2026-12-04T08:32:11.020Z" | "Operator
"mx8q6phc-24627572" | "Orchestrator" | "cancelled" | "continuation-needs-review" | false |  |  | "tr-plugin-vibebrain-remote" | "2026-12-04T08:32:19.725Z" | "2026-12-04T08:45:04.815Z" | "VibeBrain
"2ea5c611-8469-47a8-a257-7815356458bb" | "Routed" | "cancelled" | "included-usage-exhausted" | false |  |  | "gro-crm" | "2026-12-04T08:33:43.267Z" |  | "Gro
"mx8qp9au-92b9f0c6" | "Orchestrator" | "cancelled" | "execution" | false | false |  | "github" | "2026-12-04T08:46:45.229Z" | "2026-12-06T01:04:14.772Z" | "Github:
"mx8qtxxu-033e5907" | "Orchestrator" | "cancelled" | "quota" | false | true |  | "tr-plugin-hermes" | "2026-12-04T08:50:23.835Z" | "2026-12-04T12:09:05.221Z" | "Project
"mx8qw0n6-ec540312" | "Orchestrator" | "cancelled" | "landing" | false | false |  | "portfolio-site" | "2026-12-04T08:52:00.585Z" | "2026-12-06T01:04:15.256Z" | "Owner
"mx8qwfmn-d7bcf381" | "Orchestrator" | "cancelled" | "execution" | false |  |  | "tr-plugin-hermes" | "2026-12-04T08:52:20.071Z" | "2026-12-04T12:05:36.489Z" | "Project
"mx8qz08u-cf02f125" | "Orchestrator" | "cancelled" | "agent" | false |  |  | "github" | "2026-12-04T08:54:20.065Z" | "2026-12-04T08:55:34.499Z" | "Github:
"mx8r1le7-c8a327e9" | "Orchestrator" | "cancelled" | "agent" | false |  |  | "github" | "2026-12-04T08:56:20.796Z" | "2026-12-04T08:58:07.778Z" | "Github:
"mx8r45d0-881b6262" | "Orchestrator" | "cancelled" | "agent" | false |  |  | "github" | "2026-12-04T08:58:19.947Z" | "2026-12-04T08:59:15.948Z" | "Github:
"mx8r5fra-f46b9bf6" | "Orchestrator" | "cancelled" | "agent" | false |  |  | "github" | "2026-12-04T08:59:20.157Z" | "2026-12-04T09:00:53.066Z" | "Github:
"mx8r80rt-96207aba" | "Orchestrator" | "cancelled" | "agent" | false |  |  | "github" | "2026-12-04T09:01:21.510Z" | "2026-12-04T09:03:03.234Z" | "Github:
"mx8rakry-d31966c0" | "Orchestrator" | "cancelled" | "agent" | false |  |  | "github" | "2026-12-04T09:03:21.833Z" | "2026-12-04T09:05:02.080Z" | "Github:
"mx8rd5o6-8bdd662a" | "Orchestrator" | "cancelled" | "agent" | false |  |  | "github" | "2026-12-04T09:05:20.332Z" | "2026-12-04T09:06:28.662Z" | "Github:
"mx8rdn8k-42ba3b93" | "Orchestrator" | "cancelled" | "agent" | false | false |  | "github" | "2026-12-04T09:05:43.196Z" | "2026-12-06T01:04:20.711Z" | "Github:
"mx8rfq50-e54d0dd7" | "Orchestrator" | "cancelled" | "agent" | false |  |  | "github" | "2026-12-04T09:07:20.097Z" | "2026-12-04T09:09:17.184Z" | "Github:
"mx8rias8-9921a937" | "Orchestrator" | "cancelled" | "not-ready" | false |  |  | "tr-plugin-hermes" | "2026-12-04T09:09:20.283Z" | "2026-12-04T12:17:11.059Z" | "Project
"mx8rm57z-78130a9b" | "Orchestrator" | "cancelled" | "cancelled" | false |  |  | "jobs-sweep-pay-release" | "2026-12-04T09:12:19.647Z" | "2026-12-04T09:17:27.651Z" | "Jobs
"mx8rn71k-42465581" | "Orchestrator" | "cancelled" | "cancelled" | false |  |  | "jobs-sweep-pay-release" | "2026-12-04T09:13:08.752Z" | "2026-12-04T09:59:55.229Z" | "Jobs
"mx8ro4p2-0dca614d" | "Orchestrator" | "cancelled" | "landing" | false | false |  | "tr-plugin-accounting" | "2026-12-04T09:13:52.305Z" | "2026-12-06T01:04:16.706Z" | "Execute
"mx8rq0ek-0a1476ad" | "Orchestrator" | "cancelled" | "agent" | false |  |  | "github" | "2026-12-04T09:15:20.053Z" | "2026-12-04T09:16:26.216Z" | "Github:
"mx8rsl0z-68919f09" | "Orchestrator" | "cancelled" | "quota" | false | true |  | "tr-plugin-hermes" | "2026-12-04T09:17:23.175Z" | "2026-12-04T09:59:47.264Z" | "Project
"mx8rv5d4-c78f56bb" | "Orchestrator" | "cancelled" | "quota" | false | true |  | "tr-plugin-hermes" | "2026-12-04T09:19:19.831Z" | "2026-12-04T09:38:41.912Z" | "Project
"mx8rxqen-fb9192e3" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "tr-plugin-hermes" | "2026-12-04T09:21:20.358Z" | "2026-12-04T09:40:33.484Z" | "Project
"mx8s0b2e-6009bfbd" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "tr-plugin-hermes" | "2026-12-04T09:23:20.359Z" | "2026-12-04T09:57:53.216Z" | "Project
"mx8s1lec-ddbf6ba1" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "tr-plugin-hermes" | "2026-12-04T09:24:20.460Z" | "2026-12-04T09:54:45.116Z" | "Project
"mx8sa3vg-91ca3b4b" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "portfolio-site" | "2026-12-04T09:30:57.660Z" | "2026-12-04T10:20:34.584Z" | "Portfolio
"mx8su2g6-33a7d7bd" | "Orchestrator" | "cancelled" | "agent" | false |  |  | "github" | "2026-12-04T09:46:28.919Z" | "2026-12-04T09:47:45.028Z" | "Github:
"mx8swmnj-266d148c" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "tr-plugin-hermes" | "2026-12-04T09:48:28.577Z" | "2026-12-04T10:19:11.797Z" | "Project
"mx8sz7oe-de29c9c8" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "tr-plugin-hermes" | "2026-12-04T09:50:29.135Z" | "2026-12-04T10:25:03.715Z" | "Project
"mx8t0qpw-385e9d05" | "Orchestrator" | "cancelled" | "cancelled" | false |  |  | "gro-crm" | "2026-12-04T09:51:41.121Z" | "2026-12-04T09:57:31.471Z" | "Work
"mx8t1sgc-b6c9b45b" | "Orchestrator" | "cancelled" | "quota" | false | true |  | "gro-crm" | "2026-12-04T09:52:29.317Z" | "2026-12-04T10:51:57.762Z" | "Gro
"mx8t4d7y-56df8dd6" | "Orchestrator" | "cancelled" | "quota" | false | true |  | "gro-crm" | "2026-12-04T09:54:29.655Z" | "2026-12-04T11:29:15.255Z" | "Gro
"mx8t6xv3-e1e7a204" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "gro-crm" | "2026-12-04T09:56:29.533Z" | "2026-12-04T12:01:51.002Z" | "Gro
"mx8t9izk-fceee1b6" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "tr-plugin-hermes" | "2026-12-04T09:58:30.349Z" | "2026-12-04T10:33:39.600Z" | "Project
"mx8tatic-c059138e" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "tr-plugin-hermes" | "2026-12-04T09:59:30.609Z" | "2026-12-04T10:28:22.382Z" | "Project
"mx8tddgl-9841a7b8" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "tr-plugin-hermes" | "2026-12-04T10:01:29.735Z" | "2026-12-04T10:37:32.722Z" | "Project
"mx8tfz2u-7493afae" | "Orchestrator" | "cancelled" | "quota" | false | true |  | "iiiii-holdco" | "2026-12-04T10:03:31.136Z" | "2026-12-04T12:31:32.876Z" | "Iiiii
"mx8tiwjz-fd5c1ff4" | "Orchestrator" | "cancelled" | "goal" | false | false |  | "total-recall" | "2026-12-04T10:05:47.775Z" | "2026-12-05T01:53:37.921Z" | "Total
"mx8trrq7-16627b51" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "gro-crm" | "2026-12-04T10:12:41.620Z" | "2026-12-04T11:11:25.859Z" | "Gro
"mx8tub5x-4caf21b0" | "Orchestrator" | "cancelled" | "not-ready" | false | true |  | "iiiii-holdco" | "2026-12-04T10:14:39.915Z" | "2026-12-04T10:17:14.510Z" | "Iiiii
"mx8tybl1-e314678a" | "Orchestrator" | "cancelled" | "quota" | false | true |  | "iiiii-holdco" | "2026-12-04T10:17:47.055Z" | "2026-12-04T10:30:05.782Z" | "Iiiii
"mx8u4vod-0a405d57" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "iiiii-holdco" | "2026-12-04T10:22:53.053Z" | "2026-12-04T10:35:49.595Z" | "Iiiii
"request-1c80631be7169158e14179373f4e69a5" | "Orchestrator" | "completed" | <null> | false | false |  | "total-recall" | "2026-12-04T10:31:20.968Z" | "2026-12-04T23:08:51.935Z" | "[total-recall:internal-job]
"mx8ugjjj-bc79a735" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "portfolio-site" | "2026-12-04T10:31:57.115Z" | "2026-12-04T11:28:26.435Z" | "Owner
"mx8ultq8-5195f26c" | "Orchestrator" | "cancelled" | "goal" | false | true |  | "iiiii-automation" | "2026-12-04T10:36:03.721Z" | "2026-12-04T12:32:02.265Z" | "Iiiii
"mx8upqh4-29208027" | "Orchestrator" | "cancelled" | "quota" | false | true |  | "iiiii-automation" | "2026-12-04T10:39:06.229Z" | "2026-12-04T12:18:48.441Z" | "Iiiii
"mx8utlx9-d52fc615" | "Orchestrator" | "cancelled" | "quota" | false | true |  | "iiiii-automation" | "2026-12-04T10:42:06.744Z" | "2026-12-04T10:58:20.188Z" | "Iiiii
"mx8uxmcv-e9bc39e0" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "iiiii-holdco" | "2026-12-04T10:45:14.044Z" | "2026-12-04T10:57:40.053Z" | "Iiiii
"mx8v1mce-b8718ee4" | "Orchestrator" | "cancelled" | "not-ready" | false |  |  | "iiiii-holdco" | "2026-12-04T10:48:20.582Z" | "2026-12-04T10:50:49.447Z" | "Iiiii
"mx8v5ju8-edcf450a" | "Orchestrator" | "cancelled" | "decision" | false |  |  | "iiiii-holdco" | "2026-12-04T10:51:24.016Z" | "2026-12-04T10:51:46.237Z" | "Iiiii
"mx8v6s8w-024c9430" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "iiiii-holdco" | "2026-12-04T10:52:21.447Z" | "2026-12-04T11:02:17.603Z" | "Iiiii
"mx8vaoz2-57faacdb" | "Orchestrator" | "cancelled" | "not-ready" | false |  |  | "iiiii-holdco" | "2026-12-04T10:55:23.934Z" | "2026-12-04T10:57:46.199Z" | "Iiiii
"mx8vel0h-82bb4da3" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "iiiii-holdco" | "2026-12-04T10:58:25.511Z" | "2026-12-04T11:09:41.027Z" | "Iiiii
"mx8vssyj-f2734d53" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "iiiii-holdco" | "2026-12-04T11:09:28.867Z" | "2026-12-04T11:20:37.234Z" | "Iiiii
"mx8vwmxc-04d3b8dd" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "iiiii-holdco" | "2026-12-04T11:12:27.761Z" | "2026-12-04T11:28:29.866Z" | "Iiiii
"mx8w0jwj-4f1dd2dd" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "iiiii-holdco" | "2026-12-04T11:15:30.279Z" | "2026-12-04T11:24:55.330Z" | "Iiiii
"mx8w10vc-3638a766" | "Orchestrator" | "cancelled" | "review-unavailable" | false |  |  | "tr-plugin-project-manager" | "2026-12-04T11:15:52.360Z" | "2026-12-04T11:48:45.502Z" | "Implement
"mx8w4l2x-205722d8" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "iiiii-holdco" | "2026-12-04T11:18:38.558Z" | "2026-12-04T11:27:50.736Z" | "Iiiii
"mx8w6xqi-ff2dc961" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "total-recall" | "2026-12-04T11:20:28.157Z" | "2026-12-04T11:28:54.887Z" | "Fix
"mx8w8gyh-e6dbb13a" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "iiiii-holdco" | "2026-12-04T11:21:39.793Z" | "2026-12-04T11:29:15.966Z" | "Iiiii
"mx8wch18-885fcc98" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "iiiii-holdco" | "2026-12-04T11:24:46.483Z" | "2026-12-04T11:34:07.306Z" | "Iiiii
"mx8wgc8f-24523a2c" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "iiiii-holdco" | "2026-12-04T11:27:46.951Z" | "2026-12-04T11:35:37.013Z" | "Iiiii
"mx8wquer-087213ea" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "iiiii-holdco" | "2026-12-04T11:35:56.990Z" | "2026-12-04T11:42:57.416Z" | "Iiiii
"mx8wtewk-1119a09e" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "iiiii-holdco" | "2026-12-04T11:37:56.805Z" | "2026-12-04T11:45:54.182Z" | "Iiiii
"mx8ww56j-9d0a8853" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "iiiii-holdco" | "2026-12-04T11:40:04.243Z" | "2026-12-04T11:50:39.895Z" | "Iiiii
"mx8wyonf-90877ec1" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "iiiii-holdco" | "2026-12-04T11:42:02.744Z" | "2026-12-04T11:54:19.127Z" | "Iiiii
"mx8x1i75-44041dd9" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "iiiii-holdco" | "2026-12-04T11:44:14.401Z" | "2026-12-04T11:46:46.249Z" | "Iiiii
"mx8x6ieb-6e0e27fa" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "portfolio-site" | "2026-12-04T11:48:07.972Z" | "2026-12-04T12:17:03.345Z" | "Portfolio
"mx8x6oox-19e21402" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "iiiii-holdco" | "2026-12-04T11:48:16.100Z" | "2026-12-04T12:00:20.532Z" | "Iiiii
"mx8x9eds-68bc4f97" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "iiiii-holdco" | "2026-12-04T11:50:22.726Z" | "2026-12-04T12:01:50.679Z" | "Iiiii
"mx8yrqg6-871ad5b6" | "Capacity" | "cancelled" | "host-capacity" | false |  |  | "portfolio-site" | "2026-12-04T12:32:37.717Z" |  | "Portfolio
"request-2858c4873504c5f78b7dc4085a1503e7" | "Capacity" | "failed" | "process" | false | false |  | "total-recall" | "2026-12-04T13:06:40.146Z" | "2026-12-04T22:41:14.570Z" | "Total
"mx91i326-468737c7" | "Capacity" | "cancelled" | "host-capacity" | false |  |  | "meta-harness-72gb3M" | "2026-12-04T13:49:06.380Z" |  | "Meta
"mx922yaz-320d5a0b" | "Capacity" | "failed" | "not-ready" | false | false |  | <null> | "2026-12-04T14:05:20.404Z" | "2026-12-05T00:45:31.656Z" | "Read
"mx922z72-a80279b0" | "Capacity" | "failed" | "not-ready" | false | false |  | <null> | "2026-12-04T14:05:21.113Z" | "2026-12-05T00:45:46.972Z" | "Read
"mx922zqj-bd61468f" | "Capacity" | "failed" | "not-ready" | false | false |  | <null> | "2026-12-04T14:05:21.872Z" | "2026-12-05T00:45:51.523Z" | "Read
"mx9230c8-692d6485" | "Capacity" | "failed" | "not-ready" | false | false |  | <null> | "2026-12-04T14:05:22.597Z" | "2026-12-05T00:45:29.100Z" | "Read
"mx9230v7-c3b6e0a6" | "Capacity" | "failed" | "not-ready" | false | false |  | <null> | "2026-12-04T14:05:23.277Z" | "2026-12-05T00:45:42.337Z" | "Read
"mx9231dy-d1f131ad" | "Capacity" | "failed" | "not-ready" | false | false |  | <null> | "2026-12-04T14:05:23.951Z" | "2026-12-05T00:46:10.233Z" | "Read
"mx92vb9l-72775266" | "Capacity" | "failed" | "limit" | false | false |  | "portfolio-site" | "2026-12-04T14:27:23.220Z" | "2026-12-05T00:52:55.551Z" | "Portfolio
"mx9a8bdg-5e07e724" | "Orchestrator" | "cancelled" | "quota" | false | false |  | "github" | "2026-12-04T17:53:27.197Z" | "2026-12-06T01:04:17.448Z" | "Github:
"request-007533bd1e971ac4de9742e8eb12a2a1" | "Capacity" | "failed" | "goal" | false | false |  | "github" | "2026-12-04T17:58:34.212Z" | "2026-12-05T00:57:44.274Z" | "Github:
"mx9aewe4-d3618680" | "Orchestrator" | "cancelled" | "quota" | false | true |  | "tr-plugin-accounting" | "2026-12-04T17:58:34.663Z" | "2026-12-04T18:14:00.560Z" | "Project
"request-5eb13657549bec0ba8f78da7ba8f2dec" | "Capacity" | "cancelled" | "quota" | false | false |  | "github" | "2026-12-04T17:58:35.546Z" | "2026-12-06T01:04:17.959Z" | "Github:
"request-050195d5c01134b1c4538090fdef33b5" | "Capacity" | "failed" | "goal" | false | false |  | "github" | "2026-12-04T17:59:02.063Z" | "2026-12-05T00:56:35.094Z" | "Github:
"request-560c811465a38d3cb773194e872dff7e" | "Capacity" | "failed" | "goal" | false | false |  | "github" | "2026-12-04T17:59:02.410Z" | "2026-12-05T01:00:46.560Z" | "Github:
"request-8688b3a481450d3fab8bc5f0cb57ae22" | "Capacity" | "failed" | "agent" | false | false |  | "github" | "2026-12-04T17:59:02.879Z" | "2026-12-04T23:51:42.979Z" | "Github:
"request-86da9c09e70977c4174ef78a366cdb07" | "Capacity" | "failed" | "agent" | false | false |  | "github" | "2026-12-04T17:59:03.217Z" | "2026-12-04T23:51:15.896Z" | "Github:
"request-23b4bf5520df47bab06949ba75c2d848" | "Capacity" | "cancelled" | "cancelled" | false | false |  | "github" | "2026-12-04T17:59:04.024Z" | "2026-12-05T02:12:40.474Z" | "Github:
"request-526ea6f4992dba31211cdd4b4c8efefb" | "Capacity" | "cancelled" | "cancelled" | false | false |  | "github" | "2026-12-04T17:59:04.440Z" | "2026-12-05T02:12:41.187Z" | "Github:
"mx9ajals-765fdf3d" | "Orchestrator" | "cancelled" | "agent" | false |  |  | "hunter-graham-band" | "2026-12-04T18:01:59.566Z" | "2026-12-04T18:03:34.508Z" | "Hunter
"mx9ao90w-1affad0d" | "Orchestrator" | "cancelled" | "quota" | false | false |  | "hunter-graham-band" | "2026-12-04T18:05:50.899Z" | "2026-12-04T18:24:47.302Z" | "Hunter
"mx9b1hcg-ca79b306" | "Orchestrator" | "cancelled" | "agent" | false | false |  | "tr-plugin-accounting" | "2026-12-04T18:16:08.059Z" | "2026-12-06T01:04:18.750Z" | "Recover
"mx9bczc5-c97e3b4b" | "Orchestrator" | "cancelled" | "quota" | false | false |  | "hunter-graham-band" | "2026-12-04T18:25:04.424Z" | "2026-12-06T01:04:19.321Z" | "Finish
"request-121d99d22282078d1b2818bdc1a11678" | "Capacity" | "failed" | "landing" | false | false |  | "hunter-graham-band" | "2026-12-04T18:26:07.959Z" | "2026-12-04T22:33:37.831Z" | "Hunter
"mx9bivcm-b55389d1" | "Orchestrator" | "cancelled" | "quota" | false |  |  | "tr-plugin-accounting" | "2026-12-04T18:29:39.391Z" | "2026-12-04T18:33:17.362Z" | "Project
"mx9bt90u-098f7801" | "Orchestrator" | "completed" | <null> | false |  |  | "tr-plugin-meta-harness" | "2026-12-04T18:37:43.413Z" | "2026-12-04T18:37:58.353Z" | "Metaharness:
"mx9bu3ac-3bd7e1ad" | "Orchestrator" | "completed" | <null> | false |  |  | "tr-plugin-meta-harness" | "2026-12-04T18:38:22.731Z" | "2026-12-04T18:39:19.555Z" | "Metaharness:
"mx9c5qs9-db651171" | "Orchestrator" | "cancelled" | "quota" | false | false |  | "tr-plugin-meta-harness" | "2026-12-04T18:47:26.307Z" | "2026-12-04T19:02:22.291Z" | "Metaharness:
"request-d2668e936f2bd0df8abbc71d61b04b8d" | "Capacity" | "failed" | "agent" | false | false |  | "github" | "2026-12-04T18:59:12.064Z" | "2026-12-04T23:51:07.937Z" | "Github:
"request-8e5384bc5253b943725aaf382ab50471" | "Capacity" | "failed" | "agent" | false | false |  | "github" | "2026-12-04T18:59:13.046Z" | "2026-12-04T23:51:11.953Z" | "Github:
"request-300b9614aabdf646a874ea743ebd63d5" | "Capacity" | "failed" | "agent" | false | false |  | "github" | "2026-12-04T18:59:13.771Z" | "2026-12-04T23:50:59.608Z" | "Github:
"mx9djobv-ec84320b" | "Orchestrator" | "cancelled" | "goal" | false | false |  | "portfolio-site" | "2026-12-04T19:26:15.969Z" | "2026-12-06T01:04:19.840Z" | "In
"request-31bf5e5eb994b8fef0d7801333b25a77" | "Orchestrator" | "failed" | "execution" | false | false |  | "total-recall" | "2026-12-04T19:47:55.990Z" | "2026-12-05T00:32:33.077Z" | "[total-recall:internal-job]
"mx9ee2nz-574cb677" | "Capacity" | "cancelled" | "host-capacity" | false | true |  | "tr-plugin-project-manager" | "2026-12-04T19:49:54.325Z" |  | "Project
"request-487c5adf8fb71da5d443a2447a83d205" | "Orchestrator" | "cancelled" | "goal" | false | false |  | "total-recall" | "2026-12-04T19:55:44.075Z" | "2026-12-05T01:47:44.455Z" | "[total-recall:internal-job]
"request-b38517992d2a05cf561a51e76d920540" | "Capacity" | "failed" | "goal" | false | false |  | "github" | "2026-12-04T19:59:52.912Z" | "2026-12-04T21:05:58.507Z" | "Github:
"request-c50c3deb71b0dc3c6a434a7b717d09b7" | "Capacity" | "failed" | "goal" | false | false |  | "github" | "2026-12-04T19:59:53.506Z" | "2026-12-04T21:29:02.466Z" | "Github:
"request-2c1fb3dfcdb07f1a0b220169211ef3b1" | "Capacity" | "failed" | "goal" | false | false |  | "github" | "2026-12-04T19:59:54.236Z" | "2026-12-04T21:29:37.164Z" | "Github:
"mx9f14rn-4e6c5bd1" | "Capacity" | "cancelled" | "host-capacity" | false |  |  | "iiiii-holdco" | "2026-12-04T20:07:50.058Z" |  | "Iiiii
"mx9f15x5-7c88776e" | "Capacity" | "cancelled" | "host-capacity" | false |  |  | "iiiii-holdco" | "2026-12-04T20:07:51.550Z" |  | "Iiiii
"mx9f170a-a95291be" | "Capacity" | "cancelled" | "host-capacity" | false |  |  | "iiiii-holdco" | "2026-12-04T20:07:53.082Z" |  | "Iiiii
"mx9f18lq-19e38e24" | "Capacity" | "cancelled" | "host-capacity" | false |  |  | "iiiii-holdco" | "2026-12-04T20:07:55.082Z" |  | "Iiiii
"mx9f1a01-62f34c3a" | "Capacity" | "cancelled" | "host-capacity" | false |  |  | "iiiii-holdco" | "2026-12-04T20:07:56.847Z" |  | "Iiiii
"mx9f1bc1-d953cd92" | "Capacity" | "cancelled" | "host-capacity" | false |  |  | "iiiii-holdco" | "2026-12-04T20:07:58.616Z" |  | "Iiiii
"mx9f1ckn-44a48f0e" | "Orchestrator" | "cancelled" | "quota" | false | false |  | "tr-plugin-project-manager" | "2026-12-04T20:08:00.216Z" | "2026-12-06T01:04:20.361Z" | "Project
"mx9f2h3j-f801b822" | "Capacity" | "cancelled" | "host-capacity" | false |  |  | "tr-plugin-project-manager" | "2026-12-04T20:08:52.710Z" |  | "Project
"request-539676cc8a89b6e7cde58310862cea9c" | "Capacity" | "failed" | "goal" | false | false |  | "github" | "2026-12-04T20:08:58.306Z" | "2026-12-04T21:39:32.339Z" | "Github:
"mx9f57it-61fb7969" | "Capacity" | "cancelled" | "host-capacity" | false | true |  | "tr-plugin-ai-models" | "2026-12-04T20:11:01.037Z" |  | "AI
"mx9f5lyx-8fdd7f4d" | "Capacity" | "cancelled" | "host-capacity" | false |  |  | "total-recall" | "2026-12-04T20:11:20.011Z" |  | "Repair
"mx9f7jmu-3d21aee4" | "Capacity" | "cancelled" | "host-capacity" | false |  |  | "tr-plugin-cloudroom" | "2026-12-04T20:12:49.273Z" |  | "Cloudroom:
"mx9f7kf1-f8bcf630" | "Capacity" | "cancelled" | "host-capacity" | false |  |  | "tr-plugin-deploy" | "2026-12-04T20:12:50.294Z" |  | "Deploy:
"mx9f7l7t-030299b6" | "Capacity" | "cancelled" | "host-capacity" | false |  |  | "tr-plugin-hermes" | "2026-12-04T20:12:51.449Z" |  | "Project
"mx9f7mbd-aa27a7d0" | "Capacity" | "cancelled" | "host-capacity" | false |  |  | "tr-plugin-operator-alerts" | "2026-12-04T20:12:52.786Z" |  | "Operator
"mx9f7nc7-a025bf16" | "Capacity" | "cancelled" | "host-capacity" | false |  |  | "tr-plugin-system-monitor" | "2026-12-04T20:12:54.132Z" |  | "System
"mx9f7oa9-71a107bb" | "Capacity" | "cancelled" | "host-capacity" | false |  |  | "tr-plugin-vibebrain-remote" | "2026-12-04T20:12:55.280Z" |  | "VibeBrain
"mx9f8abo-6d85666e" | "Orchestrator" | "cancelled" | "gate" | false | false |  | "total-recall" | "2026-12-04T20:13:25.171Z" | "2026-12-05T01:37:38.201Z" | "Total
"mx9fbnu8-730d38f8" | "Orchestrator" | "cancelled" | "quota" | false | false |  | "festech.live" | "2026-12-04T20:16:01.395Z" | "2026-12-06T01:04:25.250Z" | "Festech.live:
"mx9fbotq-fdd39187" | "Orchestrator" | "cancelled" | "agent" | false | false |  | "github" | "2026-12-04T20:16:02.710Z" | "2026-12-06T01:04:21.222Z" | "Github:
"mx9fbprz-bfbd169c" | "Orchestrator" | "cancelled" | "quota" | false | false |  | "gro-crm" | "2026-12-04T20:16:03.886Z" | "2026-12-06T01:04:21.781Z" | "Gro
"mx9fbqos-af166f97" | "Orchestrator" | "cancelled" | "review-unavailable" | false | false |  | "hedgehog" | "2026-12-04T20:16:05.081Z" | "2026-12-06T01:04:22.274Z" | "Hedgehog:
"mx9fbrls-760614e2" | "Orchestrator" | "cancelled" | "landing" | false | false |  | "hunter-graham-band" | "2026-12-04T20:16:06.230Z" | "2026-12-06T01:04:25.624Z" | "Hunter
"mx9fbsm9-a8092cbe" | "Orchestrator" | "cancelled" | "landing" | false | false |  | "iiiii-automation" | "2026-12-04T20:16:07.661Z" | "2026-12-06T01:04:22.795Z" | "Iiiii
"mx9fbtnl-06ffa578" | "Orchestrator" | "cancelled" | "quota" | false | false |  | "portfolio-site" | "2026-12-04T20:16:08.917Z" | "2026-12-06T01:04:23.320Z" | "Portfolio
"mx9fbunp-ce20e4d3" | "Orchestrator" | "cancelled" | "quota" | false | false |  | "ssss" | "2026-12-04T20:16:10.224Z" | "2026-12-06T01:04:23.823Z" | "SSSS:
"mx9fbvmi-78d1d72f" | "Orchestrator" | "cancelled" | "not-ready" | false | false |  | "total-recall" | "2026-12-04T20:16:11.471Z" | "2026-12-06T01:04:24.358Z" | "Total
"mx9fbwho-4cd575cf" | "Orchestrator" | "cancelled" | "gate" | false | false |  | "total-recall-store" | "2026-12-04T20:16:12.655Z" | "2026-12-06T01:04:24.892Z" | "Total
"mx9fbxdk-c650a242" | "Orchestrator" | "cancelled" | "quota" | false | false |  | "tr-plugin-accounting" | "2026-12-04T20:16:13.697Z" | "2026-12-06T01:04:26.137Z" | "Project
"mx9fby5x-ead40314" | "Orchestrator" | "cancelled" | "quota" | false | false |  | "tr-plugin-auth" | "2026-12-04T20:16:14.711Z" | "2026-12-06T01:04:29.877Z" | "Auth:
"mx9fbyxi-796ca040" | "Orchestrator" | "cancelled" | "quota" | false | false |  | "tr-plugin-automations" | "2026-12-04T20:16:15.701Z" | "2026-12-06T01:04:26.612Z" | "Automations:
"mx9fbzqt-da07b01a" | "Orchestrator" | "cancelled" | "quota" | false | false |  | "tr-plugin-code-quality" | "2026-12-04T20:16:16.791Z" | "2026-12-06T01:04:27.118Z" | "Code
"mx9fc0i3-051b6834" | "Orchestrator" | "cancelled" | "quota" | false | false |  | "tr-plugin-collab" | "2026-12-04T20:16:17.852Z" | "2026-12-06T01:04:31.237Z" | "Collab:
"mx9fc1gl-9e764404" | "Orchestrator" | "cancelled" | "quota" | false | false |  | "tr-plugin-composable-cli" | "2026-12-04T20:16:19.064Z" | "2026-12-06T01:04:27.600Z" | "Composable
"mx9fc2hv-f5d52391" | "Orchestrator" | "cancelled" | "gate" | false | false |  | "tr-plugin-creative-search" | "2026-12-04T20:16:20.350Z" | "2026-12-06T01:04:28.100Z" | "Creative
"mx9fc3bk-94437c59" | "Orchestrator" | "cancelled" | "gate" | false | false |  | "tr-plugin-decision" | "2026-12-04T20:16:21.407Z" | "2026-12-06T01:04:28.559Z" | "Decision:
"mx9fc45r-f6ad42b2" | "Orchestrator" | "cancelled" | "quota" | false | false |  | "tr-plugin-design" | "2026-12-04T20:16:22.511Z" | "2026-12-06T01:04:29.061Z" | "Project
"mx9fc506-b412eced" | "Orchestrator" | "cancelled" | "quota" | false | false |  | "tr-plugin-domains" | "2026-12-04T20:16:23.592Z" | "2026-12-06T01:04:29.519Z" | "Project
"mx9fc5w7-259b1d1f" | "Orchestrator" | "cancelled" | "review-unavailable" | false | false |  | "tr-plugin-dsh" | "2026-12-04T20:16:24.743Z" | "2026-12-06T01:04:30.363Z" | "Project
"mx9fc6w5-8dd16ca8" | "Orchestrator" | "cancelled" | "quota" | false | false |  | "tr-plugin-embeddings" | "2026-12-04T20:16:26.238Z" | "2026-12-06T01:04:30.828Z" | "Project
"mx9fc82x-5fcaccbf" | "Orchestrator" | "cancelled" | "gate" | false | false |  | "tr-plugin-git" | "2026-12-04T20:16:27.671Z" | "2026-12-06T01:04:35.533Z" | "Git:
"mx9fc945-9e0bbf8c" | "Orchestrator" | "cancelled" | "landing" | false | false |  | "tr-plugin-google-accounts" | "2026-12-04T20:16:28.992Z" | "2026-12-06T01:04:31.727Z" | "Google
"mx9fca3u-fdfe7432" | "Orchestrator" | "cancelled" | "quota" | false | false |  | "tr-plugin-gro-crm" | "2026-12-04T20:16:30.262Z" | "2026-12-06T01:04:32.158Z" | "Gro
"mx9fcb5h-bc19604b" | "Orchestrator" | "cancelled" | "quota" | false | false |  | "tr-plugin-image-generator" | "2026-12-04T20:16:31.644Z" | "2026-12-06T01:04:32.646Z" | "Image
"mx9fcc3d-e0653d63" | "Orchestrator" | "cancelled" | "review-unavailable" | false | false |  | "tr-plugin-maps" | "2026-12-04T20:16:32.823Z" | "2026-12-06T01:04:37.343Z" | "Project
"mx9fcd8f-161a9f22" | "Orchestrator" | "cancelled" | "review-unavailable" | false | false |  | "tr-plugin-marketing" | "2026-12-04T20:16:34.393Z" | "2026-12-06T01:04:33.145Z" | "Project
"mx9fcejv-c8d39f8c" | "Orchestrator" | "cancelled" | "gate" | false | false |  | "tr-plugin-mesh" | "2026-12-04T20:16:35.973Z" | "2026-12-06T01:04:33.618Z" | "Project
"mx9fcfe8-9162b135" | "Orchestrator" | "cancelled" | "gate" | false | false |  | "tr-plugin-okf" | "2026-12-04T20:16:37.139Z" | "2026-12-06T01:04:34.121Z" | "Okf:
"mx9fcgb3-aa902367" | "Orchestrator" | "cancelled" | "review-unavailable" | false | false |  | "tr-plugin-openclaw" | "2026-12-04T20:16:38.313Z" | "2026-12-06T01:04:34.660Z" | "OpenClaw:
"mx9fch6d-3b2bde5a" | "Orchestrator" | "cancelled" | "quota" | false | false |  | "tr-plugin-openwiki" | "2026-12-04T20:16:39.389Z" | "2026-12-06T01:04:35.119Z" | "OpenWiki:
"mx9fci1p-6fa95cc9" | "Orchestrator" | "cancelled" | "quota" | false | false |  | "tr-plugin-page-notes" | "2026-12-04T20:16:40.541Z" | "2026-12-06T01:04:36.007Z" | "Page
"mx9fciu8-cf3056d0" | "Orchestrator" | "cancelled" | "quota" | false | false |  | "tr-plugin-phone" | "2026-12-04T20:16:41.520Z" | "2026-12-06T01:04:36.495Z" | "Phone:
"mx9fcjsy-314dc081" | "Orchestrator" | "cancelled" | "review-unavailable" | false | false |  | "tr-plugin-phone-companion" | "2026-12-04T20:16:42.799Z" | "2026-12-06T01:04:41.396Z" | "Phone
"mx9fckmh-38134c50" | "Orchestrator" | "cancelled" | "review-unavailable" | false | false |  | "tr-plugin-plugin-manager" | "2026-12-04T20:16:43.845Z" | "2026-12-06T01:04:36.952Z" | "Plugin
"mx9fclre-f7a99964" | "Orchestrator" | "cancelled" | "gate" | false | false |  | "tr-plugin-security" | "2026-12-04T20:16:45.370Z" | "2026-12-06T01:04:37.804Z" | "Security:
"mx9fcmnw-6fd369a3" | "Orchestrator" | "cancelled" | "quota" | false | false |  | "tr-plugin-signing" | "2026-12-04T20:16:46.498Z" | "2026-12-06T01:04:38.457Z" | "Project
"mx9fcnil-ab7de727" | "Orchestrator" | "cancelled" | "gate" | false | false |  | "tr-plugin-skill-manager" | "2026-12-04T20:16:47.658Z" | "2026-12-06T01:04:39.047Z" | "Skill
"mx9fcol9-ce22dfda" | "Orchestrator" | "cancelled" | "quota" | false | false |  | "tr-plugin-ssss" | "2026-12-04T20:16:49.006Z" | "2026-12-06T01:04:39.518Z" | "Project
"mx9fcph1-7601b71f" | "Orchestrator" | "cancelled" | "gate" | false | false |  | "tr-plugin-stripe" | "2026-12-04T20:16:50.152Z" | "2026-12-06T01:04:40.011Z" | "Project
"mx9fcqdj-3d869f10" | "Orchestrator" | "cancelled" | "quota" | false | false |  | "tr-plugin-text" | "2026-12-04T20:16:51.281Z" | "2026-12-06T01:04:40.963Z" | "Text:
"mx9fcr5i-796732fd" | "Orchestrator" | "cancelled" | "review-unavailable" | false | false |  | "tr-plugin-tickets" | "2026-12-04T20:16:52.331Z" | "2026-12-06T01:04:40.468Z" | "Project
"mx9fcs1a-e4a0f7d5" | "Orchestrator" | "cancelled" | "quota" | false | false |  | "tr-plugin-tr-transcribe" | "2026-12-04T20:16:53.528Z" | "2026-12-06T01:04:46.911Z" | "Tr
"mx9fcsyg-484e3992" | "Orchestrator" | "cancelled" | "review-unavailable" | false | false |  | "tr-plugin-translator" | "2026-12-04T20:16:54.628Z" | "2026-12-06T01:04:41.983Z" | "Project
"mx9fn5my-655900b0" | "Orchestrator" | "cancelled" | "landing" | false |  |  | "portfolio-site" | "2026-12-04T20:24:57.766Z" | "2026-12-04T20:51:46.098Z" | "Release-only
"mx9gnrbj-4d3d5de8" | "Orchestrator" | "cancelled" | "goal" | false | false |  | "tr-plugin-skill-manager" | "2026-12-04T20:53:25.520Z" | "2026-12-06T01:04:42.537Z" | "Make
"mx9goltw-bc090943" | "Capacity" | "cancelled" | "host-capacity" | false | true |  | "tr-plugin-code-quality" | "2026-12-04T20:54:04.879Z" |  | "Release
"mx9gw4tt-275b9b62" | "Orchestrator" | "cancelled" | "review-unavailable" | false | false |  | "total-recall" | "2026-12-04T20:59:56.339Z" | "2026-12-06T01:04:43.112Z" | "Total
"mx9gydsc-eef04638" | "Orchestrator" | "cancelled" | "landing" | false | false |  | "total-recall" | "2026-12-04T21:01:41.168Z" | "2026-12-06T01:04:43.587Z" | "Total
"request-995af45ff74c5e43396263de76b14bd7" | "Capacity" | "failed" | "goal" | false | false |  | "github" | "2026-12-04T21:03:14.011Z" | "2026-12-05T00:57:25.469Z" | "Github:
"request-55036d0e597fef4659e7213bec22e0b2" | "Capacity" | "failed" | "goal" | false | false |  | "github" | "2026-12-04T21:03:23.674Z" | "2026-12-05T00:53:56.758Z" | "Github:
"request-e673bf27be9f03b392ae0791edf284fb" | "Capacity" | "failed" | "goal" | false | false |  | "github" | "2026-12-04T21:08:49.941Z" | "2026-12-05T00:56:48.921Z" | "Github:
"mx9hhxzg-74b48c95" | "Capacity" | "failed" | "not-ready" | false | false |  | "portfolio-site" | "2026-12-04T21:16:53.697Z" | "2026-12-05T00:45:18.639Z" | "Portfolio
"mx9i0o55-0c99eff7" | "Orchestrator" | "cancelled" | "goal" | false | true |  | "total-recall" | "2026-12-04T21:31:27.887Z" | "2026-12-04T22:46:32.132Z" | "Total
"mx9i7gq2-7528cb82" | "Capacity" | "failed" | "limit" | false | false |  | "portfolio-site" | "2026-12-04T21:36:44.326Z" | "2026-12-05T00:46:57.581Z" | "Portfolio
"request-184a52c5eaffd4ad6d3ec3e8cc299a6b" | "Capacity" | "failed" | "agent" | false | false |  | "github" | "2026-12-04T22:00:32.239Z" | "2026-12-04T23:51:03.687Z" | "Github:
"request-22a3acaa149775bc8cce93ada6bb01f7" | "Capacity" | "failed" | "agent" | false | false |  | "github" | "2026-12-04T22:04:25.408Z" | "2026-12-04T23:51:18.637Z" | "Github:
"request-efdc235ea36c5bc62fd82cbaf80c3dff" | "Capacity" | "failed" | "goal" | false | false |  | "github" | "2026-12-04T22:04:26.048Z" | "2026-12-05T00:53:23.604Z" | "Github:
"mx9jbt2l-444b51e3" | "Capacity" | "failed" | "limit" | false | false |  | "portfolio-site" | "2026-12-04T22:08:08.636Z" | "2026-12-05T00:46:52.501Z" | "Portfolio
"request-e8a328e42004414216aa3ee3d069e321" | "Capacity" | "failed" | "limit" | false | false |  | "github" | "2026-12-04T22:09:22.236Z" | "2026-12-05T01:05:24.612Z" | "Github:
"mx9ji3ql-fcf252a7" | "Orchestrator" | "cancelled" | "cancelled" | false | false |  | "total-recall" | "2026-12-04T22:13:00.374Z" | "2026-12-05T05:52:26.208Z" | "Total
"mx9k8vue-091d1849" | "Orchestrator" | "cancelled" | "landing" | false | false |  | "total-recall" | "2026-12-04T22:33:49.883Z" | "2026-12-06T01:04:44.067Z" | "Total
"mx9kcf4m-d794ffe9" | "Capacity" | "failed" | "limit" | false | false |  | "portfolio-site" | "2026-12-04T22:36:36.174Z" | "2026-12-05T00:52:50.022Z" | "Portfolio
"mx9kd9jt-bd3d7646" | "Orchestrator" | "cancelled" | "quota" | false | false |  | "total-recall" | "2026-12-04T22:37:14.210Z" | "2026-12-06T01:04:44.572Z" | "Total
"mx9kdnbs-1666f17d" | "Orchestrator" | "cancelled" | "not-ready" | false | false |  | "total-recall" | "2026-12-04T22:37:32.109Z" | "2026-12-06T01:04:45.074Z" | "Total
"mx9l2k97-59efe530" | "Capacity" | "failed" | "limit" | false | false |  | "portfolio-site" | "2026-12-04T22:56:56.167Z" | "2026-12-05T00:46:50.562Z" | "Portfolio
"request-269390d98559af8274d1f9094acb33fb" | "Capacity" | "failed" | "agent" | false | false |  | "github" | "2026-12-04T23:00:51.028Z" | "2026-12-04T23:12:10.318Z" | "Github:
"request-66cf1b148b2ab0964180d956338b3910" | "Capacity" | "failed" | "agent" | false | false |  | "github" | "2026-12-04T23:04:16.042Z" | "2026-12-04T23:51:21.736Z" | "Github:
"request-7bb9095a3843a4c2623d3c053b2d1340" | "Capacity" | "failed" | "agent" | false | false |  | "github" | "2026-12-04T23:04:16.500Z" | "2026-12-04T23:51:39.856Z" | "Github:
"request-49b6cd4da482b66a1b04f262ea82e746" | "Capacity" | "failed" | "agent" | false | false |  | "github" | "2026-12-04T23:09:09.184Z" | "2026-12-04T23:51:44.069Z" | "Github:
"mx9lqvxd-167a77dc" | "Orchestrator" | "cancelled" | "execution" | false | false |  | "portfolio-site" | "2026-12-04T23:15:49.491Z" | "2026-12-06T01:04:45.556Z" | "Repair
"mx9m4zpm-16aee18f" | "Capacity" | "failed" | "limit" | false | false |  | "portfolio-site" | "2026-12-04T23:26:49.071Z" | "2026-12-05T00:46:59.354Z" | "Portfolio
"mx9msw6s-a7f78ae5" | "Capacity" | "cancelled" | "host-capacity" | false | true |  | "portfolio-site" | "2026-12-04T23:45:22.638Z" |  | "Portfolio
"mx9n2ugc-39a6af76" | "Capacity" | "failed" | "limit" | false | false |  | "portfolio-site" | "2026-12-04T23:53:07.070Z" | "2026-12-05T00:53:01.821Z" | "Portfolio
"mx9n569b-2fd3249b" | "Orchestrator" | "cancelled" | "gate" | false | false |  | "portfolio-site" | "2026-12-04T23:54:55.591Z" | "2026-12-06T01:04:46.069Z" | "Portfolio
"mx9ndq1k-aba800fa" | "Orchestrator" | "cancelled" | "landing" | false | false |  | "portfolio-site" | "2026-12-05T00:01:34.615Z" | "2026-12-06T01:04:46.510Z" | "Portfolio
"mx9t2dwn-c503a8fd" | "Orchestrator" | "cancelled" | "goal" | false | false |  | "total-recall" | "2026-12-05T02:40:43.411Z" | "2026-12-06T01:04:50.656Z" | "Total
"mx9t8o1c-060c9234" | "Orchestrator" | "cancelled" | "gate" | false | false |  | "tr-plugin-automations" | "2026-12-05T02:45:36.313Z" | "2026-12-06T01:04:51.792Z" | "Automations:
"mx9tiqxk-034b4fa7" | "Orchestrator" | "cancelled" | "gate" | false | false |  | "tr-plugin-dsh" | "2026-12-05T02:53:26.593Z" | "2026-12-06T01:04:47.461Z" | "DSH:
"mx9u1yxf-67e7ab95" | "Orchestrator" | "cancelled" | "goal" | false | false |  | "github" | "2026-12-05T03:08:23.318Z" | "2026-12-06T01:04:47.963Z" | "Github:
"mx9wzv6o-b93bafe2" | "Orchestrator" | "cancelled" | "gate" | false | false |  | "tr-plugin-dsh" | "2026-12-05T04:30:44.285Z" | "2026-12-06T01:04:48.387Z" | "Implement
"mx9x2eq5-7c348d3c" | "Orchestrator" | "cancelled" | "gate" | false | false |  | "tr-plugin-operator-alerts" | "2026-12-05T04:32:42.736Z" | "2026-12-05T04:53:49.701Z" | "Operator
"mx9x2tts-bf8eec91" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-operator-alerts" | "2026-12-05T04:33:02.545Z" | "2026-12-05T04:34:11.153Z" | "Operator
"mx9xah91-f471b405" | "Orchestrator" | "cancelled" | "cancelled" | false | false |  | "tr-plugin-dsh" | "2026-12-05T04:38:59.237Z" | "2026-12-05T05:52:21.589Z" | "Continue
"mx9xdd1e-242f8043" | "Orchestrator" | "cancelled" | "agent" | false | false |  | "droplet-pressure-source" | "2026-12-05T04:41:13.906Z" | "2026-12-06T01:04:48.912Z" | "Droplet
"mx9xtzxk-92524a6f" | "Orchestrator" | "cancelled" | "quota" | false | false |  | "tr-plugin-operator-alerts" | "2026-12-05T04:54:10.163Z" | "2026-12-06T01:04:49.332Z" | "Operator
"mxa2h82b-1c58b817" | "Orchestrator" | "cancelled" | "admission-unavailable" | false | false |  | "hunter-graham-band" | "2026-12-05T07:04:12.459Z" | "2026-12-06T01:04:49.849Z" | "Hunter
"request-97868da86ac3531403bf858885d52bfe" | "Capacity" | "failed" | "goal" | false | false |  | "tr-plugin-automations" | "2026-12-05T07:06:42.775Z" | "2026-12-05T15:25:09.767Z" | "Automations:
"request-2c04757670ad23dd7ce5c3dde5936ec8" | "Capacity" | "failed" | "workspace" | false | false |  | "github" | "2026-12-05T07:07:08.454Z" | "2026-12-05T15:27:37.755Z" | "Github:
"request-fd8e769a5c1ee20a9af9a4cc6951d714" | "Capacity" | "failed" | "workspace" | false | false |  | "github" | "2026-12-05T07:08:51.971Z" | "2026-12-05T15:36:50.053Z" | "Github:
"request-8cf24734a81dcabca2adabc9d1aa5863" | "Capacity" | "failed" | "workspace" | false | false |  | "github" | "2026-12-05T07:10:51.503Z" | "2026-12-05T15:50:18.670Z" | "Github:
"mxa7e7nv-c05aac55" | "Capacity" | "failed" | "limit" | false | false |  | "gro-crm" | "2026-12-05T09:21:49.866Z" | "2026-12-05T15:36:02.241Z" | "Gro
"mxa7eado-c0203126" | "Capacity" | "failed" | "gate" | false | false |  | "PAT" | "2026-12-05T09:21:53.292Z" | "2026-12-05T15:38:36.076Z" | "Update
"mxa7edsh-f8809ddb" | "Capacity" | "failed" | "landing" | false | false |  | "chronosphere" | "2026-12-05T09:21:58.210Z" | "2026-12-05T15:38:28.743Z" | "Chronosphere:
"mxa7einx-d4b5fe65" | "Capacity" | "failed" | "landing" | false | false |  | "festech.live" | "2026-12-05T09:22:04.580Z" | "2026-12-05T16:01:38.453Z" | "Festech.live:
"mxa7enmr-af94fdbe" | "Capacity" | "failed" | "landing" | false | false |  | "hedgehog" | "2026-12-05T09:22:10.520Z" | "2026-12-05T16:11:22.021Z" | "Hedgehog:
"mxa7eq9b-b512cf9e" | "Capacity" | "failed" | "landing" | false | false |  | "high-stakes-field-day" | "2026-12-05T09:22:13.791Z" | "2026-12-05T16:24:59.311Z" | "High
"mxa7etx5-21a8304a" | "Capacity" | "failed" | "limit" | false | false |  | "portfolio-site" | "2026-12-05T09:22:18.515Z" | "2026-12-05T16:51:36.147Z" | "Portfolio
"mxa7evy6-4f8b8d0e" | "Capacity" | "failed" | "limit" | false | false |  | "ssss" | "2026-12-05T09:22:21.291Z" | "2026-12-05T17:01:53.810Z" | "Update
"mxa7ey84-9f0f5da5" | "Capacity" | "failed" | "landing" | false | false |  | "the-workshop-collective" | "2026-12-05T09:22:24.088Z" | "2026-12-05T17:03:40.722Z" | "The
"mxa7f040-9a4bd8dc" | "Capacity" | "failed" | "limit" | false | false |  | "total-recall-brain" | "2026-12-05T09:22:26.539Z" | "2026-12-05T17:00:01.937Z" | "Total
"mxa7f7qu-06c8dbb6" | "Capacity" | "failed" | "limit" | false | false |  | "total-recall" | "2026-12-05T09:22:37.017Z" | "2026-12-05T17:04:22.449Z" | "Total
"mxa7fata-96890156" | "Capacity" | "failed" | "limit" | false | false |  | "carbonx-dna" | "2026-12-05T09:22:40.741Z" | "2026-12-05T17:17:41.840Z" | "Carbonx
"mxa7fe13-b2e6aa08" | "Capacity" | "failed" | "gate" | false | false |  | "tr-plugin-auth" | "2026-12-05T09:22:44.841Z" | "2026-12-05T17:15:54.964Z" | "Auth:
"mxa7fgg9-de8501a1" | "Capacity" | "failed" | "gate" | false | false |  | "tr-plugin-code-quality" | "2026-12-05T09:22:47.781Z" | "2026-12-05T17:15:36.406Z" | "Code
"mxa7fil3-96233a4f" | "Capacity" | "failed" | "gate" | false | false |  | "tr-plugin-composable-cli" | "2026-12-05T09:22:50.505Z" | "2026-12-05T17:27:38.805Z" | "Composable
"mxa7fkrm-cd42ea71" | "Capacity" | "failed" | "gate" | false | false |  | "tr-plugin-creative-search" | "2026-12-05T09:22:53.395Z" | "2026-12-05T17:37:52.922Z" | "Creative
"mxa7foe6-e88dc247" | "Capacity" | "failed" | "gate" | false | false |  | "tr-plugin-decision" | "2026-12-05T09:22:58.218Z" | "2026-12-05T17:33:53.739Z" | "Decision:
"mxa7fqvp-6f0bf296" | "Capacity" | "failed" | "gate" | false | false |  | "tr-plugin-deploy" | "2026-12-05T09:23:01.298Z" | "2026-12-05T17:32:48.377Z" | "Deploy:
"mxa7ftep-c8a50a70" | "Capacity" | "failed" | "limit" | false | false |  | "tr-plugin-design" | "2026-12-05T09:23:04.499Z" | "2026-12-05T18:02:12.045Z" | "Design:
"mxa7fve2-49396769" | "Capacity" | "failed" | "limit" | false | false |  | "tr-plugin-domains" | "2026-12-05T09:23:07.092Z" | "2026-12-05T18:01:39.141Z" | "Domains:
"mxa7fxd5-a547e2c4" | "Capacity" | "cancelled" | "quota" | false | false |  | "tr-plugin-dsh" | "2026-12-05T09:23:09.636Z" | "2026-12-06T01:04:50.271Z" | "DSH:
"mxa7fze2-46a6be95" | "Capacity" | "failed" | "limit" | false | false |  | "tr-plugin-embeddings" | "2026-12-05T09:23:12.276Z" | "2026-12-05T18:16:43.437Z" | "Embeddings:
"mxa7g1jf-d5b88f64" | "Capacity" | "failed" | "limit" | false | false |  | "tr-plugin-hermes" | "2026-12-05T09:23:15.052Z" | "2026-12-05T18:19:37.433Z" | "Hermes:
"mxa7g3k3-7202897f" | "Capacity" | "failed" | "limit" | false | false |  | "tr-plugin-image-generator" | "2026-12-05T09:23:17.677Z" | "2026-12-05T18:17:04.619Z" | "Image
"mxa7g5kr-c7a2aa94" | "Capacity" | "cancelled" | "quota" | false | false |  | "tr-plugin-maps" | "2026-12-05T09:23:20.280Z" | "2026-12-06T01:04:51.284Z" | "Maps:
"mxa7g7r5-5f102892" | "Capacity" | "cancelled" | "quota" | false | false |  | "tr-plugin-marketing" | "2026-12-05T09:23:23.312Z" | "2026-12-06T01:04:55.462Z" | "Marketing:
"mxa7gan1-e7bd35be" | "Capacity" | "failed" | "gate" | false | false |  | "tr-plugin-mesh" | "2026-12-05T09:23:26.890Z" | "2026-12-05T18:41:10.464Z" | "Mesh:
"mxa7gfw3-8de66271" | "Capacity" | "failed" | "gate" | false | false |  | "tr-plugin-okf" | "2026-12-05T09:23:34.848Z" | "2026-12-05T18:53:16.470Z" | "Okf:
"mxa7gkk0-69b1ba26" | "Capacity" | "failed" | "limit" | false | false |  | "tr-plugin-openclaw" | "2026-12-05T09:23:39.833Z" | "2026-12-05T19:00:44.097Z" | "OpenClaw:
"mxa7gn2h-bbd672ba" | "Capacity" | "failed" | "limit" | false | false |  | "tr-plugin-openwiki" | "2026-12-05T09:23:42.896Z" | "2026-12-05T19:01:56.982Z" | "Update
"mxa7gp4z-ad87373f" | "Capacity" | "failed" | "gate" | false | false |  | "tr-plugin-operator-alerts" | "2026-12-05T09:23:45.702Z" | "2026-12-05T18:56:14.485Z" | "Operator
"mxa7gr6g-4d485b6b" | "Capacity" | "cancelled" | "quota" | false | false |  | "tr-plugin-phone-companion" | "2026-12-05T09:23:48.248Z" | "2026-12-06T01:04:52.273Z" | "Phone
"mxa7gt22-841b3fc6" | "Capacity" | "failed" | "limit" | false | false |  | "tr-plugin-phone" | "2026-12-05T09:23:50.657Z" | "2026-12-05T20:02:36.384Z" | "Phone:
"mxa7guvp-45723072" | "Capacity" | "failed" | "gate" | false | false |  | "tr-plugin-security" | "2026-12-05T09:23:53.022Z" | "2026-12-05T20:08:08.503Z" | "Security:
"mxa7gwsa-26204dca" | "Capacity" | "failed" | "limit" | false | false |  | "tr-plugin-signing" | "2026-12-05T09:23:55.517Z" | "2026-12-05T20:17:33.037Z" | "Signing:
"mxa7gyng-262bafd6" | "Capacity" | "failed" | "gate" | false | false |  | "tr-plugin-skill-manager" | "2026-12-05T09:23:57.934Z" | "2026-12-05T20:10:33.987Z" | "Skill
"mxa7h0b3-6737f38e" | "Capacity" | "failed" | "gate" | false | false |  | "tr-plugin-stripe" | "2026-12-05T09:24:00.098Z" | "2026-12-05T20:14:31.850Z" | "Stripe:
"mxa7h253-53ff0315" | "Capacity" | "completed" | <null> | false | false |  | "tr-plugin-system-monitor" | "2026-12-05T09:24:02.460Z" | "2026-12-05T20:43:40.827Z" | "System
"mxa7h3x9-09b565d2" | "Capacity" | "completed" | <null> | false | false |  | "tr-plugin-text" | "2026-12-05T09:24:04.759Z" | "2026-12-05T20:50:00.369Z" | "Text:
"mxa7h5ow-20613012" | "Capacity" | "failed" | "limit" | false | false |  | "tr-plugin-tickets" | "2026-12-05T09:24:07.040Z" | "2026-12-05T20:57:48.735Z" | "Tickets:
"mxa7h7fo-2f923821" | "Capacity" | "completed" | <null> | false | false |  | "tr-plugin-tr-transcribe" | "2026-12-05T09:24:09.293Z" | "2026-12-05T21:13:10.155Z" | "Tr
"mxa7h97q-8ea77917" | "Capacity" | "completed" | <null> | false | false |  | "tr-plugin-translator" | "2026-12-05T09:24:11.627Z" | "2026-12-05T21:13:01.045Z" | "Translator:
"mxa7hb9c-d021d1e0" | "Capacity" | "completed" | <null> | false | false |  | "tr-plugin-cloudroom" | "2026-12-05T09:24:14.278Z" | "2026-12-05T21:28:14.603Z" | "Cloudroom:
"mxa7hdkh-0fbf368d" | "Capacity" | "completed" | <null> | false | false |  | "tr-plugin-ssss" | "2026-12-05T09:24:17.288Z" | "2026-12-05T21:28:40.859Z" | "SSSS:
"mxa7hfvg-3ce39bb3" | "Capacity" | "failed" | "limit" | false | false |  | "tr-plugin-collab" | "2026-12-05T09:24:20.256Z" | "2026-12-05T21:28:55.912Z" | "Collab:
"mxa7hhzx-b71f5e97" | "Capacity" | "failed" | "limit" | false | false |  | "tr-plugin-automations" | "2026-12-05T09:24:24.366Z" | "2026-12-05T21:29:33.993Z" | "Automations:
"mxa7hlor-a356ecf0" | "Capacity" | "failed" | "limit" | false | false |  | "tr-plugin-git" | "2026-12-05T09:24:27.771Z" | "2026-12-05T21:44:13.386Z" | "Git:
"mxa7hp2l-d7761e13" | "Capacity" | "cancelled" | "quota" | false | false |  | "tr-plugin-meta-harness" | "2026-12-05T09:24:32.482Z" | "2026-12-06T01:04:52.735Z" | "Metaharness:
"request-f25c4d47abe9bcf4ee8d7ae1582d659c" | "Capacity" | "failed" | "agent" | false | false |  | "tr-plugin-collab" | "2026-12-05T10:08:07.569Z" | "2026-12-05T21:41:04.396Z" | "Collab:
"mxa9j6g6-e1762868" | "Capacity" | "cancelled" | "quota" | false | false |  | "gro-crm" | "2026-12-05T10:21:40.685Z" | "2026-12-06T01:04:53.234Z" | "Gro
"mxabvf2e-47f2ed2f" | "Capacity" | "failed" | "limit" | false | false |  | "gro-crm" | "2026-12-05T11:27:10.795Z" | "2026-12-05T21:56:45.559Z" | "Gro
"mxabvgi4-782df000" | "Capacity" | "failed" | "limit" | false | false |  | "festech.live" | "2026-12-05T11:27:12.650Z" | "2026-12-05T22:07:25.178Z" | "Festech.live:
"mxabvhxe-c77413c2" | "Capacity" | "failed" | "limit" | false | false |  | "hedgehog" | "2026-12-05T11:27:14.493Z" | "2026-12-05T22:05:03.591Z" | "Hedgehog:
"mxabvjar-1b3149d2" | "Capacity" | "completed" | <null> | false | false |  | "high-stakes-field-day" | "2026-12-05T11:27:16.271Z" | "2026-12-05T22:19:45.102Z" | "High
"mxabvlu2-12d5650b" | "Capacity" | "failed" | "limit" | false | false |  | "portfolio-site" | "2026-12-05T11:27:19.563Z" | "2026-12-05T22:44:45.904Z" | "Portfolio
"mxabvn9k-ebe5150c" | "Capacity" | "failed" | "limit" | false | false |  | "ssss" | "2026-12-05T11:27:21.416Z" | "2026-12-05T22:43:22.038Z" | "Update
"mxabvoo7-68c799f0" | "Capacity" | "failed" | "landing" | false | false |  | "the-workshop-collective" | "2026-12-05T11:27:23.257Z" | "2026-12-05T22:50:10.847Z" | "The
"mxabvq2m-d0ad236f" | "Capacity" | "completed" | <null> | false | false |  | "total-recall-brain" | "2026-12-05T11:27:25.050Z" | "2026-12-05T23:29:42.692Z" | "Total
"mxabvsbt-7efbfc0c" | "Capacity" | "failed" | "limit" | false | false |  | "total-recall" | "2026-12-05T11:27:27.992Z" | "2026-12-05T23:31:26.751Z" | "Total
"mxabvtwb-f981ba06" | "Capacity" | "failed" | "limit" | false | false |  | "carbonx-dna" | "2026-12-05T11:27:30.194Z" | "2026-12-05T23:31:24.122Z" | "Carbonx
"mxabvwtt-9e5bf89b" | "Capacity" | "failed" | "limit" | false | false |  | "tr-plugin-auth" | "2026-12-05T11:27:34.130Z" | "2026-12-05T23:44:27.223Z" | "Auth:
"mxabvyub-5e406c37" | "Capacity" | "failed" | "limit" | false | false |  | "tr-plugin-code-quality" | "2026-12-05T11:27:36.425Z" | "2026-12-06T00:01:08.465Z" | "Code
"mxabw0na-4602ccdf" | "Capacity" | "failed" | "limit" | false | false |  | "tr-plugin-composable-cli" | "2026-12-05T11:27:38.779Z" | "2026-12-06T00:01:25.708Z" | "Composable
"mxabw270-4155cd48" | "Capacity" | "completed" | <null> | false | false |  | "tr-plugin-creative-search" | "2026-12-05T11:27:40.766Z" | "2026-12-06T00:13:26.574Z" | "Creative
"mxabw3nm-5d8bd221" | "Capacity" | "completed" | <null> | false | false |  | "tr-plugin-decision" | "2026-12-05T11:27:42.676Z" | "2026-12-06T00:20:10.902Z" | "Decision:
"mxabw5ay-206b8927" | "Capacity" | "failed" | "limit" | false | false |  | "tr-plugin-deploy" | "2026-12-05T11:27:44.796Z" | "2026-12-06T00:33:17.987Z" | "Deploy:
"mxabw6sy-5a349fc4" | "Capacity" | "failed" | "limit" | false | false |  | "tr-plugin-design" | "2026-12-05T11:27:46.740Z" | "2026-12-06T00:33:17.496Z" | "Design:
"mxabw8a9-21726ca9" | "Capacity" | "failed" | "limit" | false | false |  | "tr-plugin-domains" | "2026-12-05T11:27:48.668Z" | "2026-12-06T00:32:00.137Z" | "Domains:
"mxabw9sm-cd6059a6" | "Capacity" | "completed" | <null> | false | false |  | "tr-plugin-dsh" | "2026-12-05T11:27:50.621Z" | "2026-12-06T00:32:04.355Z" | "DSH:
"mxabwbax-b3d35bc6" | "Capacity" | "failed" | "limit" | false | false |  | "tr-plugin-embeddings" | "2026-12-05T11:27:52.581Z" | "2026-12-06T00:50:13.613Z" | "Embeddings:
"mxabwczg-b19f9d63" | "Capacity" | "completed" | <null> | false | false |  | "tr-plugin-hermes" | "2026-12-05T11:27:54.791Z" | "2026-12-06T00:51:10.921Z" | "Hermes:
"mxabwflb-922d3718" | "Capacity" | "failed" | "limit" | false | false |  | "tr-plugin-image-generator" | "2026-12-05T11:27:58.147Z" | "2026-12-06T00:51:32.971Z" | "Image
"mxabwh9x-b43fb801" | "Capacity" | "failed" | "limit" | false | false |  | "tr-plugin-maps" | "2026-12-05T11:28:00.357Z" | "2026-12-06T00:50:12.290Z" | "Maps:
"mxabwj99-fa600722" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-marketing" | "2026-12-05T11:28:02.912Z" | "2026-12-06T01:01:40.133Z" | "Marketing:
"mxabwkum-cc2a024b" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-mesh" | "2026-12-05T11:28:04.952Z" | "2026-12-06T01:01:41.109Z" | "Mesh:
"mxabwmbe-f0e688ff" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-okf" | "2026-12-05T11:28:06.845Z" | "2026-12-06T01:01:42.039Z" | "Okf:
"mxabwnsf-188c015c" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-openclaw" | "2026-12-05T11:28:08.747Z" | "2026-12-06T01:01:42.961Z" | "OpenClaw:
"mxabwpc5-b94d2eea" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-openwiki" | "2026-12-05T11:28:10.754Z" | "2026-12-06T01:01:43.853Z" | "Update
"mxabwqsr-11f7c516" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-operator-alerts" | "2026-12-05T11:28:12.650Z" | "2026-12-06T01:01:44.805Z" | "Operator
"mxabws73-49da5db5" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-phone-companion" | "2026-12-05T11:28:14.467Z" | "2026-12-06T01:01:45.662Z" | "Phone
"mxabwtlp-b8128dac" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-phone" | "2026-12-05T11:28:16.285Z" | "2026-12-06T01:01:46.614Z" | "Phone:
"mxabwuzl-64afc0aa" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-security" | "2026-12-05T11:28:18.080Z" | "2026-12-06T01:01:47.694Z" | "Security:
"mxabwwdi-4881e024" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-signing" | "2026-12-05T11:28:19.887Z" | "2026-12-06T01:01:48.656Z" | "Signing:
"mxabwxvg-b9119a15" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-skill-manager" | "2026-12-05T11:28:21.833Z" | "2026-12-06T01:01:49.543Z" | "Skill
"mxabwza4-9c4ab302" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-stripe" | "2026-12-05T11:28:23.647Z" | "2026-12-06T01:01:50.418Z" | "Stripe:
"mxabx0pz-546311f7" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-system-monitor" | "2026-12-05T11:28:25.515Z" | "2026-12-06T01:01:51.365Z" | "System
"mxabx26j-860cc0e7" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-text" | "2026-12-05T11:28:27.408Z" | "2026-12-06T01:01:52.258Z" | "Text:
"mxabx3l4-c6add207" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-tickets" | "2026-12-05T11:28:29.233Z" | "2026-12-06T01:01:53.185Z" | "Tickets:
"mxabx5ev-7af9729a" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-tr-transcribe" | "2026-12-05T11:28:31.759Z" | "2026-12-06T01:01:54.049Z" | "Tr
"mxabx7wk-151318d1" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-translator" | "2026-12-05T11:28:34.829Z" | "2026-12-06T01:01:54.907Z" | "Translator:
"mxabx9cv-60e378b6" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-cloudroom" | "2026-12-05T11:28:36.701Z" | "2026-12-06T01:01:55.824Z" | "Cloudroom:
"mxabxar1-08e635f2" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-ssss" | "2026-12-05T11:28:38.506Z" | "2026-12-06T01:01:56.708Z" | "SSSS:
"request-75c96e05d27128a1b3f0080a196722fb" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-marketing" | "2026-12-05T12:45:37.255Z" | "2026-12-06T01:04:54.722Z" | "Marketing:
"mxavtdjp-34c07909" | "Orchestrator" | "cancelled" | "review-unavailable" | false | false |  | "tr-plugin-dsh" | "2026-12-05T20:45:28.088Z" | "2026-12-06T01:04:53.739Z" | "Recover
"mxb011dr-0f7a8f97" | "Orchestrator" | "cancelled" | "quota" | false | false |  | "portfolio-site" | "2026-12-05T22:43:23.829Z" | "2026-12-05T23:23:02.129Z" | "Portfolio
"request-5e3f025f2560deeb8a6675ed15acb275" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-domains" | "2026-12-05T23:23:05.129Z" | "2026-12-06T01:04:54.238Z" | "Domains:
"mxb1znxy-07230c7a" | "Orchestrator" | "cancelled" | "agent" | false | false |  | "portfolio-site" | "2026-12-05T23:38:19.157Z" | "2026-12-06T00:10:17.167Z" | "Portfolio
"mxb34krb-60d39929" | "Orchestrator" | "cancelled" | "quota" | false | false |  | "portfolio-site" | "2026-12-06T00:10:07.914Z" | "2026-12-06T00:25:24.011Z" | "Finish
"mxb3atgf-b74240f3" | "Orchestrator" | "cancelled" | "agent" | false | false |  | "portfolio-site" | "2026-12-06T00:14:58.854Z" | "2026-12-06T00:16:04.943Z" | "Portfolio
"mxb44i16-8be04605" | "Orchestrator" | "cancelled" | "not-ready" | false | false |  | "portfolio-site" | "2026-12-06T00:38:03.983Z" | "2026-12-06T00:47:00.281Z" | "Portfolio
"mxb4nnmy-24762c27" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "portfolio-site" | "2026-12-06T00:52:59.230Z" | "2026-12-06T00:54:39.877Z" | "Portfolio
"mxb4q4r5-c4dcf06c" | "Orchestrator" | "cancelled" | "cancelled" | false | false |  | "portfolio-site" | "2026-12-06T00:54:53.201Z" | "2026-12-06T01:05:22.995Z" | "Portfolio
"mxb53a8c-d0d2738f" | "Orchestrator" | "cancelled" | "agent" | false | false |  | "festech.live" | "2026-12-06T01:05:06.906Z" | "2026-12-06T01:07:31.104Z" | "Consolidate
"mxb53b4j-ca59a7fd" | "Orchestrator" | "cancelled" | "agent" | false | false |  | "github" | "2026-12-06T01:05:08.282Z" | "2026-12-06T01:07:30.669Z" | "Consolidate
"mxb53cgj-32c64377" | "Orchestrator" | "cancelled" | "agent" | false | false |  | "gro-crm" | "2026-12-06T01:05:10.058Z" | "2026-12-06T01:07:31.538Z" | "Consolidate
"mxb53duv-bdb4af4f" | "Orchestrator" | "cancelled" | "agent" | false | false |  | "hunter-graham-band" | "2026-12-06T01:05:11.614Z" | "2026-12-06T01:07:31.981Z" | "Advance
"mxb53f6c-2210b6a1" | "Orchestrator" | "cancelled" | "agent" | false | false |  | "portfolio-site" | "2026-12-06T01:05:13.185Z" | "2026-12-06T01:07:32.456Z" | "Consolidate
"mxb53g7o-d9a91016" | "Orchestrator" | "cancelled" | "agent" | false | false |  | "ssss" | "2026-12-06T01:05:14.555Z" | "2026-12-06T01:07:33.036Z" | "Consolidate
"mxb53hdt-7b77b900" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "total-recall" | "2026-12-06T01:05:16.186Z" | "2026-12-06T01:07:33.546Z" | "Consolidate
"mxb53ih5-24d8b903" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-accounting" | "2026-12-06T01:05:17.478Z" | "2026-12-06T01:07:34.035Z" | "Advance
"mxb53jl7-80299cee" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-auth" | "2026-12-06T01:05:19.181Z" | "2026-12-06T01:07:34.480Z" | "Consolidate
"mxb53ky7-88d6ef4e" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-automations" | "2026-12-06T01:05:20.655Z" | "2026-12-06T01:07:34.918Z" | "Consolidate
"mxb53m4b-7c50dc07" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-code-quality" | "2026-12-06T01:05:22.329Z" | "2026-12-06T01:07:35.351Z" | "Consolidate
"mxb53nez-516e2517" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-composable-cli" | "2026-12-06T01:05:23.944Z" | "2026-12-06T01:07:35.786Z" | "Advance
"mxb53ofr-f6a8d1bb" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-decision" | "2026-12-06T01:05:25.110Z" | "2026-12-06T01:07:36.286Z" | "Advance
"mxb53pbm-a6ef4f8b" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-dsh" | "2026-12-06T01:05:26.265Z" | "2026-12-06T01:07:36.892Z" | "Advance
"mxb53q7v-a910f630" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-embeddings" | "2026-12-06T01:05:27.408Z" | "2026-12-06T01:07:37.375Z" | "Advance
"mxb53r4o-84ae9ae0" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-git" | "2026-12-06T01:05:28.622Z" | "2026-12-06T01:07:37.855Z" | "Consolidate
"mxb53s36-2f0381d0" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-gro-crm" | "2026-12-06T01:05:29.883Z" | "2026-12-06T01:07:38.282Z" | "Advance
"mxb53t1a-14c4aa41" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-okf" | "2026-12-06T01:05:31.088Z" | "2026-12-06T01:07:38.736Z" | "Consolidate
"mxb53tyu-d1b5db13" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-openclaw" | "2026-12-06T01:05:32.258Z" | "2026-12-06T01:07:39.176Z" | "Consolidate
"mxb53uze-bef0df8b" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-openwiki" | "2026-12-06T01:05:33.649Z" | "2026-12-06T01:07:39.629Z" | "Consolidate
"mxb53w0e-0e8446d8" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-page-notes" | "2026-12-06T01:05:35.000Z" | "2026-12-06T01:07:40.178Z" | "Advance
"mxb53x6b-ea84f665" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-phone" | "2026-12-06T01:05:36.501Z" | "2026-12-06T01:07:40.806Z" | "Consolidate
"mxb53y4f-ed482da3" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-security" | "2026-12-06T01:05:37.645Z" | "2026-12-06T01:07:41.252Z" | "Consolidate
"mxb53z2j-1e712b2f" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-skill-manager" | "2026-12-06T01:05:38.901Z" | "2026-12-06T01:07:41.769Z" | "Consolidate
"mxb540g3-b627c589" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-ssss" | "2026-12-06T01:05:40.664Z" | "2026-12-06T01:07:42.177Z" | "Advance
"mxb541c4-2d128ffd" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "tr-plugin-text" | "2026-12-06T01:05:42.028Z" | "2026-12-06T01:07:42.675Z" | "Consolidate
"mxb574mq-a0ebca32" | "Orchestrator" | "cancelled" | "auth" | false | false |  | "festech.live" | "2026-12-06T01:08:06.204Z" | "2026-12-06T22:55:36.125Z" | "Consolidate
"mxb575fr-01b9a58b" | "Orchestrator" | "cancelled" | "agent" | false | false |  | "github" | "2026-12-06T01:08:07.324Z" | "2026-12-07T08:30:45.069Z" | "Consolidate
"mxb576dm-0555af18" | "Orchestrator" | "cancelled" | "landing" | false | false |  | "portfolio-site" | "2026-12-06T01:08:08.619Z" | "2026-12-07T16:21:57.231Z" | "Consolidate
"mxb577i7-ebdadfe2" | "Orchestrator" | "cancelled" | "auth" | false | false |  | "ssss" | "2026-12-06T01:08:10.288Z" | "2026-12-06T22:55:38.332Z" | "Consolidate
"mxbbubzo-32301c65" | "Orchestrator" | "completed" | <null> | false |  |  | "total-recall" | "2026-12-06T04:14:06.275Z" | "2026-12-06T04:15:45.363Z" | "Read-only
"mxbby95x-9679174e" | "Orchestrator" | "cancelled" | "auth" | false | false |  | "tr-plugin-google-accounts" | "2026-12-06T04:17:09.363Z" | "2026-12-06T22:55:40.163Z" | "GOOGLE_ACCOUNTS
"request-0d0ee309742b302b9918b5ef6f2f1287" | "Capacity" | "failed" | "goal" | false | false |  | "tr-plugin-openwiki" | "2026-12-06T04:29:45.882Z" | "2026-12-06T04:59:41.782Z" | "OpenWiki:
"mxbcidus-9b5516fa" | "Orchestrator" | "cancelled" | "lost" | false | false |  | "total-recall" | "2026-12-06T04:32:49.774Z" | "2026-12-07T16:21:57.947Z" | "RULE-DELIVERY-01,
"mxbcvrxy-7a0b50a3" | "Orchestrator" | "cancelled" | "auth" | false | false |  | "tr-plugin-skill-manager" | "2026-12-06T04:43:14.908Z" | "2026-12-06T22:55:41.608Z" | "Fix
"mxbdee9m-32871117" | "Orchestrator" | "cancelled" | "auth" | false | false |  | "tr-plugin-project-manager" | "2026-12-06T04:57:43.368Z" | "2026-12-06T22:55:42.898Z" | "Fix
"mxbe5yrp-e0883023" | "Orchestrator" | "cancelled" | "gate" | false | false |  | "tr-plugin-decision" | "2026-12-06T05:19:08.514Z" | "2026-12-07T16:21:58.627Z" | "Implement
"mxbfk0sx-8218afa8" | "Orchestrator" | "cancelled" | "auth" | false | false |  | "tr-plugin-vibebrain-remote" | "2026-12-06T05:58:03.924Z" | "2026-12-06T22:55:44.234Z" | "Improve
"mxbfyec0-9aa41aea" | "Orchestrator" | "completed" | <null> | false |  |  | "total-recall" | "2026-12-06T06:09:14.505Z" | "2026-12-06T06:19:24.199Z" | "Read-only
"mxbgun44-294e2903" | "Orchestrator" | "cancelled" | "auth" | false | false |  | "total-recall" | "2026-12-06T06:34:20.240Z" | "2026-12-06T22:55:45.696Z" | "Total
"mxbhagom-9c06479b" | "Orchestrator" | "cancelled" | "auth" | false | false |  | "total-recall" | "2026-12-06T06:46:37.217Z" | "2026-12-06T22:55:47.670Z" | "Total
"mxbhwt3s-dabea58c" | "Orchestrator" | "cancelled" | "auth" | false | false |  | "tr-plugin-project-manager" | "2026-12-06T07:03:59.782Z" | "2026-12-06T22:55:48.990Z" | "Implement
"request-e47522c02a09ddfac6f09005dcca2b0d" | "Capacity" | "failed" | "gate" | false | false |  | "tr-plugin-creative-search" | "2026-12-06T07:26:01.897Z" | "2026-12-06T07:43:12.430Z" | "Creative
"request-390b0a220c326d446389d75318965bbb" | "Capacity" | "failed" | "agent" | false | false |  | "tr-plugin-meta-harness" | "2026-12-06T07:27:48.565Z" | "2026-12-06T07:48:10.859Z" | "Metaharness:
"request-5bcec5bf9bfe5b9254f8674c17653049" | "Capacity" | "failed" | "goal" | false | false |  | "tr-plugin-vibebrain-remote" | "2026-12-06T07:28:31.235Z" | "2026-12-06T08:00:36.236Z" | "VibeBrain
"mxbj6wvv-88a67437" | "Orchestrator" | "cancelled" | "auth" | false | false |  | "total-recall" | "2026-12-06T07:39:50.800Z" | "2026-12-06T22:55:50.248Z" | "Repair
"request-c2cca16acf3ea2dc158cc675eed5649b" | "Capacity" | "cancelled" | "cancelled" | false | false |  | "tr-plugin-vibebrain-remote" | "2026-12-06T07:47:01.375Z" | "2026-12-06T08:34:22.568Z" | "VibeBrain
"request-83e59ad3ccda1c00e74d65ce54f9b850" | "Capacity" | "failed" | "gate" | false | false |  | "tr-plugin-project-manager" | "2026-12-06T07:48:09.149Z" | "2026-12-06T08:09:15.615Z" | "Project
"mxbl7ce4-5521d768" | "Orchestrator" | "cancelled" | "auth" | false | false |  | "total-recall" | "2026-12-06T08:36:11.277Z" | "2026-12-06T22:55:51.538Z" | "Total
"mxblp3re-2c29916f" | "Orchestrator" | "cancelled" | "gate" | false | false |  | "jobs-tailoring-fixture-20261206" | "2026-12-06T08:49:58.576Z" | "2026-12-07T08:30:45.935Z" | "Jobs
"mxbopaai-7f49781f" | "Orchestrator" | "cancelled" | "agent" | false | false |  | "tr-plugin-meta-harness" | "2026-12-06T10:14:05.788Z" | "2026-12-06T10:20:21.130Z" | "Metaharness:
"mxbos5ul-2f754615" | "Orchestrator" | "cancelled" | "not-ready" | false | false |  | "tr-plugin-meta-harness" | "2026-12-06T10:16:20.005Z" | "2026-12-06T10:20:21.663Z" | "Metaharness:
"mxboy0a6-44fc5ce2" | "Orchestrator" | "cancelled" | "agent" | false | false |  | "tr-plugin-meta-harness" | "2026-12-06T10:20:52.727Z" | "2026-12-06T10:23:52.671Z" | "Metaharness:
"mxbp6u6x-5f2ae435" | "Orchestrator" | "completed" | <null> | false |  |  | "tr-plugin-meta-harness" | "2026-12-06T10:27:44.752Z" | "2026-12-06T10:31:32.723Z" | "Metaharness:
"mxbpc6aw-f41175df" | "Orchestrator" | "completed" | <null> | false |  |  | "tr-plugin-meta-harness" | "2026-12-06T10:31:53.783Z" | "2026-12-06T10:34:45.573Z" | "Metaharness:
"mxbpqqnh-87136277" | "Orchestrator" | "cancelled" | "not-ready" | false | false |  | "tr-plugin-meta-harness" | "2026-12-06T10:43:13.267Z" | "2026-12-06T10:45:15.398Z" | "Metaharness:
"mxcel3e8-e395fbf0" | "Orchestrator" | "completed" | <null> | false |  |  | "tr-plugin-vibebrain-remote" | "2026-12-06T22:18:40.239Z" | "2026-12-06T22:20:00.000Z" | "VibeBrain
"mxcewzjj-dbd403b0" | "Orchestrator" | "cancelled" | "auth" | false | false |  | "total-recall" | "2026-12-06T22:27:55.376Z" | "2026-12-06T22:46:56.573Z" | "Total
"mxcfahx7-80382d94" | "Orchestrator" | "cancelled" | "goal" | false | false |  | "portfolio-site" | "2026-12-06T22:38:25.780Z" | "2026-12-07T00:00:55.557Z" | "Portfolio
"mxcflgtn-52556771" | "Orchestrator" | "cancelled" | "retained-attempt-unavailable" | false | false |  | "total-recall" | "2026-12-06T22:46:57.513Z" | "2026-12-06T22:55:52.818Z" | "Total
"mxcfshus-8657ddc5" | "Orchestrator" | "cancelled" | "execution" | false | false |  | "github" | "2026-12-06T22:52:25.555Z" | "2026-12-07T16:21:59.415Z" | "Github:
"mxcfwm9k-ddecea25" | "Capacity" | "cancelled" | "lost" | false | false |  | "festech.live" | "2026-12-06T22:55:37.803Z" | "2026-12-07T16:22:00.175Z" | "Festech.live:
"mxcfwnr1-2b0e018c" | "Orchestrator" | "completed" | <null> | false | false |  | "ssss" | "2026-12-06T22:55:39.638Z" | "2026-12-07T05:01:27.925Z" | "SSSS:
"mxcfwovy-47a22895" | "Orchestrator" | "cancelled" | "auth" | false | false |  | "tr-plugin-google-accounts" | "2026-12-06T22:55:41.097Z" | "2026-12-07T16:22:00.975Z" | "Google
"mxcfwpym-048ec03a" | "Orchestrator" | "cancelled" | "landing" | false | false |  | "tr-plugin-skill-manager" | "2026-12-06T22:55:42.476Z" | "2026-12-07T16:22:01.794Z" | "Fix
"mxcfwqy3-16b1fc3c" | "Capacity" | "failed" | "execution" | false | false |  | "tr-plugin-project-manager" | "2026-12-06T22:55:43.739Z" | "2026-12-06T22:56:55.585Z" | "Fix
"mxcfwrzs-802e8fb4" | "Orchestrator" | "cancelled" | "gate" | false | false |  | "tr-plugin-vibebrain-remote" | "2026-12-06T22:55:45.123Z" | "2026-12-07T08:30:44.277Z" | "Improve
"mxcfwt4q-1e6f778f" | "Capacity" | "cancelled" | "lost" | false | false |  | "total-recall" | "2026-12-06T22:55:46.627Z" | "2026-12-07T16:22:02.793Z" | "Total
"mxcfwuml-67860fd1" | "Orchestrator" | "cancelled" | "auth" | false | false |  | "total-recall" | "2026-12-06T22:55:48.504Z" | "2026-12-07T16:22:03.699Z" | "Total
"mxcfwvn3-d8719215" | "Orchestrator" | "cancelled" | "retained-attempt-unavailable" | false | false |  | "tr-plugin-project-manager" | "2026-12-06T22:55:49.809Z" | "2026-12-07T16:22:04.499Z" | "Implement
"mxcfwwm5-4fc9ade4" | "Orchestrator" | "cancelled" | "auth" | false | false |  | "total-recall" | "2026-12-06T22:55:51.081Z" | "2026-12-07T16:22:05.381Z" | "Repair
"mxcfwxmd-eef69bf1" | "Orchestrator" | "cancelled" | "retained-attempt-unavailable" | false | false |  | "total-recall" | "2026-12-06T22:55:52.393Z" | "2026-12-07T16:22:06.549Z" | "Total
"mxcfwyl9-fd504202" | "Orchestrator" | "cancelled" | "execution" | false | false |  | "total-recall" | "2026-12-06T22:55:53.642Z" | "2026-12-07T16:22:07.295Z" | "Total
"mxcfxqbj-fef8bf37" | "Orchestrator" | "cancelled" | "retained-attempt-check" | false | false |  | "festech.live" | "2026-12-06T22:56:29.720Z" | "2026-12-07T16:22:07.970Z" | "Consolidate
"mxci25zh-b3653271" | "Orchestrator" | "cancelled" | "goal" | false | false |  | "total-recall" | "2026-12-06T23:55:55.865Z" | "2026-12-07T16:22:08.649Z" | "Total
"mxci8mhq-51466c5f" | "Orchestrator" | "cancelled" | "retained-attempt-check" | false | false |  | "portfolio-site" | "2026-12-07T00:00:57.178Z" | "2026-12-07T16:22:09.316Z" | "Portfolio
"mxcjwtgs-7ac6ded2" | "Orchestrator" | "cancelled" | "auth" | false | false |  | "gro-crm" | "2026-12-07T00:47:45.779Z" | "2026-12-07T16:22:10.017Z" | "Advance
"mxcqngq7-1ab41f8a" | "Orchestrator" | "cancelled" | "retained-attempt-unavailable" | false | false |  | "portfolio-site" | "2026-12-07T03:56:26.517Z" | "2026-12-07T16:22:10.726Z" | "Portfolio
"mxcric5c-1c9e9fa3" | "Orchestrator" | "cancelled" | "cancelled" | false | false |  | "portfolio-site" | "2026-12-07T04:20:26.796Z" | "2026-12-07T04:22:07.937Z" | "Portfolio
"mxcsu9hb-ac082d6f" | "Orchestrator" | "completed" | <null> | false | false |  | "ssss" | "2026-12-07T04:57:42.795Z" | "2026-12-07T06:15:39.522Z" | "Consolidate
"mxcvmrb9-414112d4" | "Orchestrator" | "completed" | <null> | false | false |  | "ssss" | "2026-12-07T06:15:51.627Z" | "2026-12-07T11:24:43.302Z" | "SSSS_MASTER
"mxcybsb4-51dc0769" | "Orchestrator" | "cancelled" | "execution" | false | false |  | "tr-plugin-accounting" | "2026-12-07T07:31:18.562Z" | "2026-12-07T16:22:11.431Z" | "Complete
"mxcz3i95-58950cec" | "Orchestrator" | "cancelled" | "gate" | false | false |  | "total-recall" | "2026-12-07T07:52:51.927Z" | "2026-12-07T08:30:43.460Z" | "Total
"mxcz3vdx-d71db310" | "Orchestrator" | "cancelled" | "cancelled" | false |  |  | "tr-plugin-collab" | "2026-12-07T07:53:08.999Z" | "2026-12-07T08:13:19.974Z" | "BRAIN_SHARING
"mxcz3xej-3cd4da65" | "Orchestrator" | "cancelled" | "cancelled" | false | false |  | "tr-plugin-creative-search" | "2026-12-07T07:53:11.681Z" | "2026-12-07T16:12:38.782Z" | "Execute
"mxcz405w-f785de59" | "Orchestrator" | "cancelled" | "gate" | false | false |  | "tr-plugin-design" | "2026-12-07T07:53:15.244Z" | "2026-12-07T16:22:12.119Z" | "DESIGN_PLUGIN
"mxcz42fj-ce318152" | "Orchestrator" | "cancelled" | "gate" | false | false |  | "tr-plugin-domains" | "2026-12-07T07:53:18.313Z" | "2026-12-07T16:22:13.104Z" | "DOMAINS_AND_MAIL
"mxcz4600-b9056cd4" | "Orchestrator" | "cancelled" | "landing" | false | false |  | "tr-plugin-google-accounts" | "2026-12-07T07:53:22.995Z" | "2026-12-07T16:22:13.738Z" | "GOOGLE_ACCOUNTS
"mxcz495f-2872cb57" | "Orchestrator" | "cancelled" | "review-unavailable" | false | false |  | "tr-plugin-image-generator" | "2026-12-07T07:53:27.812Z" | "2026-12-07T16:22:14.360Z" | "IMAGE_GENERATOR_PROVIDER_ADAPTERS
"mxcz4cbl-eb1856b6" | "Orchestrator" | "cancelled" | "cancelled" | false | false |  | "tr-plugin-maps" | "2026-12-07T07:53:31.014Z" | "2026-12-07T16:12:51.931Z" | "MAPS_CARD
"mxcz4fru-dd775b92" | "Orchestrator" | "cancelled" | "retained-attempt-check" | false | false |  | "tr-plugin-marketing" | "2026-12-07T07:53:35.528Z" | "2026-12-07T16:13:01.620Z" | "MARKETING_CARD
"mxcz4ir2-779f58d9" | "Orchestrator" | "cancelled" | "gate" | false | false |  | "tr-plugin-mesh" | "2026-12-07T07:53:39.317Z" | "2026-12-07T16:13:02.260Z" | "MESH_CARD
"mxcz4m7c-840466c9" | "Orchestrator" | "cancelled" | "review-unavailable" | false | false |  | "tr-plugin-phone-companion" | "2026-12-07T07:53:43.899Z" | "2026-12-07T16:22:14.990Z" | "PHONE_COMPANION_WEB_PUSH
"mxcz4pj7-0a3a618d" | "Orchestrator" | "cancelled" | "gate" | false | false |  | "tr-plugin-plugin-manager" | "2026-12-07T07:53:47.927Z" | "2026-12-07T16:22:15.640Z" | "PLUGIN_MANAGER_QUICKSTART
"mxczady1-dd43dac8" | "Orchestrator" | "cancelled" | "gate" | false | false |  | "tr-plugin-signing" | "2026-12-07T07:58:13.071Z" | "2026-12-07T16:22:16.277Z" | "SIGNING_PLUGIN
"mxczaftc-7f16c824" | "Orchestrator" | "cancelled" | "gate" | false | false |  | "tr-plugin-stripe" | "2026-12-07T07:58:15.170Z" | "2026-12-07T16:13:02.903Z" | "STRIPE_CARD
"mxczahga-56aa916c" | "Orchestrator" | "cancelled" | "gate" | false | false |  | "tr-plugin-tickets" | "2026-12-07T07:58:17.306Z" | "2026-12-07T16:13:03.534Z" | "Audit,
"mxczaj44-d9bb76fd" | "Orchestrator" | "cancelled" | "review-unavailable" | false | false |  | "tr-plugin-tr-transcribe" | "2026-12-07T07:58:19.444Z" | "2026-12-07T16:22:16.927Z" | "TR_TRANSCRIBE_HOME
"mxczakpb-d310974a" | "Orchestrator" | "cancelled" | "gate" | false | false |  | "tr-plugin-translator" | "2026-12-07T07:58:21.519Z" | "2026-12-07T16:22:17.567Z" | "Execute
"request-8421db7140279fda18de417fe9d00fa1" | "Capacity" | "failed" | "agent" | false | false |  | "total-recall" | "2026-12-07T08:07:31.571Z" | "2026-12-07T09:53:00.807Z" | "Total
"request-b09972e8a1a6f28c376555864b3f7323" | "Capacity" | "failed" | "goal" | false | false |  | "total-recall" | "2026-12-07T08:08:03.368Z" | "2026-12-07T10:08:36.608Z" | "Total
"request-dd663093b2a64689ef8b955372ca661b" | "Capacity" | "failed" | "landing" | false | false |  | "portfolio-site" | "2026-12-07T08:10:18.467Z" | "2026-12-07T11:32:22.243Z" | "Portfolio
"request-12ac23e7f2ea82e7dd54d9c98f075bb9" | "Capacity" | "failed" | "landing" | false | false |  | "portfolio-site" | "2026-12-07T08:11:04.849Z" | "2026-12-07T11:57:59.666Z" | "Portfolio
"mxczs3ua-329c5dbf" | "Orchestrator" | "cancelled" | "execution" | false | false |  | "tr-plugin-vibebrain-remote" | "2026-12-07T08:11:59.439Z" | "2026-12-07T16:22:18.215Z" | "VibeBrain
"request-10dcc1d31e246b8ce1fb7f40eb67b36b" | "Capacity" | "failed" | "landing" | false | false |  | "portfolio-site" | "2026-12-07T08:13:56.522Z" | "2026-12-07T09:59:31.879Z" | "Portfolio
"request-63ed09cc2de622e82534ce5a7d74a71b" | "Capacity" | "failed" | "landing" | false | false |  | "portfolio-site" | "2026-12-07T08:15:59.757Z" | "2026-12-07T10:27:46.265Z" | "Portfolio
"request-5d5dbdfc57083ee7c60879bb20247846" | "Capacity" | "failed" | "landing" | false | false |  | "portfolio-site" | "2026-12-07T08:16:27.995Z" | "2026-12-07T10:51:25.149Z" | "Portfolio
"request-3c8dec97c15df23e8c97275791b200bd" | "Capacity" | "failed" | "gate" | false | false |  | "total-recall" | "2026-12-07T08:18:43.878Z" | "2026-12-07T10:45:39.233Z" | "Total
"mxd0aowk-39ce143a" | "Orchestrator" | "cancelled" | "quota" | false | false |  | "total-recall" | "2026-12-07T08:26:26.555Z" | "2026-12-07T16:22:18.897Z" | "Total
"request-29985d35fe10418ade1b621702511700" | "Capacity" | "failed" | "agent" | false | false |  | "total-recall" | "2026-12-07T08:36:32.260Z" | "2026-12-07T11:32:44.697Z" | "Total
"request-30c27d3efb2c349ebab0cadff15b70cb" | "Capacity" | "completed" | <null> | false | false |  | "total-recall" | "2026-12-07T08:38:47.153Z" | "2026-12-07T11:48:47.730Z" | "Total
"request-efd7373157dc8d1e747e0760d2512bbb" | "Capacity" | "failed" | "gate" | false | false |  | "total-recall" | "2026-12-07T08:39:16.902Z" | "2026-12-07T12:12:32.412Z" | "Total
"mxd0rvjw-505ef792" | "Orchestrator" | "cancelled" | "execution" | false | false |  | "tr-plugin-composable-cli" | "2026-12-07T08:39:48.355Z" | "2026-12-07T16:22:19.658Z" | "Composable
"request-81820df02eda590006878f35850af219" | "Capacity" | "completed" | <null> | false | false |  | "total-recall" | "2026-12-07T08:41:28.217Z" | "2026-12-07T12:21:29.954Z" | "Total
"request-f3599adcc229cdca052e0ba448f089fe" | "Capacity" | "failed" | "goal" | false | false |  | "total-recall" | "2026-12-07T10:07:43.458Z" | "2026-12-07T10:26:03.035Z" | "Total
"request-92ed4c6fe810c891a9090a0fdabfcc63" | "Capacity" | "failed" | "goal" | false | false |  | "total-recall" | "2026-12-07T10:42:32.862Z" | "2026-12-07T10:51:42.148Z" | "Total
"request-7b1628451da6bf629b0282671a5393ba" | "Capacity" | "failed" | "landing" | false | false |  | "portfolio-site" | "2026-12-07T10:43:14.183Z" | "2026-12-07T10:58:06.127Z" | "Portfolio
"request-ff80e7692603e9e39b914f079045465c" | "Capacity" | "completed" | <null> | false | false |  | "total-recall" | "2026-12-07T10:44:02.565Z" | "2026-12-07T11:08:10.146Z" | "Total
"request-3f7226bb8f6a0aa5fd3e470f9193c4f6" | "Capacity" | "failed" | "landing" | false | false |  | "portfolio-site" | "2026-12-07T10:45:15.668Z" | "2026-12-07T11:12:39.438Z" | "Portfolio
"request-346b378cc758373057c14c1e99bd0a6b" | "Capacity" | "failed" | "agent" | false | false |  | "total-recall" | "2026-12-07T10:46:01.042Z" | "2026-12-07T11:19:49.683Z" | "Total
"mxd6o1ma-3529ee8b" | "Orchestrator" | "completed" | <null> | false |  |  | "ssss" | "2026-12-07T11:24:47.770Z" | "2026-12-07T11:34:43.135Z" | "SSSS_MASTER
"mxd715aa-9193ef08" | "Orchestrator" | "completed" | <null> | false | false |  | "ssss" | "2026-12-07T11:34:58.776Z" | "2026-12-07T16:02:17.205Z" | "Audit,
"request-1c6d3f0fded72681d119c40e3faf2c3f" | "Capacity" | "failed" | "goal" | false | false |  | "gro-crm" | "2026-12-07T11:55:38.441Z" | "2026-12-07T12:10:42.518Z" | "Gro
"mxdgkyrh-aa8214f7" | "Orchestrator" | "completed" | <null> | false |  |  | "ssss" | "2026-12-07T16:02:20.008Z" | "2026-12-07T16:16:45.232Z" | "Audit,
"request-0d347d7b1395eb0ee81314fc4ad6ebec" | "Capacity" | "failed" | "landing" | false | false |  | "portfolio-site" | "2026-12-07T16:04:06.688Z" | "2026-12-07T16:42:58.487Z" | "Portfolio
"mxdh19uv-dc67eaf1" | "Orchestrator" | "cancelled" | "execution" | false | false |  | "portfolio-site" | "2026-12-07T16:15:00.894Z" | "2026-12-07T18:16:34.906Z" | "Portfolio
"mxdh1ogu-b27c26e1" | "Orchestrator" | "cancelled" | "landing" | false | false |  | "portfolio-site" | "2026-12-07T16:15:20.210Z" | "2026-12-07T16:47:34.537Z" | "Portfolio
"mxdh49xc-af717438" | "Capacity" | "cancelled" | "host-capacity" | false | false |  | "ssss" | "2026-12-07T16:17:20.821Z" | "2026-12-07T16:22:20.369Z" | "Advance
"mxdhapf5-8e1368ad" | "Orchestrator" | "cancelled" | "cancelled" | false | false | <null> | "festech.live" | "2026-12-07T16:22:20.757Z" | "2026-12-07T18:08:09.275Z" | "Consolidate
"mxdhaqe5-be4ad3bf" | "Orchestrator" | "cancelled" | "quota" | false | false | <null> | "portfolio-site" | "2026-12-07T16:22:21.965Z" | "2026-12-07T18:16:35.580Z" | "Consolidate
"mxdhpn2v-ddda6c34" | "Orchestrator" | "cancelled" | "landing" | false | false |  | "tr-plugin-meta-harness" | "2026-12-07T16:33:57.949Z" | "2026-12-07T16:48:37.313Z" | "Fix
"mxdi7lf1-12c09045" | "Orchestrator" | "cancelled" | "quota" | false | false |  | "portfolio-site" | "2026-12-07T16:47:55.186Z" | "2026-12-07T17:07:32.592Z" | "Portfolio
"mxdi8irt-e0546fa2" | "Orchestrator" | "cancelled" | "goal" | false | false |  | "tr-plugin-meta-harness" | "2026-12-07T16:48:38.419Z" | "2026-12-07T16:59:55.038Z" | "Metaharness:
"mxdia1m8-9412c3b2" | "Orchestrator" | "cancelled" | "cancelled" | false | false | <null> | "portfolio-site" | "2026-12-07T16:49:49.683Z" | "2026-12-07T18:17:58.685Z" | "Portfolio
"mxdj32nb-10bad3fc" | "Orchestrator" | "cancelled" | "auth" | false | false |  | "portfolio-site" | "2026-12-07T17:12:24.089Z" | "2026-12-07T17:12:59.412Z" | "Portfolio
"mxdk1ez8-ec294fe2" | "Orchestrator" | "cancelled" | "agent" | false | false | "2026-12-07T17:51:27.032Z" | "portfolio-site" | "2026-12-07T17:39:06.346Z" | "2026-12-07T17:42:03.161Z" | "Portfolio
"mxdl3yzb-2864fe16" | "Orchestrator" | "cancelled" | "cancelled" | false | false | <null> | "festech.live" | "2026-12-07T18:09:05.178Z" | "2026-12-07T18:17:17.192Z" | "Consolidate
"mxdl5uis-2e5d9845" | "Orchestrator" | "cancelled" | "agent" | false | false | "2026-12-07T18:16:35.803Z" | "portfolio-site" | "2026-12-07T18:10:32.918Z" | "2026-12-07T18:16:36.775Z" | "Portfolio
"mxdl5yl6-4232d061" | "Orchestrator" | "cancelled" | "agent" | false | false | "2026-12-07T18:16:36.804Z" | "portfolio-site" | "2026-12-07T18:10:38.108Z" | "2026-12-07T18:16:37.409Z" | "Portfolio
"mxdl9c6f-1ec20861" | "Orchestrator" | "cancelled" | "cancelled" | false | false | <null> | "portfolio-site" | "2026-12-07T18:14:16.621Z" | "2026-12-07T18:17:19.600Z" | "Portfolio
"mxdlpa3r-85a7c9be" | "Orchestrator" | "cancelled" | "cancelled" | false | false | <null> | "portfolio-site" | "2026-12-07T18:25:39.346Z" | "2026-12-07T19:52:02.351Z" | "Portfolio
"mxdmcgbq-45038cb8" | "Orchestrator" | "waiting" | "gate" | false |  | "2026-12-07T19:05:12.827Z" | "portfolio-site" | "2026-12-07T18:43:40.513Z" | "2026-12-07T19:00:12.841Z" | "Portfolio
"mxdmkc8v-865e1266" | "Orchestrator" | "waiting" | "gate" | false | false | "2026-12-07T19:16:36.512Z" | "portfolio-site" | "2026-12-07T18:49:48.487Z" | "2026-12-07T19:06:36.526Z" | "Portfolio
"mxdngq1r-708edf47" | "Orchestrator" | "cancelled" | "cancelled" | false | false | <null> | "portfolio-site" | "2026-12-07T19:14:59.955Z" | "2026-12-07T19:44:11.932Z" | "Portfolio
"mxdocl7y-07568d97" | "Orchestrator" | "cancelled" | "cancelled" | false |  | <null> | "portfolio-site" | "2026-12-07T19:39:46.090Z" | "2026-12-07T19:47:02.192Z" | "Update
"mxdomcsq-c52775bd" | "Orchestrator" | "cancelled" | "not-ready" | false | false | "2026-12-07T19:52:40.486Z" | "portfolio-site" | "2026-12-07T19:47:21.840Z" | "2026-12-07T19:50:00.947Z" | "Portfolio
"mxdoqu12-baae58bd" | "Orchestrator" | "waiting" | "gate" | false | false | "2026-12-07T20:47:52.046Z" | "portfolio-site" | "2026-12-07T19:50:50.671Z" | "2026-12-07T20:27:52.062Z" | "Portfolio
"mxdosls4-c9452c4c" | "Orchestrator" | "waiting" | "gate" | false | false | "2026-12-07T20:59:01.755Z" | "portfolio-site" | "2026-12-07T19:52:13.574Z" | "2026-12-07T20:49:01.770Z" | "Portfolio
"mxdotvxc-d7fa7efc" | "Orchestrator" | "cancelled" | "agent" | false | false | "2026-12-07T21:56:54.993Z" | "portfolio-site" | "2026-12-07T19:53:13.087Z" | "2026-12-07T21:33:18.210Z" | "Portfolio
"mxdpgyce-63974d45" | "Orchestrator" | "cancelled" | "agent" | false | false | "2026-12-07T21:36:59.836Z" | "portfolio-site" | "2026-12-07T20:11:09.582Z" | "2026-12-07T21:33:18.986Z" | "Portfolio
"mxdqy9ed-aef20ce0" | "Orchestrator" | "cancelled" | "agent" | false | false | "2026-12-07T22:13:03.388Z" | "tr-plugin-cloudroom" | "2026-12-07T20:52:36.470Z" | "2026-12-07T21:33:19.700Z" | "Cloudroom:
