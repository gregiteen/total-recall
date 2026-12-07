# Daemon restart loop — who SIGTERMs `com.totalrecall.daemon` every ~7 minutes

**Host:** `Gregorys-Mac-mini.local` — macOS 27.2.1 (26B131), Mac16,10.
**Scope:** strictly read-only. No signal was sent, no process or file was modified. Only this file was written.
**Method:** the `read` tool and the `grep` **tool** (shell `grep`/`rg`/`awk`/inline `python3` are blocked by the
Total Recall preflight gate). One bounded `lsof`/`ls`/`readlink` command; no sudo, no `mdfind`, no recursive `$HOME`
scan. Every claim below carries a `file:line`.

**Verdict up front:** the SIGTERM sender is **`scripts/auto-pull.sh`**, run by the launchd job
**`com.totalrecall.autopull`**. The ~7 min cadence is **deterministic, not jitter**: `StartInterval 300` +
a **~137 s** failing run. The loop only exists because auto-pull restarts the *daemon* while the health check
measures the *server*, and the server is not in the label set auto-pull restarts.

---

## 1. Who sends the SIGTERM — identified

### 1.1 The actor

`~/Library/LaunchAgents/com.totalrecall.autopull.plist`:

```
Line 10:  <string>/Users/gregoryiteen/github/total-recall/scripts/auto-pull.sh</string>
Line 23:  <key>StartInterval</key>
Line 24:  <integer>300</integer>
Line 25:  <key>RunAtLoad</key>
Line 26:  <true/>
```

`scripts/auto-pull.sh` → `restart_brain()` contains **two** SIGTERM paths, and both are inside the same function:

```
Line 160:  log "Stopping existing processes..."
Line 161:  # The daemon the server spawns is not a launchd job: kill it first or it
Line 162:  # survives the restart as an orphan running old code.
Line 163:  for pid in $(repo_pids); do kill "$pid" 2>/dev/null || true; done
Line 164:
Line 165:  if [ -n "$labels" ]; then
Line 166:    for label in $labels; do
Line 167:      log "Restarting LaunchAgent $label"
Line 168:      launchctl kickstart -k "gui/$(id -u)/$label" || log "⚠️ kickstart $label failed"
```

* **Path A — line 163.** Bare `kill` sends **SIGTERM**. `repo_pids()` (lines 104–117) is
  `pgrep -f "src/server/index.mjs|src/core/daemon-loop.mjs|src/core/dream.mjs|bin/total-recall.mjs start"`
  filtered to PIDs whose cwd is the checkout. `com.totalrecall.daemon.plist` sets
  `WorkingDirectory` = `/Users/gregoryiteen/github/total-recall` (plist line 31–32) and runs
  `…/total-recall-brain/src/core/daemon-loop.mjs` (plist line 21), so **the daemon matches `repo_pids()`**.
* **Path B — line 168.** The codebase's own measurement records that this also delivers SIGTERM:
  `src/core/server-restart.mjs:193` — *"kickstart -k delivers SIGTERM and waits (measured, launchd does not
  document it)"*.

Either way the **actor is `auto-pull.sh` under `com.totalrecall.autopull`**.

### 1.2 The proof — 7 of 7, one-to-one, sub-second to 5 s lag

| `auto-pull.log` — "Stopping existing processes..." | `daemon.log` — `SIGTERM received — shutting down gracefully` | lag |
|---|---|---|
| line 46313 `18:37:29` | line 14629 `18:37:33.793` | +4.8 s *(backup.tr kickstart runs first)* |
| line 46367 `18:44:58` | line 14842 `18:44:58.509` | +0.5 s |
| line 46393 `18:52:19` | line 15024 `18:52:19.129` | +0.1 s |
| line 46419 `18:59:49` | line 15206 `18:59:49.886` | +0.9 s |
| line 46445 `19:07:11` | line 15400 `19:07:11.303` | +0.3 s |
| line 46471 `19:14:33` | line 15592 `19:14:33.621` | +0.6 s |
| line 46497 `19:21:50` | line 15757 `19:21:50.707` | +0.7 s |

Each auto-pull restart block is exactly three lines, e.g. `auto-pull.log:46497-46499`:

```
[2026-12-07T19:21:50Z] Stopping existing processes...
[2026-12-07T19:21:50Z] Restarting LaunchAgent com.totalrecall.backup.tr
[2026-12-07T19:21:50Z] Restarting LaunchAgent com.totalrecall.daemon
```

The daemon's handler is `src/core/daemon-loop.mjs:327` `process.on('SIGTERM', () => shutdown('SIGTERM'))`,
whose first act is `logger.info({subsystem:'daemon-loop', message: `${signal} received — shutting down gracefully`})`
(`daemon-loop.mjs:288`) — the exact string in the right-hand column. **There are exactly 8 such lines in
daemon.log (grep count), and 7 of them pair with an auto-pull restart.** The 8th is the separate event in §3.

### 1.3 Candidates checked and excluded

| Candidate | Verdict |
|---|---|
| launchd `StartInterval` on the daemon | **No** — `com.totalrecall.daemon.plist` has `KeepAlive true`, `RunAtLoad true`, `ThrottleInterval 10`, and **no `StartInterval`**. launchd only *respawns* the daemon after something else kills it. |
| `daemon-control.stopDaemon()` (`src/core/daemon-control.mjs:173-174`) | **No** — it logs `Sent SIGTERM to daemon PID ${pid}.`; that string has **0 matches** in `server.log`. |
| `src/cli/uninstall.mjs`, `src/cli/relay.mjs`, `server-release.mjs` | **No** — no matching activity in the window; `uninstall` is a teardown path. |
| `src/core/server-restart.mjs` | **Not for the daemon** — it is a *server* self-restart (`process.kill(process.pid,'SIGTERM')`, line 109). See §3. |
| User `crontab` | **Not checked** — the preflight gate blocks `crontab`; `total-recall automations list --json` is the sanctioned route and was not needed for this verdict. |

---

## 2. Is the ~7 min cadence explained by `auto-pull` + jitter? Yes — deterministically

**It is `300 s` + the duration of a failing run (~137 s). No jitter is involved.**

**(a) launchd's `StartInterval` is measured from the previous run's exit.** Proof from the "Checking" lines:

| run outcome | next `Checking` | delta |
|---|---|---|
| `auto-pull.log:46316` ❌ `18:39:47` | `46337` `18:44:47` | **5 m 00 s** |
| `46500` ✅ `19:23:56` | `46501` `19:28:56` | **5 m 00 s** |
| `46515` ✅ `20:04:16` | `46517` `20:09:16` | **5 m 00 s** |
| `46517` ✅ `20:09:19` | `46519` `20:14:19` | **5 m 00 s** |

**(b) A failing run takes ~137 s**, because of the verification loop at `auto-pull.sh:184-189`:

```
184:  want="$(checkout_version)"
185:  for _ in $(seq 1 60); do
186:    got="$(running_version)"
187:    [ "$got" = "$want" ] && break
188:    sleep 2
189:  done
```

60 × 2 s = 120 s, plus `running_version()`'s own 3 probes with `sleep 5` (`auto-pull.sh:84-92`). Measured:
`18:37:29 → 18:39:47` = **138 s**; `18:44:49 → 18:47:16` = **147 s**; `19:21:50 → 19:23:56` = **126 s**.

**(c) 300 + ~137 ≈ 437 s = 7 m 17 s.** Observed intervals: 7 m 25 s, 7 m 21 s, 7 m 30 s, 7 m 22 s, 7 m 22 s, 7 m 17 s.
The arithmetic and the observation agree. **Explained — no unexplained jitter.**

### 2.1 Why the run fails every time (the actual bug)

`auto-pull.sh:273-291`:

```
273: if [ "$LOCAL" = "$REMOTE" ]; then
274:   # Up to date — but only a running server on this version counts. A previous
275:   # failed restart would otherwise never be retried.
276:   RUNNING="$(running_version)"
277:   WANT="$(checkout_version)"
278:   if [ "$RUNNING" = "$WANT" ]; then
279:     log "✅ Up to date and serving $WANT."
280:     exit 0
281:   fi
...
289:   restart_brain
```

* `running_version()` probes `http://127.0.0.1:$PORT/health` (lines 77–92) → the **server's** version.
* `checkout_version()` reads `$REPO_DIR/package.json` (lines 71–73) → the **checkout's** version.

On 2026-12-07 the checkout version was being bumped by the active development loop while the server kept serving
the old one:

```
auto-pull.log:46312  [18:37:29Z] ⚠️ Code is up to date but the server reports '3.52.22', not 3.52.23. Dependencies are current; restarting only.
auto-pull.log:46338  [18:44:49Z] ⚠️ Code is up to date but the server reports '3.52.22', not 3.52.24. Reinstalling and restarting.
auto-pull.log:46496  [19:21:50Z] ⚠️ Code is up to date but the server reports '3.52.22', not 3.52.24. Dependencies are current; restarting only.
```

**And `restart_brain()` never restarts the server.** `launch_agent_labels()` (`auto-pull.sh:121-133`) returns only
plists whose `WorkingDirectory` equals the checkout **or** whose `ProgramArguments` contain `$REPO_DIR/`:

| plist | matches? | why |
|---|---|---|
| `com.totalrecall.daemon.plist` | **yes** | `WorkingDirectory` = the checkout (plist 31–32) |
| `com.totalrecall.backup.tr.plist` | **yes** | `ProgramArguments` contains `/Users/gregoryiteen/github/total-recall/bin/total-recall.mjs` (plist 10) |
| `com.totalrecall.server.plist` | **NO** | `WorkingDirectory` = `/opt/homebrew/lib/node_modules/total-recall-brain` (plist 43–44); `ProgramArguments` = relative `src/server/index.mjs` (plist 33) — no checkout path anywhere |
| `com.totalrecall.autopull.plist` | skipped | `auto-pull.sh:126` explicitly skips itself |

Corroborated by the logs: **every** restart block lists `.backup.tr` and `.daemon` and **never** `.server`
(`auto-pull.log:46314-46315, 46368-46369, 46394-46395, 46420-46421, 46446-46447, 46472-46473, 46498-46499`).

> **The loop is self-sustaining:** auto-pull kills/restarts the process the health check does *not* measure
> (the daemon) and never restarts the process it *does* measure (the server), so `$RUNNING` can never equal
> `$WANT` while the checkout version keeps moving — and every 300 s the daemon is killed again.

The loop broke at 19:23:49 only because the **server** finally restarted itself — see §3.

---

## 3. The 2 h 47 m gap, and the 8th SIGTERM

### 3.1 The gap is a *success*, not a stall or a log roll

`auto-pull.log`:

```
46500: [2026-12-07T19:23:56Z] ✅ Brain is serving 3.52.24 on port 3000.
46501: [2026-12-07T19:28:56Z] Checking … 
46502: [2026-12-07T19:28:59Z] ✅ Up to date and serving 3.52.24.
...  (every ~5 m, all "✅ Up to date and serving 3.52.24", no "Stopping existing processes")
46563: [2026-12-07T22:04:57Z] Checking …
46564: [2026-12-07T22:04:57Z] ⏭️ Uncommitted changes to tracked files — not updating: …
```

The loop **converged at 19:23:56** and stopped restarting anything. `daemon.log` agrees: `Boot repo-sync` cycles at
18:38:12, 18:45:34, 18:52:53, 19:00:28, 19:07:45, 19:15:09, 19:22:22 — then **nothing until 22:11:41**
(`daemon.log:14653, 14852, 15033, 15216, 15412, 15602, 15766, 18342`). So: **the loop stopped. Not a log roll,
not a stall.**

The server restarted itself at 19:23:49, which is what let the check pass:

```
server.log:151780  {"timestamp":"2026-12-07T19:23:49.964Z",…,"subsystem":"server","message":"Received SIGTERM. Starting graceful shutdown..."}
server.log:151784  {"timestamp":"2026-12-07T19:23:50.414Z",…,"message":"Loaded network policy: …"}   ← respawned, now serving 3.52.24
```

### 3.2 The 22:08:47 SIGTERM is a **separate event**, and its sender is **unexplained**

`daemon.log:18325` is the 8th SIGTERM, and it has **no** auto-pull restart in front of it. Two independent
checks:
* `auto-pull.log:46563-46568` — the runs at `22:04:57`, `22:10:51` and `22:15:54` all logged
  `⏭️ Uncommitted changes to tracked files — not updating` — **no kill, no restart**.
* The **server** was signalled 1.85 s *earlier*:

```
server.log:151967  {"timestamp":"2026-12-07T22:08:45.772Z",…,"message":"Received SIGTERM. Starting graceful shutdown..."}
server.log:151970  {"timestamp":"2026-12-07T22:08:46.060Z",…,"message":"Graceful shutdown complete. Exiting."}
daemon.log:18325   {"timestamp":"2026-12-07T22:08:47.621Z","subsystem":"daemon-loop","message":"SIGTERM received — shutting down gracefully"}
```

The **server** has a documented self-restart that sends SIGTERM to *itself* —
`src/core/server-restart.mjs:97-113` (`process.kill(process.pid, 'SIGTERM')` at line 109), reached from
`src/server/routes/update.mjs:165` (post-update) and `src/server/routes/system.mjs:225` (restart route). That is a
plausible sender for the 22:08:45 server signal. **But nothing I read attributes the daemon's 22:08:47 signal.**
`daemon-control.stopDaemon()` would have logged `Sent SIGTERM to daemon PID …` and that string has 0 matches in
`server.log`.

> **Answer for the 8th event: UNEXPLAINED by the retained evidence.** The strongest statement the evidence
> supports is that both processes were signalled within 1.85 s of each other by something other than auto-pull.

Both stayed down far longer than launchd's 5 s `ThrottleInterval` (server exit `22:08:46.060` → up `22:10:55.503`;
daemon lock re-acquired `22:10:55.449`, `daemon.log:18330`). Two consistent contributors: the daemon's own shutdown
grace timer (`daemon-loop.mjs:295-301`, `SHUTDOWN_GRACE_MS` fallback that force-exits a wedged shutdown) and the
machine-wide I/O stall already documented in `crash-forensics.md` — the WindowServer watchdog fired at
**22:08:21**, 24 s before this signal.

### 3.3 The task-2 attribution is confirmed

`daemon.log:18329` — `Stale PID file found (PID: 89750 is dead). Overwriting.` at `22:10:55.442`. The fseventsd
64 %-CPU event window was `15:03:00.908 → 15:05:22.579` local = `22:03–22:05Z`, i.e. **inside the lifetime of daemon
PID 89750**. The `fseventsd_2026-12-07-150523_…cpu_resource.diag:16,72` line
`On Behalf Of: 1 sample node [89750] (1 sample originated by node [89750])` therefore names the TR daemon.
**Confirmed.**

---

## 4. Does each restart really open ~85 concurrent FSEvents watchers? — ~81, and yes

* `grep` tool count: **650** occurrences of `"Starting filesystem watcher for vault cache"` in `daemon.log`.
* **8 boot cycles** (the 8 `Boot repo-sync` lines above) → **650 / 8 = 81.25**.
* Verified directly by line ranges, three cycles counted by hand:
  `14659–14739` = **81**, `14859–14939` = **81**, `15039–15119` = **81**.
* All 81 open within seconds: cycle 1 spans `18:38:42.025 → 18:38:48.128` = **6.1 s** (`daemon.log:14659–14739`).
* First watcher of every cycle is always
  `/Users/gregoryiteen/.agent/skills/total-recall/memory-vault` (`daemon.log:14659, 14859, 15039, 15222, 18348`).
* Registry size in the same log: `"root_count": 84, "consumer_count": 71` (`daemon.log:14606`) and
  `"root_count": 84, "consumer_count": 72` (`daemon.log:13737`).
* The 81-vs-84 gap is consistent with the same report's own failure list, which names roots that no longer exist:
  `{"root":"/private/tmp/vbr-brain-a","status":"failed","error":"Registered/requested root is missing"}` and the
  same for `/private/tmp/vbr-brain-b` (`daemon.log:14606`, `results[]`).

**Confirmed: each restart opens ~81 concurrent FSEvents watchers against a registry of 84 roots.** The `80 repos`
figure is the *repo-sync* scope (`"Boot repo-sync: N new files across 80 repos"`), a different list from the
84-root watcher registry — they are adjacent numbers, not the same number.

---

## 5. The three bugs, one sentence each

**(a) Restart loop.** `auto-pull.sh` compares the *checkout's* `package.json` version against the *server's*
`/health` version (`auto-pull.sh:276-277`) but only ever restarts LaunchAgents whose plist points at the checkout
(`auto-pull.sh:121-133`), and `com.totalrecall.server.plist` points at
`/opt/homebrew/lib/node_modules/total-recall-brain` — so the comparison can never converge while the checkout
version keeps moving, and every 300 s the script SIGTERMs the daemon and burns a further ~137 s failing its own
health check, producing the ~7 m 20 s kill loop.

**(b) Watcher fan-out.** Every daemon start unconditionally opens ~81 concurrent FSEvents watchers — one per
registered vault root — and registers each with `fseventsd` (`daemon.log`, 81 lines per cycle × 8 cycles), so each
restart multiplies the filesystem-event load that `fseventsd` must serve; the daemon that did this was measured at
**64 % CPU over 142 s** with `fseventsd` attributed `On Behalf Of: … node [89750]` in
`fseventsd_2026-12-07-150523_…cpu_resource.diag`.

**(c) Redundant full repo-sync on every boot.** Every daemon boot re-walks all 80 registered repos and re-ingests
them (`"Boot repo-sync: N new files across 80 repos"`, plus the per-repo `github: +18 ingested, 9171 unchanged`
pass at `daemon.log:18341`) even when the previous boot found nothing — 5 of the 7 restart cycles on Dec 7
reported `0 new files across 80 repos` (`daemon.log:14852, 15033, 15216, 15602, 15766`), i.e. the work was pure
redundancy.

---

## 6. What this adds to `crash-forensics.md` (task-2) — no revision of that file

Task-2's H3 ("node/git workload supplies the churn") now has its missing mechanism. The chain is:

```
launchd com.totalrecall.autopull (StartInterval 300)
  └─ scripts/auto-pull.sh  (checkout version ≠ /health version → restart_brain)
       ├─ L163  kill <daemon pid>            → SIGTERM
       ├─ L168  launchctl kickstart -k .daemon / .backup.tr   (never .server)
       └─ L185-189  60 × sleep 2 = ~137 s of failing verification
            ↓  every ~7 m 20 s
       daemon exits → launchd KeepAlive respawns it in ~2 s
            ↓
       full boot: 81 FSEvents watchers + 80-repo re-walk + repo-expert regen
            ↓
       fseventsd event-log compaction (64 % CPU) → Spotlight mds/mds_stores index writes
            ↓
       APFS/NVMe saturation → WindowServer main thread blocked 40 s in
       apfs → AppleFSCompressionTypeZlib → IONVMeFamily → watchdog kill (22:08:21)
```

Note the timing coincidence worth flagging: the **loop was quiet from 19:21:50 to 22:08:47**, and the
WindowServer watchdog fired at **22:08:21** — inside that quiet window. So on Dec 7 the freeze is *not* simply
"the loop fired"; the loop is the mechanism that *replenishes* the churn over hours, while the freeze itself
needs the independent Spotlight/index write storm documented in `crash-forensics.md` §3. I am not claiming the
7-minute loop as the proximate cause of the 15:08 freeze — only as the sustained feeder of H3.

---

## 7. Evidence index (files and lines actually read)

| File | Lines read / matched |
|---|---|
| `~/Library/LaunchAgents/com.totalrecall.autopull.plist` | 1–32 (whole file) |
| `~/Library/LaunchAgents/com.totalrecall.daemon.plist` | 1–34 (whole file) |
| `~/Library/LaunchAgents/com.totalrecall.server.plist` | 1–46 (whole file) |
| `~/Library/LaunchAgents/com.totalrecall.backup.tr.plist` | 1–38 (whole file) |
| `scripts/auto-pull.sh` | 60–139, 140–209, 255–309 |
| `~/.agent/logs/auto-pull.log` | 46309–46568 (tail) + grep matches for Dec 7 |
| `~/.agent/logs/daemon.log` | 14600–14649, 18295–18354; greps: `SIGTERM received` (8), `Boot repo-sync` (8), `Starting filesystem watcher for vault cache` (650) |
| `~/.agent/logs/server.log` | greps: `2026-12-07T19:2x` (30), `2026-12-07T22:0[5-9]\|22:1[0-2]` (27), `Sent SIGTERM to daemon PID` (**0**) |
| `/opt/homebrew/lib/node_modules/total-recall-brain/src/core/daemon-loop.mjs` | 270–329 |
| `/opt/homebrew/lib/node_modules/total-recall-brain/src/core/server-restart.mjs` | 60–179 |
| `/opt/homebrew/lib/node_modules/total-recall-brain/src/core/server-service.mjs` | 95–148 |
| `/opt/homebrew/lib/node_modules/total-recall-brain/src/core/daemon-control.mjs` | grep only (15 matches, incl. L173-174) |
| `/opt/homebrew/lib/node_modules/total-recall-brain/src/**` | greps: `SIGTERM` (24), `daemon-control` (15), `launchctl\|kickstart` (63), `requestSelfRestart` (5) |
| `curl -m 5 http://127.0.0.1:3000/health` | one bounded read — reported `"daemon":"running"`, `"pid":45911` |
| `lsof -nP -iTCP:3000 -sTCP:LISTEN` | PID 45903 (`node`) holds 3000 |
| checkout vs installed version | both `3.52.24` at 22:19Z (`node -p require(...).version`) |
| `/Users/gregoryiteen/.agent/skills/total-recall/daemon.pid` | `45911` |

**Not done / limits:** `crontab -l` (blocked by the preflight gate); `spindump -i` on shutdown stalls (needs root);
no `log show` (not needed — file logs were sufficient); the daemon's 22:08:47 SIGTERM sender remains
**unexplained**; the 81-vs-84 watcher reconciliation is inferred from the report's own `failed` roots, not proven.
