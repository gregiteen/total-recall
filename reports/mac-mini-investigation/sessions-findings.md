# Session / WIP archaeology — `Gregorys-Mac-mini.local`

**Task:** `task-1` — Session/WIP archaeology: enumerate recent sessions and in-flight work
**Owner:** `session-archaeologist` (teammate)
**Investigation window:** 2026-12-07 15:13:18 – 15:20 local (America/Denver, UTC−7) = 2026-12-07T22:13Z – 22:20Z
**Method:** read-only. `ps`, `ls`, shallow `find -maxdepth 1`, `read` tool, `cat`, Total Recall CLI. No kills, no restarts, no writes outside this file. No `sudo`, no NFS, no `mdfind`, no recursive `$HOME` search, no `top` loops.

**Machine state during the window (evidence):**
```
$ date -u +"%Y-%m-%dT%H:%M:%SZ"   → 2026-12-07T22:13:18Z
$ uptime  (15:13)  → up 1 day, 13 mins, 1 user, load averages: 24.62 33.40 20.35
$ uptime  (15:16)  → up 1 day, 16 mins, 1 user, load averages: 7.05 20.45 17.63
```
The Lead's sample was `load 82.96/42.20/21.68`. Load fell from ~83 → 24.6 → 7.05 within ~3 minutes. **The extreme transient had largely passed by the time this investigation ran**; the load that remains is dominated by system daemons (see §6), not by the session/agent work enumerated here.

---

## 0. Two session stores exist — the repo-local one is NOT the live one (correction to the task brief)

| Store | Path | Sessions | Newest mtime | Notes |
|---|---|---|---|---|
| **Global (live)** | `/Users/gregoryiteen/.agent/skills/total-recall/sessions/` → symlink target `/Users/gregoryiteen/github/.total-recall-global/skills/total-recall/sessions/` | **3722** | `7fee7b5b19d7.jsonl` **Dec 7 13:21** | This is the store the running daemon uses (`daemon.pid` = 45911 lives here) |
| Repo-scoped | `/Users/gregoryiteen/github/total-recall/.agent/skills/total-recall/sessions/` | **1921** | `30a497f284f8.jsonl` Dec 7 11:08 | Project-brain scope only |

Evidence for the symlink/ownership:
```
$ ls -ld /Users/gregoryiteen/.agent/skills
lrwxr-xr-x@ 1 gregoryiteen staff 54 Nov  5 16:32 /Users/gregoryiteen/.agent/skills -> /Users/gregoryiteen/github/.total-recall-global/skills
$ cat /Users/gregoryiteen/.agent/skills/total-recall/daemon.pid   → 45911   (mtime Dec 7 15:10)
$ cat /Users/gregoryiteen/.agent/skills/total-recall/server.pid   → 45903
$ ps -p 45911 -o pid,command
45911 /opt/homebrew/bin/node /opt/homebrew/lib/node_modules/total-recall-brain/src/core/daemon-loop.mjs
```
The repo-local skill dir also has an **empty `logs/`** (`total 0`, Nov 10) and **no `state/`**; the live logs/state are in the global store (§5).

---

## 1. Session inventory — most recent first

### 1.1 Live global store: sessions written per day (shallow `find -maxdepth 1`)
```
2026-12-07:  20
2026-12-06:  45
2026-12-05: 231
2026-12-04: 666
2026-12-03:  14
(total store: 3722 files)
```
Repo-scoped store, same method: `2026-12-07: 1`, `2026-12-06: 18`, `2026-12-05: 5`, `2026-12-04: 16`, `2026-12-03: 19`.

### 1.2 Newest live sessions with terminal state

All newest transcripts are `"source":"antigravity"` unless noted. State is taken from the **last record in the file** (verbatim tail quoted).

| # | File (`.agent/skills/total-recall/sessions/`) | mtime (local) | Last record `ts` (UTC) | State | Verbatim last content (excerpt) |
|---|---|---|---|---|---|
| 1 | `7fee7b5b19d7.jsonl` | Dec 7 13:21 | 2026-12-07T20:21:59.253Z | **Awaiting operator decision** | *(assistant)* "…The bug is that `dsh` still has tools exposed during `internalReasoning` (`maxTurns: 1`)… Want me to flag `tr-plugin-meta-harness` to disable `dsh` tools on 1-turn `internalReasoning` calls?" → *(user)* "I THNK SO IDK WHAT DO YOU THINK" |
| 2 | `6d0a277b6b5f.jsonl` | Dec 7 13:16 | 2026-12-07T20:16Z | Completed (report) | "…Metaharness OpenRouter binding → `dsh` bound to `OPENROUTER_API_KEY` + `deepseek/deepseek-v4.1-flash` (`{"ok":true}`)…document-review-worker.mjs updated… (`32/32` tests passed) and verified live during cloud activation." |
| 3 | `e91aa1754700.jsonl` | Dec 7 11:49 | ~2026-12-07T18:49Z | Completed (report) | "…queue pruned **`530 → 51`** (`queueDepthWarning: false`)…42 `tr-plugin-*` repos + `iiiii-holdco`, `the-workshop-collective`, `iiiii-automation` pushed; dead `dev.cloudroom.preview` LaunchAgent removed…" |
| 4 | `4102ed1ec14f.jsonl` | Dec 7 11:44 | ~2026-12-07T18:44Z | **Stalled — worker paused at final step, job `held`** | "The worker ran inside an isolated sandbox and couldn't run host-level **`npm publish`**, **install into `~/.agent/skills/total-recall/plugins/meta-harness`**, or live `quota` verification… The job is currently `held` (`mxdlpa3r-85a7c9be`). Want me to **land `19bef1c1` onto `main`**…?" |
| 5 | `adddd8051d1d.jsonl` | Dec 7 11:33 | ~2026-12-07T18:33Z | Completed (portfolio report) | "…`mx9f7oa9-71a107bb` \| Waiting (`load-per-core-limit`)… **`portfolio-site`** — `PORTFOLIO_SITE_MASTER` (plus 28 other `Ready` projects across 14 of the repos…)" |
| 6 | `761a0abec6b1.jsonl` | Dec 7 11:20 | ~2026-12-07T18:20Z | Completed | "…**VibeBrain Remote 503:** Restarted local Total Recall server (`200 OK`). Plugin Homes rule: Cancelled all legacy `*_CARD` jobs…" |
| 7 | `8d1e1bbe9e84.jsonl` | Dec 7 11:19 | 2026-12-07T18:19:36.153Z | Completed | "All changes landed on `main` (`15ca11cf…`), verified across Mac mini gates, deployed to `/opt/portfolio-site-20261207`, old release retired, stale branch deleted, and full report sent to the parent agent." |
| 8 | `4e8c90af392f.jsonl` | Dec 7 11:18 | ~2026-12-07T18:18Z | Completed (quiesce report) | "**Waiting/queued Metaharness jobs:** `0` (`mxdldjig-f42f6577` / `mxdia1m8-9412c3b2` exited with `SIGTERM` and did not re-queue). **Project Manager (`reconcile`):** **OFF**. **Background reasoning (`agy`):** **Disabled**." |
| 9 | `da4e8d893ac5.jsonl` | Dec 7 11:15 | ~2026-12-07T18:15Z | Awaiting operator decision | "…tell me if you want me to temporarily raise `maxLoadPerCore` or kick off a fresh check **once Spotlight drops**." (jobs `mxdl5uis-2e5d9845`, `mxdl5yl6-4232d061`) |
| 10 | `851f97f8ac87.jsonl` | Dec 7 10:54 | 2026-12-07T17:54:31.265Z | **Mid-flight, transcript ends** | *(only record)* "Saving the 8 CAIS drafts and patching the 4 application records in the background; waiting for completion before verifying." |
| 11 | `144f6c2ce443.jsonl` | Dec 7 10:54 | 2026-12-07T17:54:31.262Z | **Mid-flight, transcript ends** | "Uploading all 10 tailored documents and patching the 5 FAR.AI applications in the live JSN vault now; waiting for the background upload task to complete before verifying." |
| 12 | `3fd05f9f475a.jsonl` | Dec 7 10:53 | 2026-12-07T17:53:16.588Z | Completed | "Completed diagnosis, fix, testing, commit/push (`42c1280e`), live cloud remediation, and verification; full report sent to parent agent `42b628e7-…`." |
| 13 | `8562f25b0b79.jsonl` | Dec 7 10:39 | 2026-12-07T17:39:19.206Z | Completed | "Committed `3f15873` fixing `--settings` in `readAgyUsage()`… **Completed the bootstrap deadlock fix, verified `0.5.62` live on Gemini**…" |
| 14 | `40ac59cd35f5.jsonl` | Dec 7 10:13 | 2026-12-07T17:12:35.435Z | **Failed (harness auth)** — `source":"claude-code"`, `cwd":"/Users/gregoryiteen/github/portfolio-site"` | "Your organization has disabled Claude subscription access for Claude Code · Use an Anthropic API key instead, or ask your admin to enable access" |
| 15 | `befb0bfb6909.jsonl` | Dec 7 10:00 | ~2026-12-07T17:00Z | Awaiting operator decision | "…1. …land them cleanly, then submit one sandbox-clean `orchestrate` job… **or** 2. Submit one sandbox-clean `orchestrate` job…?" |

### 1.3 No session is *running* now
- Newest live-session mtime is **Dec 7 13:21**, i.e. 1h 55m before the window. No transcript has been written since.
- The newest repo-scoped session (`30a497f284f8.jsonl`, mtime Dec 7 11:08) has as its **last record** `"ts":"2026-12-06T10:46:35.899Z","outcome":"succeeded"` — i.e. an older finalized Codex turn; its mtime is later than its content.
- `total-recall agent list` shows **no running agents** — only 4 stale entries, all from **2026-11-07**, one month old:
```
│ agent-pi-bf96779b-1ee2 │ pi │ 51078  │ completed │ 2026-11-07 22:12:36 │
│ agent-pi-4379704c-69a1 │ pi │ 364323 │ completed │ 2026-11-07 22:07:13 │
│ agent-pi-05644808-7ce9 │ pi │ 6098   │ completed │ 2026-11-07 22:07:12 │
│ agent-pi-f54743b5-3ea1 │ pi │ 21246  │ stopped   │ 2026-11-07 22:07:11 │
```
**Inference (not proven):** the absence of running sessions plus the agent registry staleness indicates the *agent* side is idle; the load is not explained by live agent turns. Do not read "completed" in this registry as current work — the PIDs are a month stale.

---

## 2. Controllers — what the daemon/server/PM actually report

### 2.1 Total Recall daemon — RUNNING, PID 45911 (restarted 15:10:48)
```
$ total-recall daemon status
{"daemon":{"status":"running","pid":45911,"entry":"/opt/homebrew/lib/node_modules/total-recall-brain/src/core/daemon-loop.mjs",
 "expected_entry":"…/daemon-loop.mjs","source":"local-pid"}}
  🟢 Daemon is managed by launchd
    "Label" = "com.totalrecall.daemon";
    "StandardOutPath" = "/Users/gregoryiteen/.agent/logs/daemon.log";
    "OnDemand" = false;  "LastExitStatus" = 0;  "PID" = 45911;
    "ProgramArguments" = ( "/opt/homebrew/bin/node"; "…/daemon-loop.mjs"; );
```
```
$ pgrep -fl daemon-loop   → 45911 …/daemon-loop.mjs        (exactly ONE instance)
$ pgrep -fl "server/index.mjs" → 45903 …/src/server/index.mjs
$ ps -p 58518   → (empty — the PID in ~/.agent/logs/daemon.pid is DEAD)
```
> ⚠ **Stale PID file:** `/Users/gregoryiteen/.agent/logs/daemon.pid` contains `58518`, which is not running. The authoritative lockfile `/Users/gregoryiteen/.agent/skills/total-recall/daemon.pid` (mtime 15:10) contains `45911`, matching reality. Two pid files disagree; only the latter is current. `total-recall status` also reports `Daemon Status: ⚠️ unknown (mesh-self-unverified)` even though `daemon status` says running — a status disagreement inside TR itself.

Daemon lifecycle from `/Users/gregoryiteen/.agent/logs/daemon.log` (timestamps are UTC; local = UTC−7):
```
18325: 22:08:47.621Z  daemon-loop  "SIGTERM received — shutting down gracefully"
18328: 22:08:50.681Z  secrets-sync "Failed to sync granted secrets","error":"Native SSSS worker timed out"
18329: 22:10:55.442Z  daemon-loop  "Stale PID file found (PID: 89750 is dead). Overwriting."
18330: 22:10:55.449Z  daemon-loop  "PID lockfile acquired: /Users/gregoryiteen/.agent/skills/total-recall/daemon.pid (PID: 45911)"
18332: 22:10:55.495Z  vault-watcher "Watching …/memory-vault for external Obsidian edits"
18334: 22:10:56.178Z  source-watcher "Watching 4 source targets in /Users/gregoryiteen/github/total-recall for repo-expert auto-regen"
18335: 22:11:36.733Z  daemon-loop  "Boot ingest: 0 new sessions"
18342: 22:11:41.289Z  daemon-loop  "Boot repo-sync: 35 new files across 80 repos"
18344: 22:11:44.991Z  daemon-loop  "Starting as FOLLOWER (leader: cloud.mesh.ultrachat.app)"
18348-18428: 22:12:16.683Z → 22:12:22.745Z  "Starting filesystem watcher for vault cache" × 81 vaultDirs
18429: 22:12:24.217Z  daemon-loop  "Queue hygiene cancelled 1/1 tasks ({"expired":1}); 5 pending"
```
**81 vault-cache filesystem watchers are created on every daemon boot** (log lines 18348–18428, one line per `vaultDir`, e.g. `/Users/gregoryiteen/github/total-recall/.agent/skills/total-recall/memory-vault`, `/Users/gregoryiteen/github/deepseek-harness/…`, 7 global brains, `~/.agent/skills/total-recall/memory-vault`). **Fact (measured): 81 watcher registrations.** *Inference:* 81 recursive FSEvents watchers over 80 repos is a plausible contributor to `fseventsd`/Spotlight churn — but this file does **not** prove causation; `fseventsd` CPU during my window was only 0.4 % (`ps`, 15:16). Task-2/task-3 own that causal claim.
- The daemon was SIGTERM'd at **22:08:47.621Z**, 8 seconds before the WindowServer watchdog timeout recorded at 15:08:55 local. **Temporal correlation only — no causation asserted.** The new PID (45911) acquired the lock at 22:10:55Z.
- Also logged: `secrets-sync "Failed to sync granted secrets" "Leader returned 500 for NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY"` (22:05:38Z) and `"Native SSSS worker timed out"` (22:08:50Z).

### 2.2 Brain server — RUNNING, PID 45903
```
$ total-recall status
  Brain Server: 🟢 Online (4m uptime)      Dashboard UI: http://localhost:3000/dashboard
  Daemon Status: ⚠️ unknown (mesh-self-unverified)     Local daemon: running
  Local INSTR.: 4366 bytes, sha=aea5e0d0bca5…   Remote INSTR.: … same sha …   In sync: yes
  Connected clients: Cursor ⚠️ stale · DeepSeek Harness (dsh) [enforced] · Grok Build ⚠️ stale ·
                     Muse Code ⚠️ stale · Pi [enforced (unverified live)] · Hermes ⚠️ stale ·
                     Claude Code ⚠️ stale · Codex ⚠️ stale · Antigravity ⚠️ stale
```

### 2.3 Project Manager — machine-wide: 354 projects, **36 jobs waiting**
```
$ total-recall project-manager status
80 repositories, 354 projects. 20 complete, 29 ready, 34 waiting for job result,
203 needs verification, 22 needs scope, 41 run canceled, 2 on hold, 2 duplicate project, 1 invalid project folder.
36 jobs waiting.
```
A large share of the "needs verification" rows are `festech.live/*` projects filed as completed but lacking verification evidence. **This is bookkeeping backlog, not live CPU work** — but it means `project-manager run` has a very large queue to reconcile.

### 2.4 Harnesses — the reason dispatched work cannot progress
```
$ total-recall harness list
claude:   needs_auth; "Your organization has disabled Claude subscription access for Claude Code…"
codex:    exhausted; out of quota until 2026-12-12T00:26:59.000Z
agy:      ready; Gemini 94% 5h / 1% weekly remaining; Claude+GPT 90% 5h / 45% weekly
cursor:   not_installed;   dsh/grok/muse/pi/hermes/ollama/openclaw/aider/goose/openhands/cline: blocked
```
(Brief: "Harnesses (1/14 authed)".) `codex` is out of quota until **Dec 12**; `claude` needs auth. The `LESSON-SLA-01` 6-harness failover chain (`codex, agy, dsh, hermes, pi, claude` — Launch Plan tracker line 45) is therefore reduced to essentially **`agy` only**, and `agy` is at 94 % of its 5-hour window. **Evidence, not inference:** the two facts are (i) the failover chain content, (ii) `harness list` output above. The consequence (lesson-fix work cannot drain) is a supported inference.

### 2.5 Launchd automations and plugin tasks
From `total-recall brief`: `automations: launchd com.totalrecall.autopull, launchd com.totalrecall.backup.tr, launchd com.totalrecall.daemon`.
Recurring plugin tasks visible in `daemon.log` (per-minute slots): `code-quality:fleet-watch --notify --json`, `system-monitor:sample`, `operator-alerts:telegram-replies --json`, `operator-alerts:responder-reconcile --json`, `meta-harness:usage-drain`, `automations:run binding-99c811deb126f8102108`.
`~/.agent/logs/`: `auto-pull.log` 6.2 MB + `auto-pull.launchd.log` 6.1 MB (both mtime Dec 7 15:10), `daemon.log` 14.7 MB, `live-backup-pull.log`, `brain-backup.log` (Dec 7 14:15). `total-recall automations` was **denied by the preflight gate** (see §8) so no first-party automations listing could be obtained.

---

## 3. Trackers flagged in-progress by `total-recall brief`

`brief` (15:14:23 local): `Trackers in progress: CLI_FIRST_LESSON_COMMANDS, TOTAL_RECALL_LAUNCH_PLAN, WIFI_PLUGIN`

### 3.1 `TOTAL_RECALL_LAUNCH_PLAN` — the big one; 183 open tasks, 1 job stuck on capacity
- **Active tracker:** `/Users/gregoryiteen/github/total-recall/docs/projects/in-progress/TOTAL_RECALL_LAUNCH_PLAN/TOTAL_RECALL_LAUNCH_PLAN_PROJECT_TRACKER.md` — **489,391 bytes, 1509 lines, mtime Dec 7 05:20 local**
- Sibling docs all rewritten **Dec 7 04:59 local**: `_ARCHITECTURE.md` 118,947 B · `_AUDIT.md` 259,340 B · `_DEVELOPMENT_PLAN.md` 118,299 B · `_PRD.md` 111,063 B · `evidence/` (152 entries, Dec 6 01:10)
- Archived predecessor (Completed, 12/12 gates): `docs/projects/archived/TOTAL_RECALL_LAUNCH_PLAN/…` — line 58 points at the in-progress successor as "the single active execution queue".
```
$ total-recall project-manager status --repo total-recall --project TOTAL_RECALL_LAUNCH_PLAN --json
"state":"running","statusLabel":"Waiting for job result",
"reason":"Job mxb53hdt-7b77b900 is held for host capacity (managed-job-limit).
          It will retry automatically when capacity is available."
"tasks":{"total":378,"done":195,"pending":183,
         "next":"Inspect and reproduce the cold native Codex hook denial before source edits."}
"verified":false
"job":{"id":"mxb53hdt-7b77b900","state":"waiting","reason":"… held for host capacity (managed-job-limit) …"}
```
- **STUCK, and provably so:** job `mxb53hdt-7b77b900` is "held for host capacity" and waits for `maxLoadPerCore` headroom that this machine has not had. Two independent sources show this same job was *already* reported as terminally cancelled on **2026-12-06** — Launch Plan tracker lines 1480 and 1491 / WIFI tracker line 128: *"its exact Metaharness receipt reported terminal cancellation, finish at 01:07:33.546Z, and `canRetry:false`"*. PM still surfaces the stale "will retry automatically" text on 2026-12-07. The `PM-TR-01` fix for exactly this stale-retry-text defect was implemented but **remains in an unlanded owner checkout** (WIFI tracker line 1484: "Project Manager PM-TR-01 tracker entry"; branch work is still local).
- Open work at the head of the tracker: `COLD-ACK-01` (3 unchecked items, lines 53–55): reproduce cold Codex hook denial, fix generated startup ordering, prove regression.
- Task counts by section (first ~55 lines): `CLI-CURATOR-01`, `LESSON-ALERTS-01`, `REACTIVE-HOLDS-01`, `CLI-CHANGE-SYNC-01`, `LESSON-SLA-01` are all `[x]`; `COLD-ACK-01` is entirely open.
- **Action Log shows sustained Metaharness worker activity through 2026-12-07T12:18Z (05:18 local)**, then nothing. Roughly **10 hours of silence before the freeze.** Sample entries: `1469` (Dec 6 05:20Z): *"Nine checks passed… Vitest passed 4,294 tests across 468 files… GitHub main still resolves to `0023b35e…` and npm returns E404 for 3.52.23. Publication and live rollout remain pending."*; `1492` (Dec 6 08:52Z): *"The documented `--ack --json` invocation exited 1 with `ok:false`, `receipt:null`, `capsule:null`, and the exact fresh-session refusal."*
- Multiple entries record **host overload stopping tests**, e.g. `1485`: *"Full gate … passed the first eight checks and stopped Vitest for host overload, exit 2"*; `1477`: *"The Mac mini status was saturated (`loadPerCore: 1.516`)"*; `1500`: *"`test` was stopped by host-load overload (2.82/core) rather than a test failure"*.

### 3.2 `WIFI_PLUGIN` — stalled since **Dec 4**, blocked on three external conditions
- Tracker: `docs/projects/in-progress/WIFI_PLUGIN/WIFI_PLUGIN_PROJECT_TRACKER.md` (39,871 B, 147 lines, **mtime Dec 4 01:15 local**); `_AUDIT.md` 21,631 B (Dec 4 01:14); `_DEVELOPMENT_PLAN.md` (Dec 4 01:14); `_PRD.md` (Dec 4 01:12); `_ARCHITECTURE.md` (Dec 4 01:13).
- **5 unchecked acceptance items** (lines 32, 34, 42, 43, 52, 64, 65, 66 — phases 2–5), including: *"Verify safe execution and credential handling… The OS connect adapters still put passphrases in child argv"*; *"Verify fail-closed Linux target handling… A controlled nonexistent target returned success"*; *"Verify `--node` and `fleet` against the Mesh owner contract… A structured application failure counted as a healthy node"*.
- Last Action Log entry: `2026-12-04T08:12:00Z` — **3 days of silence.**
- Recorded blockers (verbatim, tracker lines 128/139/146): job `mx8pd4x0-9e6243d8` reported `needs-attention` with **`auth_audit_busy`** from Decision; *"The checked recovery path offers no rearm for `auth_audit_busy`"*; live dashboard verification blocked by **HTTP 403 `config:read` required**; `total-recall code-quality run --tier full` exited 3 behind a **machine-wide gate lock** held by another worktree (PIDs 90327, 97329, 25986 at different times).
- Current PM state: `"ready":1`, `jobCounts":{"running":0,"waiting":0}` → **no job attached; the project is idle, not running.**

### 3.3 `CLI_FIRST_LESSON_COMMANDS` — BLOCKED, tiny, and it breaks the audit checker
- Tracker: `docs/projects/in-progress/CLI_FIRST_LESSON_COMMANDS/CLI_FIRST_LESSON_COMMANDS_PROJECT_TRACKER.md` — **1,520 bytes, 9 lines, mtime Dec 1 23:49**; the four sibling docs are 227–310 B stubs.
- Last Action Log line: `2026-12-02T06:49:35Z` (Dec 1 23:49 local) — **5 days of silence.**
- PM state: `"blocked":1` and `statusCounts: canceled:1` → **`CLI_FIRST_LESSON_COMMANDS` is the single `blocked` project.**
- **It is a cross-project blocker:** WIFI tracker line 114 records `check-audit.mjs docs/projects` exiting 1 *"because of the existing incomplete `CLI_FIRST_LESSON_COMMANDS` audit"*, and line 143 repeats it. Its `AUDIT.md` is a stub, so the machine-wide audit checker cannot pass while this project is open.

---

## 4. The brief's process list → what is actually running (verbatim argv)

Requested: `ps -p <pid> -o pid,ppid,lstart,etime,%cpu,rss,command`

### 4.1 PIDs from the brief that NO LONGER EXIST
```
$ ps -p 7010,47028 -o pid,ppid,lstart,etime,%cpu,rss,command
  PID  PPID STARTED                      ELAPSED  %CPU    RSS COMMAND
(no rows)
```
Both were sampled at 22:13:18Z and again at 22:13:25Z — **both gone**. The brief's 7010 description ("node, elapsed ~12m, spawning 47028 node at ~90% CPU") was already stale when this investigation began. *Inference (labelled):* PID 47028 sits in the same PID range as `mdworker_shared` **47024**, which `ps` shows started ~15:10 — consistent with 47028 being a short-lived member of the same ~15:10 spawn burst, but this is **not** proven.

### 4.2 Every remaining briefed PID: full argv

| PID | PPID | Start (local) | RSS | %CPU seen | Verbatim command (truncated to entrypoint) |
|---|---|---|---|---|---|
| 45911 | 1 | 15:10:48 | 447 MB → 1.33 GB (range over 6 min) | 0 → **51.4** | `/opt/homebrew/bin/node /opt/homebrew/lib/node_modules/total-recall-brain/src/core/daemon-loop.mjs` |
| 45903 | 1 | 15:10:48 | 118–128 MB | 0.5 → 8.2 | `/opt/homebrew/bin/node src/server/index.mjs` |
| 45901 | 1 | 15:10:48 | 18–39 MB | 0.0 | `…/.openclaw/tools/node-v24.22.1/bin/node --max-old-space-size=8192 …/openclaw-launcher.mjs gateway --port 18789` |
| 45947 | 45901 | 15:10:49 | 765 MB → 1.28 GB | 0.3 | `…/.openclaw/tools/node-v24.22.1/bin/node --max-old-space-size=8192 …/openclaw/dist/index.js gateway --port 18789` |
| 45942 | 45912 | 15:10:48 | 19 MB | 0.0 | `/Applications/Ollama.app/Contents/MacOS/Ollama hidden` |
| 46018 | 45942 | 15:10:50 | 24–33 MB | 0.0 | `/Applications/Ollama.app/Contents/Resources/ollama serve` |
| 46338 | 46018 | 15:11:04 | 238–243 MB | 0.3 | `…/llama-server --model /Users/gregoryiteen/.ollama/models/blobs/sha256-970aa74c0a90ef7482477cf803618e776e173c007bf957f635f1015bfcfef0e6 --port 49170 --host 127.0.0.1 --no-webui --offline -c 2048 -np 1 --log-verbosity 4 … --flash-attn auto --embedding -b 2048` |
| 45917 | 1 | 15:10:48 | 4.7 MB | 0.0 | `/opt/homebrew/opt/postgresql@17/bin/postgres -D /opt/homebrew/var/postgresql@17` |
| 45518 | 1 | 15:10:40 | 108–126 MB | 0.6–1.2 | `…/Harness Dev.app/Contents/MacOS/Electron --inspect=127.0.0.1:9229 --remote-debugging-port=9222 --user-data-dir=…/electron-user-data …` |
| 45765 | 45518 | 15:10:43 | 270–290 MB | **16.0** | `…/Harness Dev.app/…/Electron Helper (Renderer) --type=renderer …` |
| 45776 | 45518 | 15:10:43 | 179–223 MB | 6.6–8.1 | `…/Harness Dev.app/Contents/MacOS/Electron --expose-internals --inspect=127.0.0.1:9230 …/dsh-desktop-host/lib/index.js …` |
| 45823 | 45518 | 15:10:45 | 239 MB | 0.7 | `…/Electron Helper (Renderer) --type=renderer …` |
| 45698 | 45518 | — | 56 MB | **9.2** | `…/Electron Helper --type=gpu-process …` |
| 45546 | 1 | 15:10:40 | 168–217 MB | 0.8 | `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` |
| 45943 | 45546 | 15:10:48 | 77–101 MB | 1.3–2.0 | `…/Google Chrome Helper (Aperitif Renderer).app/… --type=renderer --metrics-client-id=…` |

### 4.3 Mapping to in-flight work (evidence → workstream)

| Workstream | Consuming process(es) | Evidence |
|---|---|---|
| **Total Recall daemon** (lesson queue, 81 vault watchers, repo-sync over 80 repos, plugin tasks) | 45911 (launchd `com.totalrecall.daemon`) | `daemon status` PID 45911; `daemon.log` 18330/18342/18348-18428 |
| **Total Recall brain server / dashboard** | 45903 (launchd; `server.pid`=45903) | `total-recall status` "Brain Server: 🟢 Online (4m uptime)"; ps argv `src/server/index.mjs` |
| **metaharness / lesson-review backlog draining** | inside 45911 (no separate PID) | `daemon.log` plugin-tasks `meta-harness:usage-drain`, `code-quality:fleet-watch`, `system-monitor:sample` |
| **DSH desktop app (this very session + the Lead/peer agents)** | 45518 + 45765 + 45776 + 45823 + 45698 | argv shows `Harness Dev`, `--remote-debugging-port=9222`, `dsh-desktop-host/lib/index.js` |
| **OpenClaw gateway** | 45901 → 45947 (`--max-old-space-size=8192`) | argv `…/openclaw/dist/index.js gateway --port 18789` |
| **Ollama local models / embeddings** | 45942 → 46018 → 46338 (`--embedding`) | argv `ollama serve`, `llama-server … --embedding` |
| **Postgres (TR/Gro data)** | 45917 | argv `postgres -D /opt/homebrew/var/postgresql@17` |
| **Browser automation surface** | 45546 + 45943 (`Aperitif`) | argv `Google Chrome … Helper (Aperitif Renderer)` |
| **NOT running** | — | PIDs 7010, 47028 absent; `agent list` all Nov 7; **no `claude`/`codex` agent process is alive** (matching `harness list`: claude needs_auth, codex exhausted) |

**Note the burst:** Electron 45518, Chrome 45546, daemon 45911, server 45903, OpenClaw 45901, Ollama 45942 and Postgres 45917 **all start within 15:10:40–15:11:04** — a coordinated restart of the user GUI/agent stack seconds after the daemon was SIGTERM'd (22:08:47Z) and ~2 minutes after the WindowServer watchdog timeout (15:08:55). All are `PPID 1` (launchd) or children of a PID-1 parent, i.e. relaunched by launchd, not started by a user shell.

---

## 5. The backlog that is NOT draining (this is the "stuck" core)

### 5.1 Live global queue: **4,287 pending files, 0 completed markers**
`/Users/gregoryiteen/.agent/skills/total-recall/scheduler/queue/` (mtime Dec 7 15:12):
```
total 4287 files
  3325  lesson-review-*
   741  skill-gap-*
   217  lesson-fix-*
     2  task-custom-*
     1  rule-concise-*
     1  onboarding-interview.md
     1  archive/            (directory)
$ find scheduler/queue -maxdepth 1 -type f -name "*.done" | wc -l   →  0
$ cat scheduler/queue-protocol.json → {"protocol":1,"pid":45911,"pidFileMtime":1796681455449.2883}
```
Repo-scoped queue for comparison: **701** files (571 `lesson-review`, 86 `skill-gap`, 42 `lesson-fix`), `archive/` 109, `.ssss-locks/` empty.

`memory-inbox/pending/`: **425** files (global), 427 (repo-scoped), newest **Dec 7 01:17**.
`lesson-reviews/`: **6,397** entries (global; repo-scoped 850), of which **2,028 `.done`** → ~4,369 without a `.done` companion. Newest entries: `174e45b8c436.json` = `{"turns":0,"queuedThrough":0,"counter":3}` (Dec 7 11:07) — a session that produced **zero** turns.

`total-recall task list` (repo-scoped queue) prints a long pending list, all `p40 kind=maintenance exec=skill-manager`, e.g.
```
[pending] p40 skill-gap-08356dd438558654
      kind=maintenance exec=skill-manager caps=vault:read
      Agent struggled with topic "Metaharness improvement handoff" during a conversation.
[...]  and  p1 onboarding-interview  kind=custom exec=onboarding
```
Oldest pending items: `task-custom-1473a885e1.md` (**Jul 10 17:04**), `onboarding-interview.md` (**May 25 2026**), `lesson-review-9aa0401965eb-*.md` (Dec 3 14:06).

### 5.2 The daemon is idle while 4,287 items sit pending
`daemon.log`, steady state since boot — repeats every 10 s, e.g. 22:12:24 → 22:13:22:
```
{"subsystem":"scheduler","message":"Initialized with 0 explicit tasks from queue."}
{"subsystem":"daemon-loop","message":"Queue empty — sleeping 10000ms"}
```
Before the restart it said `"Initialized with 1 explicit tasks from queue."` and still `"Queue empty — sleeping 10000ms"`.
**Measured facts:** 4,287 pending queue files exist and the daemon logs "Queue empty" every 10 s. **Do not over-claim the mechanism** — "5 pending" in the hygiene line vs 4,287 files on disk vs "0 explicit tasks" selected by the scheduler are three different counts from three different layers; the reconciliation is unresolved here and worth a follow-up.
- Cross-check from a session transcript (`e91aa1754700`, mtime Dec 7 11:49): *"queue pruned **`530 → 51`** (`queueDepthWarning: false`)"*. If that referred to this queue, 51 → 4,287 in ~3.5 h is a large regrowth; **the scopes may differ and this is unresolved.**
- `scheduler/last-cache-prune.json` → `{"at":1796663518642,"freed_bytes":0}` (a prune ran and freed nothing).

### 5.3 Operator decision points left hanging (from transcripts)
- `7fee7b5b19d7` (13:21): asks whether to flag `tr-plugin-meta-harness` to disable `dsh` tools on 1-turn `internalReasoning`; user replied "I THNK SO IDK WHAT DO YOU THINK" — **no decision recorded**.
- `4102ed1ec14f` (11:44): worker paused at final step, job **`held` (`mxdlpa3r-85a7c9be`)**, needs host-level `npm publish`/plugin install; asks to land `19bef1c1`.
- `befb0bfb6909` (10:00): two-option question about landing three commits + `closeout.mjs`.
- `da4e8d893ac5` (11:15): asks whether to raise `maxLoadPerCore` "once Spotlight drops".
- `851f97f8ac87` + `144f6c2ce443` (10:54): "waiting for completion before verifying" — JSN vault / FAR.AI application uploads; **transcripts end there** (unverified, unidentified outcome).

---

## 6. Who is eating the machine right now (single `ps -Ao … -r` snapshot, 15:16)

```
  PID  PPID     ELAPSED  %CPU    RSS COMMAND
45624     1       05:12 116.6 207664 /System/Library/PrivateFrameworks/MediaAnalysis.framework/…/mediaanalysisd
46545     1       04:34  97.8  89216 /System/Library/…/ANECompilerService.xpc/Contents/MacOS/ANECompilerService
38373     1       07:13  40.4  44176 /System/Library/PrivateFrameworks/SkyLight.framework/Resources/WindowServer -daemon
45765 45518       05:11  16.0 270592 …/Harness Dev.app/…/Electron Helper (Renderer)
45698 45518       05:12   9.2  56352 …/Harness Dev.app/…/Electron Helper --type=gpu-process
45776 45518       05:11   6.6 223792 …/Harness Dev.app/…/Electron --expose-internals --inspect=127.0.0.1:9230 …/dsh-desktop-host/lib/index.js
45779 45546       05:11   3.5  50352 …/Google Chrome Helper (Aperitif)
45943 45546       05:06   2.0  77488 …/Google Chrome Helper (Aperitif Renderer)
  290     1  01-00:14:55   1.6   7520 /Library/Application Support/Presonus/universalcontrol/ucdaemon
  158     1  01-00:14:56   1.6  14576 /usr/libexec/dasd
47024     1       04:01   0.9  16592 …/Metadata.framework/…/mdworker_shared -s mdworker -c MDSImporterWorker
46742     1       04:13   0.7  17824 /System/Library/Frameworks/CoreSpotlight.framework/spotlightknowledged
  109     1  01-00:14:56   0.4   6912 …/FSEvents.framework/…/Support/fseventsd
45947 45901       05:05   0.3 765024 …/openclaw/dist/index.js gateway --port 18789
46338 46018       04:50   0.3 240016 …/llama-server --model …sha256-970aa74c… --embedding
```
**System-managed (Apple) at the top:** `mediaanalysisd` 116.6 %, `ANECompilerService` 97.8 %, `WindowServer` 40.4 %, `mdworker_shared`, `spotlightknowledged`, `fseventsd`, `dasd`.
**User/agent-managed:** DSH Electron renderer/GPU (16 % + 9.2 % + 6.6 %), Chrome helpers (~5.5 % combined), OpenClaw gateway (765 MB–1.28 GB RSS), Ollama `llama-server` (240 MB), TR daemon (447 MB–1.33 GB RSS) and server (128 MB).
- **Timing evidence:** every system consumer at the top (`mediaanalysisd` 5:12, `ANECompilerService` 4:34, `WindowServer` 7:13, `mdworker_shared` 4:01, `spotlightknowledged` 4:13) started within ~3 minutes of the 15:08:55 freeze — i.e. this is a **post-freeze re-index/re-analysis burst**, not steady-state indexing. *(Fact: the elapsed times. Inference: the burst is a restart consequence.)*
- **RSS note:** `daemon-loop` (45911) was seen at **1,331,648 KB ≈ 1.30 GB** at 15:13 and **1,332,512 KB** at 15:13:25, later 446,576 KB / 466,816 KB. On a 16 GB machine, a >1.3 GB daemon plus a 1.28 GB OpenClaw gateway plus 0.8–1.3 GB of Electron is a large resident footprint.
- **Disk:** `df -h` → `/System/Volumes/Data` **179Gi used of 228Gi (88 %), 25Gi avail**; `/` 13Gi/228Gi (35 %). Not full, but the data volume is 88 % used.

---

## 7. Repo dirty state and unmerged work

Measured (Total Recall `brief`, two independent runs):
```
15:14:23 → "Repo: main  dirty files: 6  last: 67fcae25 chore(release): bump total-recall-brain to 3.52.24
            (3.52.23 staged on npm) (4 hours ago)  ahead 0/behind 0 (last fetch)"
15:16:11 → brief --json: "repo": {"branch":"main","dirty":6,
            "last_commit":"67fcae25 chore(release): bump total-recall-brain to 3.52.24 …"}
```
⚠ **The task brief said 5 dirty files; the measured count is 6.** The extra entry is plausibly the untracked investigation output directory — `reports/` and `reports/mac-mini-investigation/` were created at **Dec 7 15:13** (`ls -la` mtimes) and hold `live-attribution.md` (93 KB, 15:16) plus (later) this file. **Labelled inference** — the file *names* could not be retrieved (see §8), so this is a hypothesis, not evidence.

**Unmerged branches (exact names, from `.git/refs/heads/`):** `find .git/refs/heads -maxdepth 2 -type f | wc -l` → **23 total, 22 excluding `main`**. The brief reports **28 branches or worktrees** across this repo "and 1 more repository", so the remainder is in a second registered repo.

`meta-harness/*` branches, newest first (file mtime):
```
Dec  7 10:17  route-mxdidgmg-8ad47325-1-agy
Dec  7 06:33  route-mxdb95ty-c953e4db-1-agy
Dec  7 05:05  dispatch-762ba4a3-a388-4afe-b433-b6da217b51ce
Dec  7 03:41  dispatch-7db58326-c773-4949-b13d-9c3d0c5ae5f1
Dec  7 03:37  dispatch-8aab4866-e2c5-461c-8344-cf463a111264
Dec  7 03:24  dispatch-3240aa20-c410-472d-b4e0-1bb7750a0d56
Dec  7 03:02  dispatch-33bf1912-f4b3-47db-9cbc-8b44faf40f46
Dec  7 01:30  route-mxcy5t6x-a4d765b1-1-agy
Dec  7 00:47  route-mxcyx0ry-499f39d8-1-agy
Dec  6 23:16  route-mxcvnop5-0954eb04-1-agy
Dec  6 22:11  route-mxctbi0e-77ce48f1-1-agy
Dec  5 23:46  dispatch-0f0c5aa7-305c-4fe4-848a-8b75c23aa33e
Dec  5 22:21  route-mxbckyu7-5709fa9b-1-codex
Dec  4 21:27  route-mx9wo6iu-3326ff64-1-claude
Dec  4 16:42  route-mx9lnozi-d8f827ad-1-codex
codex/:    Dec 6 15:43 rule-delivery-next-harnesses, rule-delivery-maintenance-pilot,
           Dec 6 15:42 rule-delivery-harnesses, rule-delivery-dsh, prompt-recall-context,
           Dec 6 01:16 core-same-session-release-hold
rescue/:   Dec 6 15:42 codex-core-release-publication-total-recall-20261206
```
**Mid-flight, not abandoned — evidenced:** Launch Plan tracker lines 1493–1509 show these branches hold *verified* work that was deliberately left uncommitted/unlanded ("Work remains uncommitted in the isolated checkout for Metaharness landing"; "the harness owns committing and landing"). Concretely: `f41b933c` (LESSON-SLA-01 + stale lesson-review expiry) on `route-mxcy5t6x…`/`route-mxcyx0ry…`; `8b55d99f` (CLI-CURATOR-01) on `dispatch-762ba4a3…`; `b20b6518` (CLI-CHANGE-SYNC-01) on `dispatch-33bf1912…`; `59aa2b22` cherry-picked on `route-mxcy5t6x…`. The AI-CHANGE/PM-TR-01 work lives in **separate owner checkouts** (`tr-plugin-project-manager`, `tr-plugin-meta-harness`, `tr-plugin-composable-cli`), not here.

**Worktrees have already been reaped — the "28" is branches, not live worktrees:**
- `.git/worktrees/` **does not exist** in this repo (`ls: .git/worktrees/: No such file or directory`).
- A machine-wide sweep ran at **2026-12-07T21:23:33.453Z (14:23 local)**, 53 min before this investigation: `/Users/gregoryiteen/.agent/skills/total-recall/logs/git-worktree-sweep.json` (14,536 B):
```json
{ "ok": false, "host": "Gregorys-Mac-mini.local", "observedAt": "2026-12-07T21:23:33.453Z",
  "apply": true, "idleHours": 6,
  "freeBeforeBytes": 22976761856, "freeAfterBytes": 22976512000,
  "worktreeRoot": "/Users/gregoryiteen/github/.worktrees",
  "repositories": [ … 80 entries …, all "worktrees": [] ],
  "errors": [ {"path":"/private/tmp/vbr-brain-a","error":"Registered path does not exist"},
              {"path":"/private/tmp/vbr-brain-b","error":"Registered path does not exist"} ],
  "alert": null }
```
- `/Users/gregoryiteen/github/.worktrees/` now contains only an **empty** `tr-plugin-meta-harness/` dir (mtime Dec 7 14:38).
- **Observed:** the sweep **reaped 0 bytes** (`freeBeforeBytes` ≈ `freeAfterBytes`) and returned `ok:false`; every repo listed zero worktrees. Combined with the empty `.worktrees` root, the isolated Metaharness worktrees that the Action Log says held uncommitted verified work are **no longer present as worktrees** — the verified commits survive only as the branches listed above. **This is the single most important abandonment risk found:** work that the tracker calls "verified but not landed" now has no checkout, so any *uncommitted* portion of it is unaccounted for. `{"ok":false}` + `apply:true` deserves a follow-up.

---

## 8. Uncertainty, limitations, and things I could NOT evidence

1. **Dirty-file names are unavailable.** `git status` and `total-recall git …` were **denied by the Total Recall preflight gate**:
```
$ total-recall git status --short
TR-PREFLIGHT gate: the git skill holds 2 rules this session has not received.
  `total-recall git` commands stay denied until it has. Run this on its own…
```
   I ran `total-recall context --skill git` **unpiped, alone, exactly as instructed** (three times, once immediately before re-acking) and re-ran `tr-preflight --ack` for this task; the gate **still denied**, and its capsule kept listing "git 2 … not in this capsule". Root cause found: **`tr-preflight --check --json` reports a receipt for a *different* task** —
```
$ total-recall tr-preflight --check --json
{"ok":true,"problems":[],"root":"/Users/gregoryiteen/github/total-recall",
 "task":"live attribution of machine load","ageMs":43672,"fix":null}
```
   `"live attribution of machine load"` is **teammate `task-3`'s** subject, and all teammates share one harness session id (`DSH_SESSION_ID=a9775e3d-b2d5-4671-be7e-ffb5223889d3`, from `env`). Several agents acknowledging in the same directory clobber each other's receipt, so the per-plugin skill rules I load are not the ones the gate reads. Same denial hit `total-recall meta-harness status` and `total-recall automations`. **Consequence:** no git plugin data (dirty file names, `git unmerged --json`, per-branch merge state) and no meta-harness/automations listings in this report; the equivalents above come from `brief`/`brief --json`, `project-manager status`, `.git/refs`, and the daemon log. **This is a real defect worth flagging** — a shared session id makes concurrent teammates unable to satisfy the gate.
2. **`awk`/`grep`-style commands are blocked by the same gate** (confirmed: `awk` denied with *"this command searches text the way `grep` does"*). All counting above used `ls | wc -l`, `find -maxdepth 1`, `cut | sort | uniq -c`, or the `read` tool.
3. **PID 7010 / 47028 identity is unresolved** — they were already gone. Do not attribute them.
4. **Session "state" is not a stored field.** There is no session registry with running/stalled/failed; state was derived from the **last record** in each transcript. A transcript that ends mid-sentence may have continued in a *different* file (e.g. `851f97f8ac87`/`144f6c2ce443` may be child fragments), so "stalled" for those two is **provisional**.
5. **Queue arithmetic is inconsistent and unexplained** (4,287 files on disk / "5 pending" in hygiene / "0 explicit tasks" selected / "pruned 530 → 51" in a transcript). Reported as-is; not reconciled.
6. **No causation asserted** between the enumerated WIP and the freeze. The only hard links found are temporal: the daemon was SIGTERM'd at 22:08:47Z, 8 s before the WindowServer watchdog timeout; the GUI/agent stack relaunched 15:10:40–15:11:04; system indexers started 15:08–15:11. Whether TR/agent WIP *caused* the freeze, or merely coexisted with it, is for task-2/task-3.
7. **`reports/mac-mini-investigation/live-attribution.md`** (93 KB, mtime 15:16) is teammate `task-3`'s file, being written concurrently. It was **not** read or modified here.

---

## 9. Bottom line — what was in progress, what looks stuck

**In progress / recently active (evidence):**
- `TOTAL_RECALL_LAUNCH_PLAN`: 1509-line tracker, 5 feature epics verified in the Action Log up to **2026-12-07T12:18Z**, **183/378 tasks still open**, sibling docs rewritten Dec 7 04:59.
- 22 unlanded `meta-harness/*` + `codex/*` + `rescue/*` branches holding *verified* work (LESSON-SLA-01 `f41b933c`, CLI-CURATOR-01 `8b55d99f`, CLI-CHANGE-SYNC-01 `b20b6518`, PM-TR-01 in an owner checkout).
- Non-TR operator work at 10:54–13:21: JSN vault / FAR.AI / CAIS application uploads, `portfolio-site` release deploy to `/opt/portfolio-site-20261207`, `tr-plugin-meta-harness` `dsh`/OpenRouter fixes.

**Stuck (evidence):**
- Job **`mxb53hdt-7b77b900`** held for host capacity, with `reason` text that was already stale on 2026-12-06 (`canRetry:false` terminal cancellation never reconciled) → Launch Plan project cannot advance.
- **4,287 pending queue files** (3,325 lesson-review + 741 skill-gap + 217 lesson-fix) while the daemon logs `"Queue empty — sleeping 10000ms"` every 10 s; oldest item from **Jul 10**, one from **May 25**.
- **`CLI_FIRST_LESSON_COMMANDS` is `blocked`** and its stub audit **fails the machine-wide `check-audit.mjs docs/projects`**, blocking WIFI_PLUGIN's gate too.
- **`WIFI_PLUGIN` idle since Dec 4** (3 days), no job attached, 5 acceptance items open, blocked on `auth_audit_busy`, HTTP 403 `config:read`, and a machine-wide code-quality lock.
- **Harness starvation:** `codex` out of quota until **Dec 12**, `claude` needs auth, `agy` at 94 % of its 5 h window; the 6-harness failover chain is effectively single-harness.
- **5 operator decisions/approvals left unanswered** across transcripts (including one where the only reply was "I THNK SO IDK WHAT DO YOU THINK").
- **Worktree reaping risk:** the 14:23 sweep ran `apply:true`, returned `ok:false`, freed 0 bytes, and left no worktrees while the tracker says verified work was uncommitted in them.

**Resource attribution of the enumerated WIP (evidence-based, ranked):**
1. `mediaanalysisd` 116.6 % and `ANECompilerService` 97.8 % — **system-managed**, started 15:08–15:11 (post-freeze burst).
2. `WindowServer` 40.4 % — system-managed, started 15:08.
3. DSH Electron stack (45518/45765/45776/45698/45823) ≈ 32 % combined, ~1.0 GB RSS — **this investigation's own harness**.
4. TR daemon 45911 — 0–51 % CPU (bursty, 10 s loop) but **up to 1.30 GB RSS** and 81 vault FS watchers; plus boot repo-sync across 80 repos.
5. OpenClaw gateway 45947 — 765 MB–1.28 GB RSS, ~0 % CPU.
6. Chrome (45546/45943/45779) ≈ 6 % combined; Ollama `llama-server` 240 MB ≈ 0.3 %; Postgres ≈ 0 %.
