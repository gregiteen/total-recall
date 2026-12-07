# What is crashing the Mac mini — investigation, 2026-12-07

**Host:** `Gregorys-Mac-mini.local` — Mac16,10 (Apple M4, 10 cores), 16 GB RAM, macOS 27.2.1 (26B131), Darwin 27.2.0.
**Investigation window:** 2026-12-07 15:11–15:21 MST (22:11–22:21Z). **Method:** read-only. No process was killed,
reniced, unloaded or restarted; no `sudo`; no NFS. Four agents worked disjoint scopes; evidence files listed in §7.

---

## 1. Short answer

**The Mac mini is not kernel-panicking — there are zero `*.panic` files.** What Greg experiences as "crashing" is
two distinct failure modes, both caused by the same thing:

**The internal APFS/NVMe volume is saturated, and everything waiting on it gets killed.**

1. **UI freeze (the Dec 7 event).** At 15:08:21 `WindowServer` was killed by the userspace watchdog after its main
   thread failed to check in for **40 seconds**. The stackshot proves it was *blocked in the storage stack*, not
   starved of CPU: **7/7 samples blocked in the kernel, 4/7 through `apfs` → `AppleFSCompressionTypeZlib` →
   `IONVMeFamily`**, all ending in `thread_block`, and the main thread used only **0.066 s of CPU** across those
   samples (`WindowServer_2026-12-07-150855_….userspace_watchdog_timeout.spin` L12, L55, L95–214).
2. **Memory-pressure kills.** **9 `JetsamEvent` reports** in the window Dec 1 → Dec 7 (escalating), plus **3 shutdown
   stalls**. `largestProcess` was `"node"` on both Dec 6 and Dec 7.

**Independent confirmation of the I/O-blocked diagnosis:** at 22:13Z total CPU demand was only **~350 % (3.5 of 10
cores)** while the 5-minute load average read **21–33**, and the Lead sampled **82.96** at 22:11Z. Load average on
macOS counts *blocked* threads, so load ≫ CPU demand is the signature of massive numbers of threads stuck in
uninterruptible I/O — exactly what the WindowServer stackshot shows.

---

## 2. The causal chain

```
Spotlight / MediaAnalysis index storm  ──┐
Total Recall daemon churn (restart loop) ─┼──► APFS/NVMe saturation ──► WindowServer main thread
node / git / Electron / OpenClaw churn  ──┘        (88 %-full volume)      blocked 40 s in APFS
                                                                                    │
                                                                        userspace watchdog kill
                                                                        ("the Mac crashed")
```

### Driver 1 — Spotlight / MediaAnalysis write storm (largest single contributor)

| Evidence | Value | Report's own limit |
|---|---|---|
| `mds_stores` writes, Dec 7 (01:08→04:07) | **34.36 GB over 10,771 s (3,189.94 KB/s)** | 397.68 KB/s → **~8×** |
| `mds_stores` writes, Dec 5 (03:27→06:49) | **34.36 GB over 12,107 s (2,838.06 KB/s)** | ~7× |
| `ANECompilerService`, Dec 6 (33 s after boot) | 2,147.50 MB over **159 s** = **13.50 MB/s** | — |
| `logd` / `fseventsd` / `mediaanalysisd` / `mds` / `coresymbolicationd` | 8.6 GB / 8.6 GB / 2.1 GB / 2.1 GB / 2.1 GB dirtied | — |

**Steady burn:** `fseventsd` 354 min CPU / 24 h + `mds_stores` 318 min + `mds` 155 min = **0.57 core, 24 h a day,
every day** (≈13.7 core-hours/day), regardless of user activity.

**Why it happens:** `mdutil -s` reports indexing **enabled** on `/`, `/System/Volumes/Data`, **`/Volumes/AI Models`**
and **`/Volumes/Logic`**, with **no `.metadata_never_index` anywhere** on the machine — so `mdworker_shared`
fans out 2–13 concurrent workers.

### Driver 2 — Total Recall daemon: a self-inflicted 7-minute restart loop

The SIGTERM sender is **`scripts/auto-pull.sh`** under launchd job `com.totalrecall.autopull` (`StartInterval 300`):

- `auto-pull.sh:163` — `for pid in $(repo_pids); do kill "$pid"; done` → bare `kill` = **SIGTERM**. `repo_pids()`
  (L104–117) pgrep-matches `src/core/daemon-loop.mjs` and keeps PIDs whose cwd is the checkout — which
  `com.totalrecall.daemon.plist` sets (`WorkingDirectory`, plist L31–32).
- `auto-pull.sh:168` — `launchctl kickstart -k`; the codebase's own measurement records this also delivers SIGTERM
  (`src/core/server-restart.mjs:193`).

**Proof — 7 of 7, one-to-one, sub-second lag** (`auto-pull.log` → `daemon.log`): `46313 18:37:29`→`14629 +4.8 s`;
`46367 18:44:58`→`14842 +0.5 s`; `46393 18:52:19`→`15024 +0.1 s`; `46419 18:59:49`→`15206 +0.9 s`;
`46445 19:07:11`→`15400 +0.3 s`; `46471 19:14:33`→`15592 +0.6 s`; `46497 19:21:50`→`15757 +0.7 s`.

**Cadence is deterministic, not jitter:** launchd measures `StartInterval` from the previous run's *exit*
(18:39:47 → 18:44:47 = 5 m 00 s), and a *failing* run takes ~137 s because `auto-pull.sh:185-189` is
`seq 1 60` × `sleep 2` plus 3 probes × 5 s. **300 + 137 ≈ 437 s = 7 m 17 s**, matching the observed 7 m 17–7 m 30 s.

**Why it never converges:** the script compares the *checkout's* version (`checkout_version()`) against the
*server's* `/health` version (`running_version()`, L276–277), but `launch_agent_labels()` (L121–133) only returns
plists whose `WorkingDirectory`/`ProgramArguments` contain the checkout path. `com.totalrecall.server.plist` points at
`/opt/homebrew/lib/node_modules/total-recall-brain` — so it is **never** restarted. The loop kills the process the
check does not measure and never restarts the one it does.

**Each restart then re-opens the floodgates** (all three verified in `daemon.log`):

- **81 concurrent FSEvents watchers**, one per registered vault root, all opened within **6.1 s** (650 watcher lines
  ÷ 8 boot cycles = 81.25; hand-verified 81 per cycle at L14659–14739, L14859–14939, L15039–15119). Registry is
  `root_count: 84`; the 3-root gap matches the report's own missing roots (`/private/tmp/vbr-brain-a|-b`).
- **A full re-walk of all 80 repos** (`"Boot repo-sync: N new files across 80 repos"`) — **5 of 7 cycles reported
  `0 new files`**, i.e. pure redundant work.
- Ownership is proven: `fseventsd_2026-12-07-150523_….cpu_resource.diag` L16/L72 says
  `On Behalf Of: 1 sample node [89750]`, and `daemon.log:18329` says `Stale PID file found (PID: 89750 is dead)` —
  so **PID 89750 was the daemon**, and the 64 %-CPU fseventsd event is attributable to it.

### Driver 3 — memory pressure (real, episodic, and fatal when it fires)

- **9 `JetsamEvent`** reports Dec 1–7; 3 in the last 3 days (Dec 5 15:35, Dec 6 16:36, Dec 7 10:13).
- Dec 6 16:36: compressor held **255,841 pages = 4.02 GB compressed** representing **6.93 GB** of source pages with
  only **~796 MB free** — 1.6 h after boot. `largestProcess: "node"`.
- Dec 7 10:13: `compressions` since boot = **307,830,458** — enormous compressor churn, each cycle costing CPU.
- **Aggravating config:** `ai.openclaw.gateway` runs **two** node processes with `--max-old-space-size=8192`
  (an 8 GB heap ceiling **each**, on a 16 GB machine). `TR daemon` peaked at 1.30 GB RSS, OpenClaw 1.28 GB,
  DSH Electron family ~1.0 GB, Chrome ~0.7 GB.

### Driver 4 — amplifiers

- **Disk 88 % full** (`/System/Volumes/Data`: 178 GB used / 26 GB avail) and **oscillating in the 88–96 % band** as
  `com.greg.mac-storage-maintenance` (`StartInterval 300`) deletes — +5.3 GB freed during the observation window
  alone. APFS write locality degrades on a nearly-full volume.
- **Three separate every-5-minute schedulers** on one box: `com.greg.mac-storage-maintenance` (300 s),
  `com.totalrecall.autopull` (300 s), and the `calendar-briefings` cron `*/5 * * * *` — which was captured spawning
  **≥9 node processes in a single firing** (including two `mesh exec portfolio-site --timeout 590`).
- **Nine always-resident `KeepAlive` agents:** `totalrecall.daemon`, `totalrecall.server`, `mesh-https/caddy`,
  `ollama.serve`, `ai.openclaw.gateway`, `postgres`, `redis`, `dsh-desktop`, `com.m4.generator`.

---

## 3. Two things that are NOT the cause (ruled out)

- **Thermal throttling / hardware** — `thermalPressureLevel: ThermalPressureLevelNominal (0)` at the 15:08 capture;
  fan 1972–2058 rpm. **Zero kernel panics** in `DiagnosticReports` or `Retired`.
- **Raw CPU starvation** — total demand was ~3.5 of 10 cores. The box is I/O- and memory-blocked, not CPU-bound.
  Load average is high because of blocked threads.

---

## 4. Separate defect found along the way (not the freeze)

**`git fsmonitor--daemon` segfaults repeatedly**, parented by the TR daemon: **20 `git-*.ips`** reports between
Dec 4 23:09 and Dec 7 11:08, all sharing `slice_uuid fb927af0-…` and all carrying
`coalitionName: "com.totalrecall.daemon"` / `responsibleProc: "node"`. Signature:
`EXC_BAD_ACCESS / SIGSEGV / KERN_INVALID_ADDRESS at 0x18`, main thread in
`cmd_fsmonitor__daemon + 2828 → _pthread_join + 620 → __ulock_wait` (dies ~6 min in). A live
`git fsmonitor--daemon run --detach --ipc-threads=8` (PID 3810) is running now. Noisy and worth fixing — but a
crash, **not** the freeze.

---

## 5. Ranked fixes (highest impact first, none applied — read-only investigation)

1. **Cut Spotlight's write storm.** Add `.metadata_never_index` to the high-churn trees (`~/github`, the 80 repo
   checkouts, and the TR vault dirs), and disable indexing on `/Volumes/AI Models` and `/Volumes/Logic` unless
   genuinely wanted. This attacks the single largest writer (34 GB/3 h, 8× the report's own limit).
2. **Stop the 7-minute daemon kill loop.** Fix `auto-pull.sh` so the version comparison and the restart target agree —
   either include `com.totalrecall.server` in `launch_agent_labels()`, or compare checkout-to-checkout. This removes
   the recurring 81-watcher + 80-repo re-walk storm. *(`auto-pull` is currently self-suppressing via
   "Uncommitted changes to tracked files — not updating", so the loop is quiet right now.)*
3. **De-fang the watcher fan-out and boot sync.** Replace the 81 per-vault FSEvents watchers with a single recursive
   watcher on the parent, and make the 80-repo `repo-sync` incremental (persisted high-water mark) instead of a full
   re-walk on every boot.
4. **Fix the memory ceiling.** Drop `--max-old-space-size=8192` on the OpenClaw gateway (two 8 GB heaps on 16 GB),
   and trim the resident set (`ollama`/`postgres`/`redis`/`caddy` all `KeepAlive`).
5. **Free disk headroom** below the 88 % band, and stagger the three 5-minute schedulers off the same phase.
6. **Fix the git fsmonitor segfault** — set `core.fsmonitor=false` for daemon-polled repos, or stop launching one
   fsmonitor daemon per repo; report upstream.

---

## 6. Recent sessions — what was in progress

**No session is running.** The newest transcript is `7fee7b5b19d7.jsonl` at **Dec 7 13:21**, ~2 h before this
investigation; `total-recall agent list` shows only 4 entries, all stale from **2026-11-07**. Live session store is
`/Users/gregoryiteen/.agent/skills/total-recall/sessions/` → `.total-recall-global/skills/…` (**3,722** sessions;
Dec 7 = 20, Dec 6 = 45, Dec 5 = 231, Dec 4 = 666). **The load is not explained by live agent turns.**

**Stuck / needs attention:**

- Job **`mxb53hdt-7b77b900`** held for host capacity with *stale* reason text — the tracker shows it was terminally
  cancelled (`canRetry:false`) on Dec 6. `TOTAL_RECALL_LAUNCH_PLAN`: **183/378 tasks open**, `verified:false`.
- **4,287 pending queue files** (3,325 lesson-review + 741 skill-gap + 217 lesson-fix, **0 `.done`**) while
  `daemon.log` repeats `"Queue empty — sleeping 10000ms"` every 10 s. Oldest item: **Jul 10**.
- **`CLI_FIRST_LESSON_COMMANDS` is the single `blocked` project**, and its stub audit fails the machine-wide
  `check-audit.mjs docs/projects` — which also blocks **`WIFI_PLUGIN`** (idle since Dec 4).
- **Harness starvation:** `codex` exhausted until **Dec 12**, `claude` needs auth, `agy` at **94 %** of its 5 h
  window — the 6-harness failover chain is effectively single-harness.
- **Worktree reaping risk:** the 14:23 sweep ran `"apply":true` but returned `"ok":false`, freed ~0 bytes, and
  `.worktrees/` is now empty — while **22 branches** hold verified-but-unlanded work (`f41b933c` LESSON-SLA-01,
  `8b55d99f` CLI-CURATOR-01, `b20b6518` CLI-CHANGE-SYNC-01). Any *uncommitted* portion of that work has no checkout.
- **Repo dirty: 6 files.** Five uncommitted tracked files are what currently block `auto-pull`:
  `.agent/skills/code-quality/config.json`, `scaffold/.agent/skills/total-recall/plugins/openwiki/cli.mjs`,
  `scaffold/.agent/skills/total-recall/plugins/openwiki/src/jobs.mjs`, `scripts/scaffold-plugins.json`,
  `src/core/lesson-models.mjs`.
- 5 operator decisions left unanswered across transcripts.

---

## 7. Evidence files and open questions

| File | Author | Content |
|---|---|---|
| `crash-forensics.md` (346 lines) | crash-forensics | Timeline, verbatim cause strings, ranked hypotheses H1–H7, file:line index |
| `daemon-restart-loop.md` (337 lines) | crash-forensics | SIGTERM sender identified, deterministic cadence, the three bugs |
| `sessions-findings.md` (430 lines) | session-archaeologist | Session inventory, stuck work, controller state |
| `live-attribution.md` (376 lines) | resource-accountant | Ranked process attribution, Spotlight/disk state, launchd inventory |

**Explicitly unresolved — do not treat as settled:**

1. **The 8th SIGTERM (22:08:47) is unexplained.** `auto-pull` ran at 22:04:57 and 22:10:51 and did **not** restart
   anything. The *server* was signalled 1.85 s earlier (`server.log:151967`) and has a self-restart path
   (`server-restart.mjs:109`); nothing read attributes the daemon's signal. Both stayed down ~2 m 09 s.
2. **The loop was quiet 19:21:50 → 22:08:47, and the watchdog fired at 22:08:21 *inside* that quiet window.** So the
   7-minute loop is the **sustained feeder of the churn over hours, not the proximate trigger** of the 15:08 freeze;
   the freeze itself needs the independent Spotlight/index write storm.
3. **The 34 GB of index writes are not attributed to a specific source tree** — micro-stackshots attribute *samples*,
   not *I/O bytes*. Settling this needs `sudo spindump -i`, `fs_usage`, or `powermetrics --show-process-io`.
4. `crontab -l` was blocked by the preflight gate, so cron entries beyond `calendar-briefings` were not enumerated.

## 8. Defects filed

`total-recall flag` → `lesson-fix-83f52a14f3315d1f` (daemon resource storm),
`lesson-fix-645130ebc76df548` (preflight receipt clobbering across concurrent teammates),
`lesson-fix-23fb0b2d4fabcb69` (git fsmonitor segfault).
