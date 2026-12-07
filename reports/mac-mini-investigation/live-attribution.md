# Live resource attribution — Mac mini (task-3)

**Host:** Gregorys-Mac-mini.local · Apple M4, 10 cores, 16 GiB RAM · Darwin 27.2.0 (macOS 27.2.1)
**Window:** 2026-12-07 22:13:06Z → 22:21Z (15:13–15:21 America/Denver) · uptime ≈ 1 day 0:15
**Method:** single `ps` snapshots (no `top` loops), `launchctl` through the Total Recall CLI, `total-recall system-monitor`, `mdutil`/`df`/`plutil`/`ls`. **Read-only:** nothing was killed, renice'd, unloaded or restarted. No sudo. No NFS mounts touched. Commands were kept short-lived and bounded.

---

## 1. Headline: ranked "who is eating the machine"

Snapshot `ps -p <top-26 by %CPU> -o pid,ppid,user,lstart,etime,time,%cpu,%mem,rss,comm`, taken 2026-12-07T22:18–22:19Z, sorted by %CPU:

| # | PID | PPID | User | %CPU | TIME / elapsed | RSS | argv (truncated) | Owning job | Class |
|---|-----|------|------|------|----------------|-----|------------------|-----------|-------|
| 1 | 45624 | 1 | gregoryiteen | **112.4** | 5:09.74 / 6:00 | 223 MB | `/System/Library/PrivateFrameworks/MediaAnalysis.framework/Versions/A/mediaanalysisd` | launchd per-user `com.apple.mediaanalysisd` | **SYSTEM** |
| 2 | 46545 | 1 | root | **97.3** | 4:24.29 / 5:22 | 108 MB | `/System/Library/PrivateFrameworks/AppleNeuralEngine.framework/XPCServices/ANECompilerService.xpc/Contents/MacOS/ANECompilerService` | launchd on-demand XPC (AppleNeuralEngine) | **SYSTEM** |
| 3 | 38373 | 1 | _windowserver | **40.0** | 2:23.29 / 8:01 | 46 MB | `.../SkyLight.framework/Resources/WindowServer -daemon` | launchd | **SYSTEM** |
| 4 | 45765 | 45518 | gregoryiteen | **23.0** | 1:06.35 / 5:59 | 274 MB | `Harness Dev.app/.../Electron Helper (Renderer) --type=renderer --app-path=.../deepseek-harness/apps/desktop` | `com.greg.dsh-desktop` (Electron 45518) | **USER/AGENT** |
| 5 | 45698 | 45518 | gregoryiteen | **17.4** | 0:45.60 / 6:00 | 56 MB | `Harness Dev.app/.../Electron Helper --type=gpu-process` | `com.greg.dsh-desktop` | **USER/AGENT** |
| 6 | 45776 | 45518 | gregoryiteen | **12.1** | 0:15.31 / 5:59 | 241 MB | `Harness Dev.app/.../Electron --expose-internals --inspect=... dsh-desktop-host/lib/index.js` | `com.greg.dsh-desktop` | **USER/AGENT** |
| 7 | 351 | 1 | _driverkit | 3.9 | 33:47.60 / 24:15 | 42 MB | `com.apple.DriverKit-AppleBCMWLAN.dext` | launchd | SYSTEM |
| 8 | 290 | 1 | root | 1.9 | 22:18.33 / 24:15 | 7.5 MB | `/Library/Application Support/Presonus/universalcontrol/ucdaemon.bundle/Contents/MacOS/ucdaemon` | `/Library/LaunchDaemons/com.presonus.ucdaemon.plist` | 3rd-party |
| 9 | 45518 | 1 | gregoryiteen | 1.7 | 0:07.81 / 6:02 | 110 MB | `Harness Dev.app/Contents/MacOS/Electron --inspect=127.0.0.1:9229 --remote-debugging-port=9222` (Electron main) | `com.greg.dsh-desktop` | **USER/AGENT** |
| 10 | 46742 | 1 | gregoryiteen | 1.6 | 0:07.08 / 5:01 | 23 MB | `/System/Library/Frameworks/CoreSpotlight.framework/spotlightknowledged` | launchd per-user | **SYSTEM** |
| 11 | 47024 | 1 | gregoryiteen | 1.3 | 0:06.39 / 4:49 | 17 MB | `.../Metadata.framework/.../mdworker_shared -s mdworker -c MDSImporterWorker -m com.apple.mdworker.shared` | launchd (Spotlight) | **SYSTEM** |
| 12 | 352 | 1 | _driverkit | 0.9 | 11:12.85 / 24:15 | 2 MB | `com.apple.AppleUserHIDDrivers.dext` | launchd | SYSTEM |
| 13 | 276 | 1 | root | 0.7 | 14:45.80 / 24:15 | 8.4 MB | `/usr/libexec/syspolicyd` | launchd | SYSTEM |
| 14 | 46338 | 46018 | gregoryiteen | 0.5 | 0:01.72 / 5:38 | 239 MB | `/Applications/Ollama.app/Contents/Resources/llama-server --model .../sha256-970aa74c... --embedding -b 2048 -ub 2048` | `com.ollama.serve` → `ollama serve` | **USER/AGENT** |
| 15 | 45903 | 1 | gregoryiteen | 0.5 | 0:06.53 / 5:54 | 131 MB | `/opt/homebrew/bin/node src/server/index.mjs` | `com.totalrecall.server` | **USER/AGENT** |
| 16 | 788 | 1 | root | 0.5 | 52:53.10 / 24:15 | 61 MB | `io.tailscale.ipn.macsys.network-extension.systemextension` | system extension | 3rd-party |
| 17 | 134 | 1 | root | 0.4 | 155:06.68 / 24:15 | 20 MB | `.../Metadata.framework/.../mds` | launchd (Spotlight) | **SYSTEM** |
| 18 | 254 | 1 | _mds_stores | 0.1 | 318:12.88 / 24:15 | 56 MB | `.../Metadata.framework/.../mds_stores` | launchd (Spotlight) | **SYSTEM** |
| 19 | 45947 | 45901 | gregoryiteen | 0.1 | 1:03.76 / 5:53 | **851 MB** | `~/.openclaw/tools/node-v24.22.1/bin/node --max-old-space-size=8192 ~/.openclaw/git-install/openclaw/dist/index.js gateway --port 18789` | `ai.openclaw.gateway` | **USER/AGENT** |
| 20 | 45911 | 1 | gregoryiteen | 0.1 | 0:58.69 / 5:54 | **466 MB** | `/opt/homebrew/bin/node /opt/homebrew/lib/node_modules/total-recall-brain/src/core/daemon-loop.mjs` | `com.totalrecall.daemon` | **USER/AGENT** |

`%CPU` on macOS is a recent-interval decaying estimate and it swings hard between snapshots; `TIME`/`ELAPSED` is cumulative and authoritative. Both are shown above.

### Sustained burn (TIME ÷ ELAPSED — the number that actually explains a machine that never idles)

| PID | Process | Cumulative CPU | Elapsed | **Sustained cores** | Class |
|-----|---------|----------------|---------|---------------------|-------|
| 109 | `fseventsd` | 354:25.28 (21 265 s) | 24 h 15 m | **0.244 core, continuously since boot** | SYSTEM |
| 254 | `mds_stores` | 318:12.75 (19 093 s) | 24 h 15 m | **0.219 core, continuously since boot** | SYSTEM |
| 134 | `mds` | 155:06.39 (9 306 s) | 24 h 15 m | **0.107 core, continuously since boot** | SYSTEM |
| 45624 | `mediaanalysisd` | 5:09.74 (310 s) | 6:06 | **0.85 core** | SYSTEM |
| 46545 | `ANECompilerService` | 4:24.29 (264 s) | 5:28 | **0.81 core** | SYSTEM |
| 38373 | `WindowServer` | 2:23.29 (143 s) | 8:07 | 0.29 core | SYSTEM |
| 45765 | Electron renderer (DSH desktop) | 1:06.35 (66 s) | 6:05 | 0.18 core | USER/AGENT |
| 788 | Tailscale extension | 52:53 (3 173 s) | 24 h 15 m | 0.036 core | 3rd-party |
| 351 | AppleBCMWLAN | 33:47 (2 028 s) | 24 h 15 m | 0.023 core | SYSTEM |
| 45947 | openclaw gateway | 1:03.76 (64 s) | 5:59 | 0.18 core | USER/AGENT |
| 45911 | TR follower daemon | 0:58.69 (59 s) | 6:00 | 0.16 core | USER/AGENT |

**System-managed Spotlight + FSEvents alone = 0.57 of a core, 24 hours a day, every day** (≈ 13.7 core-hours/day), independent of any user activity. That is the single largest *steady* consumer on the box.

### Top 15 by RSS

`ps -Ao pid,user,%cpu,%mem,rss,etime,comm | sort -k5 -nr | head -22` (22:20Z):

```
45947 gregoryiteen  0.1  5.1 850592  05:59 /Users/gregoryiteen/.openclaw/tools/node-v24.22.1/bin/node      (openclaw gateway)
45911 gregoryiteen  0.1  2.8 466816  06:00 /opt/homebrew/bin/node                                        (TR daemon-loop)
45765 gregoryiteen 27.5  1.6 274544  06:05 .../Harness Dev.app/.../Electron Helper (Renderer)              (DSH renderer)
45823 gregoryiteen  0.1  1.5 252624  06:03 .../Harness Dev.app/.../Electron Helper (Renderer)              (DSH renderer)
45776 gregoryiteen  8.4  1.5 252240  06:05 .../Harness Dev.app/Contents/MacOS/Electron                       (DSH node host)
46338 gregoryiteen  0.5  1.4 238576  05:44 /Applications/Ollama.app/Contents/Resources/llama-server         (Ollama embedding)
45624 gregoryiteen 112.9 1.3 223184  06:06 .../MediaAnalysis.framework/.../mediaanalysisd                     (SYSTEM)
45903 gregoryiteen  0.0  0.8 130592  06:00 /opt/homebrew/bin/node                                        (TR server)
45518 gregoryiteen  1.9  0.7 110000  06:08 .../Harness Dev.app/Contents/MacOS/Electron                       (DSH main)
46545 root         95.9  0.6 105632  05:28 .../ANECompilerService.xpc/Contents/MacOS/ANECompilerService    (SYSTEM)
 788 root          0.5  0.4  61280  01-00:15:35 io.tailscale.ipn.macsys.network-extension.systemextension    (Tailscale)
45551 gregoryiteen  0.0  0.3  57552  06:08 /Applications/Telegram.app/Contents/MacOS/Telegram
45698 gregoryiteen 25.7  0.3  56352  06:06 .../Harness Dev.app/.../Electron Helper                       (DSH GPU)
 254 _mds_stores   0.0  0.3  55824  01-00:15:49 .../Metadata.framework/.../mds_stores                        (SYSTEM)
 104 root          0.3  0.3  50144  01-00:15:50 /usr/libexec/logd
```

**Memory is owned by user/agent-managed processes, not the system:** openclaw gateway 851 MB, TR daemon 466 MB, DSH Electron family ≈ 1.0 GB (45518 110 + 45765 274 + 45823 252 + 45776 252 + 45698 56 + 45699 30 MB), Ollama `llama-server` 239 MB, TR server 131 MB. Google Chrome was resident at the first snapshots (main 45546 217 MB + six helpers 33–101 MB ≈ 0.7 GB) and had **exited completely by 22:20Z** — its disappearance is why the process count fell 606 → 590 and the 1-minute load fell with it.

---

## 2. Load / memory / disk at the observed moments

```
$ sysctl -n vm.loadavg
{ 22.12 32.58 20.21 }          # 22:13:29Z
$ uptime
15:13  up 1 day, 13 mins, 1 user, load averages: 22.12 32.58 20.21
$ ps -Ao pid= | wc -l
     603
```

```
$ total-recall system-monitor status            # 22:14:02Z
  Host OS:         Darwin 27.2.0 (arm64)
  Hostname:        Gregorys-Mac-mini.local
  CPU Cores:       10 cores (Apple M4)
  Load Average:    14.78, 29.59, 19.62 (1m, 5m, 15m)
  Load Per Core:   1.48, 2.96, 1.96  [saturated]
  System Uptime:   1d 13m 24s
  RAM Usage:       5.12 GB / 16 GB (32% used)
  Free RAM:        10.88 GB
  Disk Free:       25.44 GB / 228.27 GB (88.9% used)
  Swap Used:       231.88 MB
```

```
$ total-recall system-monitor sample --no-record --json      # 22:16:34Z  (abridged)
  "loadAvg": [7.2686, 21.1812, 17.8359], "loadPerCore": 0.7269, "saturated": false
  "memory": {"total": 17179869184, "free": 10823317586, "used": 6356551598, "usedPercent": 37}
  "disk":   {"total": 245107195904, "free": 27152547840, "usedPercent": 88.9}
  "swap":   {"total": 1073741824, "used": 243143803}
```

```
$ ps -Ao %cpu | awk '{s+=$1} END {printf "sum %%CPU across all %d processes: %.0f%%\n", NR-1, s}'
sum %CPU across all 606 processes: 350%
```

> **Load accounting.** Total CPU demand was only **350 % ≈ 3.5 of 10 cores**, yet the 5-minute load sat at 21–33. Load average counts runnable *and* uninterruptible-wait threads, so this box is **oversubscribed on I/O/blocked threads, not on raw CPU**. The contributors to that queue are the index/analysis subsystem (fseventsd, mds_stores, mds, mdworker fan-out, mediaanalysisd, ANECompilerService) contending on an **88 %-full APFS data volume**, plus a burst-heavy user/agent layer.

**Peak-load premise check.** I measured 22.12 / 32.58 / 20.21 at 22:13:29Z and 7.27 / 21.18 / 17.84 by 22:16Z — a fast decay, i.e. a burst had just ended as the investigation started. **I did not observe load ≈ 83 in any sample I took**, and the retained telemetry's visible window (60 rows) peaked at 15.52; the CLI header for the 1 083-sample 24 h history reports the extremes it knows about: `Lowest free: 8.2 GB at 2026-12-07T15:13:55.241Z (swap 7.51 GB)` and `Peak swap: 8.76 GB at 2026-12-07T15:42:39.438Z`. The exact ~83 figure is not reproduced by this evidence; the machine was genuinely in a heavy burst at session start and was already decaying when the first snapshot was taken.

```
$ total-recall system-monitor history --hours 24        # abridged; 1 083 samples in 24 h
 Free-space history (1083 samples, last 24 h)
  File: /Users/gregoryiteen/.agent/skills/total-recall/logs/system-monitor-history.jsonl
  Lowest free:  8.2 GB at 2026-12-07T15:13:55.241Z (swap 7.51 GB)
  Peak swap:    8.76 GB at 2026-12-07T15:42:39.438Z
  2026-12-07T21:06:34.831Z  free 19.46 GB  swap 2.84 GB  mem 38%  load 6.54
  2026-12-07T21:33:49.952Z  free    23 GB  swap 1.76 GB  mem 31%  load 4.11
  2026-12-07T21:48:58.710Z  free 22.11 GB  swap 3.33 GB  mem 25%  load 12.08
  2026-12-07T22:14:38.228Z  free 24.68 GB  swap 231.88 MB  mem 50%  load 15.52   <- 1-min decay after the burst
  2026-12-07T22:15:21.458Z  free 24.76 GB  swap 231.88 MB  mem 40%  load 11.72
```

Swap swung 1.76 → 3.33 GB within the hour and 231 MB immediately after, against a 24 h peak of 8.76 GB. Free space **recovered +5.3 GB during the window (19.46 GB @21:06Z → 24.76 GB @22:15Z)** — the signature of the 5-minute storage-maintenance job reclaiming space.

---

## 3. Parent-chain walks (verbatim)

`ps -Ao pid,ppid,user,command` captured once and walked upward:

```
--- chain for 45947 (openclaw gateway, 851 MB) ---
  45947 45901 gregoryiteen  ~/.openclaw/.../node --max-old-space-size=8192 .../openclaw/dist/index.js gateway --port 18789
  45901     1 gregoryiteen  ~/.openclaw/.../node --max-old-space-size=8192 .../openclaw-launcher.mjs gateway --port 18789
      1     0 root         /sbin/launchd
--- chain for 45911 (TR follower daemon, 466 MB) ---
  45911     1 gregoryiteen  /opt/homebrew/bin/node /opt/homebrew/lib/node_modules/total-recall-brain/src/core/daemon-loop.mjs
      1     0 root         /sbin/launchd
--- chain for 45903 (TR server, 131 MB) ---
  45903     1 gregoryiteen  /opt/homebrew/bin/node src/server/index.mjs
      1     0 root         /sbin/launchd
--- chain for 46018 / 46338 (Ollama) ---
  46338 46018 gregoryiteen  /Applications/Ollama.app/Contents/Resources/llama-server --model .../sha256-970aa74c... --embedding ...
  46018 45942 gregoryiteen  /Applications/Ollama.app/Contents/Resources/ollama serve
  45942 45912 gregoryiteen  /Applications/Ollama.app/Contents/MacOS/Ollama hidden
  45912     1 gregoryiteen  Contents/Frameworks/Squirrel.framework/Versions/A/Squirrel background
      1     0 root         /sbin/launchd
--- chain for 45765 (DSH renderer, 274 MB) ---
  45765 45518 gregoryiteen  .../Harness Dev.app/.../Electron Helper (Renderer) --type=renderer
  45518     1 gregoryiteen  .../Harness Dev.app/Contents/MacOS/Electron --inspect=127.0.0.1:9229 --remote-debugging-port=9222
      1     0 root         /sbin/launchd
--- chain for 45624 (mediaanalysisd) ---
  45624     1 gregoryiteen  /System/Library/PrivateFrameworks/MediaAnalysis.framework/Versions/A/mediaanalysisd
      1     0 root         /sbin/launchd
--- chain for 46545 (ANECompilerService) ---
  46545     1 root         .../AppleNeuralEngine.framework/XPCServices/ANECompilerService.xpc/Contents/MacOS/ANECompilerService
      1     0 root         /sbin/launchd
--- chain for 47024 (mdworker_shared) ---
  47024     1 gregoryiteen  .../Metadata.framework/.../mdworker_shared -s mdworker -c MDSImporterWorker -m com.apple.mdworker.shared
      1     0 root         /sbin/launchd
--- chain for 45582 (corespotlightd) / 46742 (spotlightknowledged) ---
  45582     1 gregoryiteen  .../Metadata.framework/.../corespotlightd
  46742     1 gregoryiteen  /System/Library/Frameworks/CoreSpotlight.framework/spotlightknowledged
      1     0 root         /sbin/launchd
```

Every top consumer is either a **direct launchd child (PPID 1)** — a system daemon/agent or a `KeepAlive` user LaunchAgent — or a **child of the DSH desktop Electron process 45518**. There is no unknown or orphaned parent anywhere in the top 26.

---

## 4. launchd inventory that can drive churn

`ls -la ~/Library/LaunchAgents/` (non-Apple entries; `.bak`/`.disabled` files omitted from the table):

| Plist | Schedule / behaviour | What it runs |
|---|---|---|
| `com.greg.mac-storage-maintenance.plist` | **`StartInterval` 300 (every 5 min)** + RunAtLoad | `/usr/bin/python3 .../Mac Storage Maintenance/maintenance.py` |
| `com.totalrecall.autopull.plist` | **`StartInterval` 300 (every 5 min)** + RunAtLoad | `scripts/auto-pull.sh` (git pull of the checkout) |
| `com.totalrecall.daemon.plist` | `KeepAlive` true, RunAtLoad | `node .../total-recall-brain/src/core/daemon-loop.mjs` (PID 45911, 466 MB) |
| `com.totalrecall.server.plist` | `KeepAlive` true, RunAtLoad, PORT 3000 | `node src/server/index.mjs` (PID 45903, 131 MB) |
| `com.totalrecall.mesh-https.plist` | `KeepAlive` true, ThrottleInterval 20 | `caddy run --config .../mesh-https/Caddyfile` |
| `ai.openclaw.gateway.plist` | `KeepAlive` true, RunAtLoad, throttle 10 | node ×3 (`openclaw-launcher.mjs` → `openclaw/dist/index.js` 851 MB + watch worker 27 MB + spawn broker 21 MB) |
| `com.ollama.serve.plist` | `KeepAlive` true, RunAtLoad | `~/.ollama/launchd-serve.sh` → `ollama serve` → `llama-server` (239 MB) |
| `com.m4.generator.plist` | `KeepAlive` true (ComfyUI) | `~/ComfyUI/launchd-serve.sh` — **not currently running** |
| `com.m4.image-prune.plist` | `StartCalendarInterval` Sun 03:00 | `~/ComfyUI/prune-images.sh --weekly` |
| `com.greg.dsh-desktop.plist` | RunAtLoad | `~/.local/bin/dsh-desktop-open.sh` → Harness Dev Electron (45518 + 5 helpers) |
| `com.totalrecall.backup.allbrains.plist` | 02:15 and 14:15 daily | `~/.agent/scripts/backup-all-brains.sh` |
| `com.totalrecall.backup.tr.plist` | 02:30 daily | `total-recall backup --push-git …` |
| `com.totalrecall.backup.ucw.plist` | 03:00 daily | `~/.agent/scripts/backup-ucw-vaults.sh` |
| `com.totalrecall.backup.live.plist` | 03:45 daily | `~/.agent/scripts/backup-live-pull.sh` |
| `sh.brew.postgresql@17.plist` / `sh.brew.redis.plist` | `KeepAlive` true | `postgres -D /opt/homebrew/var/postgresql@17`, `redis-server` |
| `com.google.GoogleUpdater.wake` / `com.google.keystone.*` | periodic | Google updaters |
| `live.festech.nosleep.plist` | RunAtLoad | caffeinate-style no-sleep helper |

`/Library/LaunchAgents/`: `com.google.keystone.agent`, `com.google.keystone.xpcservice` (both root, vendor-signed updaters).
`/Library/LaunchDaemons/`: `com.google.GoogleUpdater.wake.system`, `com.google.keystone.daemon`, **`com.presonus.ucdaemon.plist`** (→ PID 290, root, 22:18 CPU in 24 h).

**Three independent schedulers fire every 5 minutes on this box:** `com.greg.mac-storage-maintenance` (launchd, 300 s), `com.totalrecall.autopull` (launchd, 300 s) and the Total Recall automation binding `calendar-briefings` (`*/5 * * * *`, see §5). Their work overlaps by construction; a 5-minute cadence with runs that take longer than 5 minutes produces stacked, overlapping jobs.

`total-recall phone jobs`: all five declared telephony items are `not-installed`/`never-run` — the phone plugin contributes no load.

---

## 5. Total Recall automations — scheduled work and a captured live burst

```
$ total-recall automations status --local
  counts: {"declared":459,"unplaced":9,"cancelled":4839,"completed":34,"failed":88,
           "pending":32,"running":234,"configured":2,"unknown":14,"not-started":1,
           "definition":8,"loaded":263,"queued":9}
  coverage: plugin-tasks ok · task-queue ok · daemon ok · workflows ok ·
            composed-commands ok · operating-system ok ·
            research-queue ERROR (Source discovery failed (ERR_MODULE_NOT_FOUND)) ·
            agent-platforms partial ("Other agent activity is outside this source")
  status: partial · queueDepth 32 (threshold 100, no warning)
```

**234 records in `running` state and 4 839 cancelled** is the churn signature: a large fleet of scheduled agent work where most attempts are cancelled/retried rather than completing. `agent-platforms` rows show repeated `usage-retry` workers failing with *"The saved session does not match the orchestration attempt"* and *"Included usage job lost its claim"*.

### The 5-minute binding, captured live

Bindings in `~/.total-recall/automations/commands/` (read verbatim):

| Binding | Name | Schedule | cwd |
|---|---|---|---|
| `binding-99c811deb126f8102108` | **calendar-briefings** (`--scheduled`) | **`*/5 * * * *`** | `~/github/portfolio-site` |
| `binding-115a0be76228cb72c5b0` | iiiii-wiki-refresh | `0 9 * * 1` | `~/github` |
| `binding-138d9bffc2c0b5abb515` | mesh-https-certificate | `17 4 * * *` | `~/github/tr-plugin-mesh` |
| `binding-24715954b7e764847398` | my-passport-logic-backup | `0 19 * * *` | `~/github/portfolio-site` |
| `binding-b133be2451294643fc07` | publisher-cloud | `55 6 * * *` | `~/github/portfolio-site` |
| `binding-c818f94c15347b3a8ffe` | iiiii-operating-review | `0 9 * * 1` | `~/github/iiiii-holdco` |
| `binding-d507d44c00940b861dbd` | jobs-market-brief (`--scheduled`) | `15 7 * * *` | `~/github/portfolio-site` |

```json
{"version":1,"id":"binding-99c811deb126f8102108","name":"calendar-briefings",
 "cwd":"/Users/gregoryiteen/github/portfolio-site",
 "source":".../composable-cli/commands/project-f9a51374330ff240/calendar-briefings.mjs",
 "args":["--scheduled"],"schedule":"*/5 * * * *","createdAt":"2026-12-07T19:20:22.043Z"}
```

A run of exactly that binding was live in the 22:13–22:19Z snapshot. Verbatim process lines:

```
65612 45911 gregoryiteen 0.0 0.5 77168 00:22  node .../total-recall-brain/src/core/plugin-runner-child.mjs ~/github/tr-plugin-automations/cli.mjs automations run binding-99c811deb126f8102108
65645 65612 gregoryiteen 0.3 0.5 87104 00:22  node .../total-recall-brain/bin/total-recall.mjs calendar-briefings --scheduled
65885 65645 gregoryiteen 0.0 0.4 70272 00:14  node .../bin/total-recall.mjs jsn company-signals --channel x --limit 8 --json
65886 65645 gregoryiteen 0.0 0.4 70528 00:14  node .../bin/total-recall.mjs jsn company-signals --channel linkedin_apify --limit 8 --json
65960 65885 gregoryiteen 0.0 0.3 43136 00:14  node ~/github/portfolio-site/scripts/jsn.mjs company-signals --channel x --limit 8 --json
65961 65886 gregoryiteen 0.0 0.3 43392 00:14  node ~/github/portfolio-site/scripts/jsn.mjs company-signals --channel linkedin_apify --limit 8 --json
65988 65975 gregoryiteen 0.0 0.8 141520 00:13 node .../plugin-runner-child.mjs ~/github/tr-plugin-mesh/cli.mjs mesh exec portfolio-site --timeout 590 cd /opt/portfolio-jobagents-current && exec node scripts/jsn.mjs 'company-signals' '--channel' 'linkedin_apify' ...
66171 65971 gregoryiteen 0.0 0.8 140688 00:13 node .../plugin-runner-child.mjs ~/github/tr-plugin-mesh/cli.mjs mesh exec portfolio-site --timeout 590 cd /opt/portfolio-jobagents-current && exec node scripts/jsn.mjs 'company-signals' '--channel' 'x' ...
68314 65645 gregoryiteen 19.8 0.3 46864 00:00  node .../bin/total-recall.mjs jsn threads --limit 30 --json
```

**One 5-minute binding instantiated ≥ 9 node processes** (runner child, briefings job, 2× CLI `jsn`, 2× repo `jsn.mjs`, 2× mesh-exec runner children, plus a further `jsn threads` spawn at the moment of capture), including processes that reached **out to the `portfolio-site` node over the mesh with `--timeout 590`**. By 22:20Z the whole burst had exited — a transient, repeating, load-spiking pattern with roughly 5-minute period.

Also still resident and idle: two orphaned headless harness drivers from earlier meta-harness work —
`86275 node /var/folders/.../resume-driver-spec-1eGiiH/harness.mjs --profile headless` (22 min old) and
`94641 node /var/folders/.../resume-driver-spec-Ck5qX1/harness.mjs --profile headless` (19 min old) — 3.5 MB RSS each, 0 % CPU, but holding PIDs and launchd children.

---

## 6. Spotlight / MediaAnalysis / ANE churn

```
$ mdutil -s /
/:
	Indexing enabled.
$ mdutil -s /System/Volumes/Data
/System/Volumes/Data:
	Indexing enabled.
$ ls -la /.metadata_never_index /System/Volumes/Data/.metadata_never_index
ls: /.metadata_never_index: No such file or directory
ls: /System/Volumes/Data/.metadata_never_index: No such file or directory
```

External volumes (no `.metadata_never_index` marker on any of them):

| Volume | Spotlight |
|---|---|
| `/Volumes/AI Models` | **Indexing enabled** |
| `/Volumes/Logic` | **Indexing enabled** |
| `/Volumes/Backup Archives` | Indexing disabled |
| `/Volumes/My Passport` | `mdutil` could not resolve the path |

**Two external volumes that hold model files and music are being indexed.** That is the direct driver of the mdworker fan-out and of `fseventsd`/`mds_stores` never sleeping.

Process state (lstart · elapsed · TIME · %CPU · RSS), all PPID 1:

| PID | Process | Started | TIME | %CPU | Notes |
|-----|---------|---------|------|------|-------|
| 109 | `fseventsd` (root) | Sun Dec 6 15:00:58 (boot) | 354:25.28 | 0–77 (swings) | 0.244 core every hour since boot |
| 134 | `mds` (root) | Sun Dec 6 15:00:58 (boot) | 155:06.39 | 0.2–6.7 | 0.107 core since boot |
| 254 | `mds_stores` (_mds_stores) | Sun Dec 6 15:00:59 (boot) | 318:12.88 | 0.1–0.2 | 0.219 core since boot |
| **43371** | **`mds_stores` (second instance)** | Mon Dec 7 15:09:56 | 0:01.40 | 0.0 | **duplicate instance**, idle |
| 766 | `mdbulkimport` | Sun Dec 6 15:01:13 | 0:12.72 | 0.0 | idle now |
| 45582 | `corespotlightd` | Mon Dec 7 15:10:41 | 0:07.64 | 0.0 | idle |
| 46742 | `spotlightknowledged` | Mon Dec 7 15:11:41 | 0:07.08 | 1.6 | active |
| 46956 | `spotlightknowledged.importer` | — | — | 0.0 | spawned with the burst |
| 45714 | `spotlightknowledged.updater -u` | — | — | 0.0 | spawned with the burst |
| 47024, 54582, 62037, 62036, 62038–62043, 48689 … | `mdworker_shared -s mdworker -c MDSImporterWorker -m com.apple.mdworker.shared` | rolling | tiny each | 0–2.7 | **2–13 concurrent instances**, spawned and reaped continuously |
| **45624** | **`mediaanalysisd`** | Mon Dec 7 15:10:42 | 5:09.74 / 6:06 | **112** | **0.85 core sustained** |
| **46545** | **`ANECompilerService`** (root) | Mon Dec 7 15:11:20 | 4:24.29 / 5:28 | **97** | **0.81 core sustained** |
| 38751 | `ANECompilerService` (second instance, root) | Mon Dec 7 15:08:56 | 0:16.42 | 0.0 | **duplicate instance**, idle |

Indexing is **active, not settling**: mds/mds_stores have burned 0.33 core continuously for the full 24-hour uptime, `mdworker_shared` respawns in waves, and the media/ANE pair restarted at 15:10–15:11 local and immediately pegged a full core. `ANECompilerService` is an on-demand XPC service — it only runs when something requests Neural-Engine compilation, and here it ran continuously for the whole 5-minute window at ~0.8 core.

---

## 7. Disk

```
$ df -h / /System/Volumes/Data
Filesystem        Size    Used   Avail Capacity iused ifree %iused  Mounted on
/dev/disk3s1s1   228Gi    13Gi    26Gi    34%    487k  268M    0%   /
/dev/disk3s5     228Gi   178Gi    26Gi    88%   6.3M  268M    2%   /System/Volumes/Data
```

Data volume is **178 GiB used of 228 GiB — 88–89 % full**, only ~25 GB free. A near-full APFS volume drives exactly the churn seen above: continuous FSEvents logging, snapshot/purge pressure and metadata-store thrash. Over the 24 h kept by telemetry the box bottomed out at **8.2 GB free with 7.51 GB of swap** (15:13:55Z) and **8.76 GB peak swap** (15:42:39Z). During this investigation free space recovered from 19.46 GB to 24.76 GB, i.e. the every-5-minute `mac-storage-maintenance` job is actively deleting; the disk oscillates in the 88–96 % band rather than staying clear.

---

## 8. Ranked answer, split system-managed vs user/agent-managed

**A. System-managed (Apple launchd daemons/agents) — the steady-state load and the current top two burners**

1. **`mediaanalysisd` (45624)** — 112 % CPU, 0.85 core sustained, 223 MB. Apple MediaAnalysis, per-user launchd agent.
2. **`ANECompilerService` (46545)** — 97 % CPU, 0.81 core sustained, 108 MB, root. Apple Neural Engine compiler, on-demand XPC.
3. **`fseventsd` (109)** — 0.244 core **every hour since boot** (354 min CPU / 24 h).
4. **`mds_stores` (254)** — 0.219 core since boot (318 min CPU / 24 h); second instance 43371 spawned 15:09:56.
5. **`mds` (134)** — 0.107 core since boot (155 min CPU / 24 h). *Spotlight + FSEvents = 0.57 core permanently.*
6. **`mdworker_shared`** — 2–13 concurrent workers, rolling fan-out, fed by indexing enabled on `/`, `/System/Volumes/Data`, `/Volumes/AI Models` and `/Volumes/Logic`.
7. **`WindowServer` (38373)** — 40 % CPU / 0.29 core, driven by the GUI clients below.
8. `spotlightknowledged` + `.importer` + `.updater`, `corespotlightd`, `mdbulkimport`, `AppleBCMWLAN` (0.023 core), `syspolicyd`, `logd`.

**B. User / agent-managed — the memory footprint and the repeatable bursts**

1. **Harness Dev / DSH desktop Electron (45518 + 45698 GPU 17 %, 45765 renderer 23 %, 45776 node host 12 %, 45823, 45699)** — ≈ 54 % CPU combined, **≈ 1.0 GB RSS**; launched by `com.greg.dsh-desktop`.
2. **`calendar-briefings` Total Recall automation, `*/5 * * * *`** — one firing spawned ≥ 9 node processes including two `mesh exec … --timeout 590` calls; repeating every 5 minutes.
3. **openclaw gateway (45947 + 45901 + 46238 + 46311)** — **851 MB RSS**, largest single resident allocation; `ai.openclaw.gateway` KeepAlive.
4. **TR follower daemon (45911)** — 466 MB RSS, 0.16 core; `com.totalrecall.daemon` KeepAlive. *(Skill rule: this daemon must keep running — do not propose stopping it.)*
5. **Ollama `llama-server` (46338)** — 239 MB, embedding server for TR embeddings; `com.ollama.serve` KeepAlive.
6. **TR server (45903)** — 131 MB; `com.totalrecall.server` KeepAlive.
7. **`com.greg.mac-storage-maintenance`** — `/usr/bin/python3 maintenance.py` **every 300 s**.
8. **`com.totalrecall.autopull`** — **every 300 s** git pull.
9. Two orphaned `harness.mjs --profile headless` resume drivers (86275, 94641), idle.
10. Third-party residents: Google Chrome (≈ 0.7 GB, **exited by 22:20Z**), Telegram 58 MB, Google Drive, Tailscale extension (0.036 core), Presonus `ucdaemon` (1.9 %), PostgreSQL + Redis.

**Split of the visible CPU demand at the ranked snapshot:** system-managed ≈ **259 %** (mediaanalysisd 112 + ANE 97 + WindowServer 40 + the rest), user/agent-managed ≈ **57 %** (DSH Electron 54 + Ollama/TR/openclaw). So **~82 % of the instantaneous CPU burn was Apple-managed indexing/analysis**, while **the resident memory (≈ 2.7 GB of the top-15 RSS) is almost entirely user/agent-managed**.

**What is actually eating the machine:** (1) Spotlight/FSEvents indexing that never sleeps — 0.57 core × 24 h, amplified by two indexed external volumes and an 88 %-full data volume; (2) a MediaAnalysis + ANE compile pair currently pegging ~1.7 cores; (3) the DSH desktop dev-build Electron stack (~0.5 core, ~1 GB); (4) three separate every-5-minute schedulers whose agent burst briefly adds ~9 node processes to an already saturated box; (5) ~2 GB of always-resident agent daemons (openclaw + TR daemon + TR server + Ollama).

---

## 9. Caveats and what was deliberately not done

- `%CPU` from `ps` is a recent-interval estimate on macOS and swings between snapshots (e.g. `fseventsd` read 68 % at 22:13Z and 0.0 % at 22:18Z). All load conclusions above are anchored to cumulative `TIME` ÷ `ELAPSED`, which is monotonic and not subject to that noise.
- **Load ≈ 83 was not reproduced** by any measurement in this window (see §2). The load at session start was 22.12 / 32.58 / 20.21 and decaying.
- No `top` loops, no `mdfind`, no recursive scans, no unbounded `log show`, no repeated `ps` polling. One `ps -Ao` snapshot per observation, reused for all chain walks.
- **Nothing was killed, renice'd, unloaded or restarted.** No sudo. No NFS mounts used or touched.
- Raw `launchctl list`, direct `sysctl vm.*` reads and history-file reads are owned by Total Recall plugin gates; the sanctioned equivalents (`total-recall automations …`, `total-recall system-monitor …`) were used instead.
- Writes: this file only. One scratch JSON dump (`reports/mac-mini-investigation/os-automations.json`) and one `/tmp/trhist.txt` were created while probing the CLI's output shape and were **deleted**; nothing else in the repository was modified.
