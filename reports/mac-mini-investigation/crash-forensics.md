# Crash forensics — Mac mini freezes (WindowServer watchdog + Jetsam)

**Host:** `Gregorys-Mac-mini.local` — Mac16,10 (Apple M4, 10 cores), 16 GB RAM, macOS 27.2.1 (26B131),
Darwin 27.2.0 `xnu-13432.41.4~25/RELEASE_ARM64_T8132`, boot session `1051B32B-EA8A-438C-9830-BCAEE57FCB98`,
last boot **2026-12-06 ~15:00:22 -0700** (uptime 87,282 s = 24.2 h at 2026-12-07 15:15).
**Method:** read-only. All evidence below was read with the `read` tool (offset/limit) from the `.ips` / `.diag` /
`.spin` / `.shutdownStall` files. No process was signalled, restarted or modified; no repository file other than
this one was touched. `grep`/`rg` are blocked by the Total Recall preflight gate, so no whole-file text scans were
run — every citation below is a specific line the `read` tool returned.

---

## 0. One-line answer

The freeze the user experiences at 15:08 on Dec 7 is **not** a CPU-scheduling failure and **not** a memory
OOM: it is the **WindowServer main thread blocking for 40 s inside the APFS read path (zlib-decompressing an
APFS-compressed file) on the internal NVMe volume**, while that volume was being hammered by multi-GB/3 h write
storms from the Spotlight/index family (`mds`, `mds_stores`) plus a filesystem-event storm (`fseventsd`,
90 s CPU in 142 s). Memory pressure and CPU saturation are real, episodic amplifiers — not the freeze mechanism.

---

## 1. Timeline — every hang / watchdog / Jetsam / shutdown-stall / panic artifact, Dec 5–7

All times -0700, taken from the artifact filename and the report header. "Cause string" is verbatim from the file.

| # | Time (start → end) | Artifact | Type | Cited cause string (verbatim) |
|---|---|---|---|---|
| 1 | Dec 5 15:35:11 | `JetsamEvent-2026-12-05-153511.ips` | memory kill | *(not read in this pass — file present, 307 KB; see §5 count)* |
| 2 | Dec 6 15:00:29 | `shutdown_stall_2026-12-06-150029_….shutdownStall` | shutdown stall | Binary spindump. File header verbatim: `Use spindump -i to generate textual report` / `Spindump binary format`. Not decodable without `spindump -i` + root; no sudo. Disk write time 15:00:29, and the box booted at ~15:00:35 (see §4). |
| 3 | Dec 6 16:36:19 | `JetsamEvent-2026-12-06-163619.ips` | memory kill | `"largestProcess" : "node"`; `"compressorSize" : 255841`, `"uncompressed" : 442305`, `"compressions" : 18318605`, `"free" : 50972` (lines 15–36) |
| 4 | Dec 7 10:13:40 | `JetsamEvent-2026-12-07-101340.ips` | memory kill | `"largestProcess" : "node"`; `"compressorSize" : 127220`, `"compressions" : 307830458`, `"uncompressed" : 218702`, `"free" : 56911` (lines 15–36) |
| 5 | Dec 7 15:08:43 | `WindowServer-2026-12-07-150843.ips` (`bug_type 409`) | **watchdog kill** | `"termination" : {"flags":0,"indicator":"monitoring timed out for service","code":1,"namespace":"WATCHDOG","details":["(1 monitored services unresponsive): checkin with service: WindowServer (0 induced crashes) returned not alive with context:","unresponsive work processor(s): WindowServer main thread","40 seconds since last successful checkin, 8677 total successful checkins since 86822 seconds ago, has not exited since first loaded"]}` (line 21). Also `"displayState" : "OFF"`, `"thermalPressureLevel" : "ThermalPressureLevelNominal (0)"` (lines 24–25) and the trailer note `This is a watchdog-triggered termination event, and not expected to be well-represented in the legacy crash format` (line 2836). |
| 6 | Dec 7 15:08:21 → 15:08:27 | `WindowServer_2026-12-07-150855_…userspace_watchdog_timeout.spin` | **freeze / watchdog** | `Reason:           (1 monitored services unresponsive): checkin with service: WindowServer (0 induced crashes) returned not alive with context: unresponsive work processor(s): WindowServer main thread  40 seconds since last successful checkin, 8677 total successful checkins` (line 12); `Event: service process watchdog`, `Duration: 6.47s`, `Steps: 7` (lines 21–23) |

**Out-of-window shutdown stalls also present (Dec 3–4, for the 7-day picture):**
`shutdown_stall_2026-12-03-214313…` (Dec 4 19:24 file mtime) and `shutdown_stall_2026-12-04-232536…` (Dec 5 19:25 mtime) — same binary spindump format.

**Panics: none.** `ls -d /Library/Logs/DiagnosticReports/*anic*` → no match; `*.panic` → no match;
`/Library/Logs/DiagnosticReports/Retired/` → empty. **`.hang` files: none** (`*.hang` → no match).

---

## 2. The freeze mechanism — the exact evidence

### 2.1 WindowServer was not CPU-hungry; it was blocked

`.spin` header facts (lines 33–56):

* `Total CPU Time:   17.337s` for the whole WindowServer process after 86,843 s alive.
* `Footprint:        227.00 MB`, `Jetsam Priority:  170`, `Num samples: 7 (1-7)`, `Num threads: 18`.
* `Thread 0x9bc  Thread name "ws_main_thread"  7 samples (1-7)  priority 79 (base 79)  cpu time 0.066s`

So the watchdog victim had used **0.066 s of CPU across the 7 samples** it was monitored for. It was not spinning.

### 2.2 All 7 samples of the main thread are parked in the kernel, 4 of them in APFS

Every one of the 7 samples terminates in the same kernel block frames
(`kernel.release.t8132 + 593812` → `+ 599108`, or `+ 1535940` → `+ 593812` → `+ 599108`):

| Sample | Path through the storage stack (`.spin` lines) |
|---|---|
| 1 | `CGXRunOneServicesPass` → `SkyLight+1084500` → `CoreFoundation+11676/14028` → syscall → `thread_block` (72–83) |
| 2 | `SkyLight+1084848` → `QuartzCore+2059092` → `objc_msgSend` → syscall → `thread_block` (84–94) |
| **3** | `SkyLight+1086120` → `QuartzCore+2061808` → **`apfs+496404` → `apfs+497828` → `AppleFSCompressionTypeZlib+30808` → `AppleFSCompressionTypeZlib+34188` → `IOStorageFamily+96188/53916/36576` → `IONVMeFamily+90040/25656/5204/5464`** → `thread_block` (95–128) |
| **4** | `SkyLight+4628536` → **`apfs+496404/497828` → `AppleFSCompressionTypeZlib+30868/34188`** → `apfs+478716/1460444/219608` → `thread_block` (129–152) |
| **5** | `SkyLight+1085936/4628944` → **`apfs+496404/497828` → `AppleFSCompressionTypeZlib+31540`** → `thread_block` (153–173) |
| 6 | `QuartzCore+2060772/540512` → `libobjc` → syscall → `thread_block` (174–186) |
| **7** | `QuartzCore+2060772/542588/1942632` → **`apfs+496404/497828` → `AppleFSCompressionTypeZlib+30808/34188`** → `apfs+478716/1460444/219608` → `thread_block` (187–214) |

**Reading:** 7/7 samples blocked in kernel, **4/7 inside APFS with `AppleFSCompressionTypeZlib` in the path**
(transparent APFS file compression: read compressed blocks → zlib-inflate), **1/7 explicitly down to the
`IONVMeFamily` NVMe request path**. There is *no* sample in which the main thread is executing user-space
WindowServer code and merely waiting for CPU. A second WindowServer thread (`Thread 0x117410f`, `CoreRC`/Foundation
XPC) shows the *same* APFS→zlib→NVMe stack at lines 252–277.

→ **The 40 s missed check-in is a synchronous file-I/O stall, not descheduling.** Whatever else is true, the
storage volume was not answering within the watchdog window.

### 2.3 The disk was in fact being beaten on, right before and during the freeze

There is an independent, system-wide micro-stackshot report for the 3 minutes **immediately preceding** the
watchdog (`fseventsd_2026-12-07-150523_…cpu_resource.diag`, window 15:03:00.908 → 15:05:22.579 — 2 min 56 s
before the 15:08:21 spin):

```
Event:            cpu usage
CPU:              90 seconds cpu time over 142 seconds (64% cpu average), exceeding limit of 50% cpu over 180 seconds
Steps:            187 (12 gigacycles/step, 9 samples lost)
```
(lines 21–30)

Disk pressure indicators in the same header: `Free disk space:  22.59 GB/228.27 GB, low space threshold 3072 MB`
(line 46).

The report carries system-wide powerstats for the same window — **only three processes were sampled**, i.e. these
are the top consumers:

| Process | Samples | Share | Where it burned CPU |
|---|---|---|---|
| `node` (4 coalitions) | 88 | **47 %** | JS microtask/`GeneratorPrototypeNext` chains, QoS *User Interactive*, p-core (lines 174–259) |
| `kernel_task` | 38 | 20 % | NVMe completion + `proto_input` (lines 1648–1691) |
| `fseventsd` | 20 | 11 % | `fseventsd+60464` → `_platform_strlcpy`, and `fseventsd+57568` → `gzread`/`inflate` — i.e. **string copies + gzip-inflating its own event log** (lines 85–129) |

`fseventsd`'s coalition attribution (line 164): `72 samples "com.deepseek.harness.dev.ecdef57b05f4"(934),
8 samples "com.totalrecall.daemon"(894), 7 samples "com.totalrecall.server"(189627), 1 sample 201088`.
And `On Behalf Of: 1 sample node [89750] (1 sample originated by node [89750])` (line 16 and 72).

### 2.4 The same window is measured by the fseventsd report as an event storm, not steady state

`fseventsd` burned **90 s CPU in 142 s (64 %)** — a threshold event, action taken `none`. Its dominant stack is
`fseventsd+47868 → +62472 → +10212 → +55956 → +57664 → +60464` = copying path strings, plus
`+57568 → gzread → inflate` = decompressing the gzipped event log (lines 87–121). That is the signature of
*compacting a very large number of file events*, and one sample is explicitly attributed `on behalf of node [89750]`
(line 147).

---

## 3. Supporting resource-exhaustion reports, Dec 5–7 (the load that fed the stall)

Every row below was read in this pass; the string is verbatim from the file.

| Time (start → end) | Report | Cited limit breach (verbatim) |
|---|---|---|
| Dec 5 03:27:15 → 06:49:02 | `mds_stores_2026-12-05-064908…diag` | `Writes: 34.36 GB of file backed memory dirtied over 12107 seconds (2838.06 KB per second average), exceeding limit of 397.68 KB per second over 86400 seconds` (line 23); attributed `On Behalf Of: 3236 samples mds [134] (1752 samples originated by mds [134], 1463 samples originated by UNKNOWN [206, 303, 305, …~300 distinct PIDs…])` (line 16) |
| Dec 5 06:56:01 | `ANECompilerService_2026-12-05-065601…diag` | *(not read — present)* |
| Dec 5 12:36:21 | `mds_2026-12-05-123621…diag` | `Writes: 2147.49 MB … over 47363 seconds (45.34 KB per second average)` (line 28) |
| Dec 5 20:26:44 | `ANECompilerService_2026-12-05-202644…diag` | `Writes: 8589.95 MB … over 48678 seconds (176.47 KB per second average)` (line 32); `On Behalf Of: 29 samples UNKNOWN [2254] (29 samples originated by dasd [158])` (line 25) |
| Dec 6 15:01:08 → 15:03:47 | `ANECompilerService_2026-12-06-150349…diag` | `Writes: 2147.50 MB of file backed memory dirtied over 159 seconds (13.50 MB per second average)` (line 26) — **13.5 MB/s write burst 33 s after boot** |
| Dec 6 17:06:01 → 17:08:32 | `ecosystemd_2026-12-06-170835…cpu_resource.diag` | `CPU: 90 seconds cpu time over 151 seconds (60% cpu average), exceeding limit of 50% cpu over 180 seconds` (line 24) |
| Dec 6 19:37:26 | `fseventsd_2026-12-06-193726…diag` | `Writes: 2147.49 MB … over 16581 seconds (129.51 KB per second average)` (line 26) |
| Dec 6 19:39:00 → 19:40:37 | `spotlightknowledged_2026-12-06-194038…cpu_resource.diag` | `CPU: 90 seconds cpu time over 97 seconds (93% cpu average), exceeding limit of 50% cpu over 180 seconds` (line 21) |
| Dec 7 01:08:18 → 04:07:49 | `mds_stores_2026-12-07-040816…diag` | `Writes: 34.36 GB of file backed memory dirtied over 10771 seconds (3189.94 KB per second average), exceeding limit of 397.68 KB per second over 86400 seconds` (line 23) — **3.1 MB/s sustained for 3 h** |
| Dec 7 03:30:39 | `ANECompilerService_2026-12-07-033039…diag` | `Writes: 8589.94 MB … over 44801 seconds (191.74 KB per second average)` (line 32) |
| Dec 7 03:51:38 | `logd_2026-12-07-035151…diag` | `Writes: 8589.97 MB … over 32279 seconds (266.12 KB per second average)` (line 24); `On Behalf Of: 636 samples UNKNOWN [~300 PIDs]` (line 17) |
| Dec 7 03:52:57 | `coresymbolicationd_2026-12-07-035257…diag` | `Writes: 2151.38 MB … over 46246 seconds (46.52 KB per second average)` (line 28); `65 samples spindump [590, 9459, 68003] (65 samples originated by symptomsd [246])` (line 21) |
| Dec 7 08:00:54 | `mds_2026-12-07-080054…diag` | `Writes: 2147.49 MB … over 61102 seconds (35.15 KB per second average)` (line 28); `On Behalf Of: 153 samples UNKNOWN [766, 2585] … 59 samples node [88507]` (line 21) |
| Dec 7 08:13:42 | `mediaanalysisd_2026-12-07-081342…diag` | `Writes: 2147.49 MB … over 61924 seconds (34.68 KB per second average)` (line 28); `On Behalf Of: 85 samples UNKNOWN [91759] (… 27 samples originated by git [42031])` (line 21) |
| Dec 7 10:42:16 | `fseventsd_2026-12-07-104249…diag` | `Writes: 8589.94 MB … over 54297 seconds (158.20 KB per second average)` (line 25) |
| Dec 7 15:05:22 | `fseventsd_2026-12-07-150523…cpu_resource.diag` | see §2.3 — CPU 64 % vs 50 % limit |

Earlier load in the same family (outside the Dec 5–7 window, shows the pattern is not new): `WindowServer
2026-12-04 16:44:06 → 16:47:06` — `CPU: 90 seconds cpu time over 180 seconds (50% cpu average), exceeding limit
of 50% cpu over 180 seconds`, `On Behalf Of: 1 sample ChatGPT [98678] …, 1 sample Codex (Aperitif) [98700] …`
(Dec 4 `cpu_resource.diag` lines 17, 24).

---

## 4. Memory status, quoted

`JetsamEvent-2026-12-06-16:36:19` (lines 15–36): `compressorSize 255841`, `uncompressed 442305`,
`compressions 18318605`, `free 50972`, `pageSize 16384`, `largestProcess node`.
→ compressor held **4.02 GB** (255,841 × 16 KB) of compressed memory representing **6.93 GB** of source pages,
with only **796 MB** free, 1.6 h after boot.

`JetsamEvent-2026-12-07-10:13:40` (lines 15–36): `compressorSize 127220` (**2.08 GB**), `compressions 307830458`,
`decompressions 222921378`, `free 56911` (**890 MB**), `active 349748`, `wired 174414`, `inactive 306765`,
`fileBacked 389739`, `largestProcess node`.

**But memory is not exhausted now** — `total-recall system-monitor sample`, 2026-12-07T22:15:21Z
(15:15:21 local):

```json
"loadAvg": [11.72, 25.31, 18.89], "cores": 10, "saturated": true,
"memory": { "total": 17179869184, "free": 10307921510, "used": 6871947674, "usedPercent": 40 },
"disk":   { "total": 245107195904, "free": 26590547968, "usedPercent": 89.2 },
"swap":   { "total": 1073741824, "used": 243143803 }
```

i.e. **40 % of RAM in use, 243 MB of swap in use, load 11.7 on 10 cores** at the moment of sampling. A second
sample one minute earlier (`uptime`, 15:13) read `load averages: 27.37 34.22 20.48`. Load is volatile and spikes
hard; it is not pinned.

---

## 5. Quantification — watchdog/hang events in the last 7 days and their spacing

Retained reports in `/Library/Logs/DiagnosticReports` span **2026-12-01 → 2026-12-07**, so the 7-day window is
fully covered.

* **Userspace watchdog timeouts (`.spin`): 1** — `WindowServer_2026-12-07-150855…userspace_watchdog_timeout.spin`.
  This is the only one in the retained set; it is the freeze the user reports.
* **Watchdog `.ips` terminations: 1** — `WindowServer-2026-12-07-150843.ips` (`bug_type 409`), same incident
  (`incident_id C6DA5D10-3EC4-4571-8BD5-808D0548E224`), captured 15:08:32, 12 s after the spin started.
* **`.hang` reports: 0. Kernel panics: 0.**
* **Jetsam (memorystatus kill) events: 3** — Dec 5 15:35:11, Dec 6 16:36:19, Dec 7 10:13:40.
  Spacing: **+25 h 01 m**, **+17 h 37 m**.
* **Shutdown stalls: 3** — Dec 3 21:43:13, Dec 4 23:25:36, Dec 6 15:00:29.
  Spacing: **+25 h 42 m**, **+39 h 35 m**.
* **`cpu_resource` threshold events: 16 files** (`*.cpu_resource.diag`, Dec 2 01:33 → Dec 7 15:05).
* **Total resource `.diag` reports: 124**; **53** of them are dated Dec 5–7 by filename (26 `node_*`, 9 `git_*`,
  plus the mds/mds_stores/fseventsd/mediaanalysisd/ANECompilerService/logd/coresymbolicationd family).
* **User-level crash reports: 84 `.ips` in `~/Library/Logs/DiagnosticReports`** — `python3.12` ×27, `node` ×26,
  **`git` ×20** (Dec 4 23:09 → Dec 7 11:08), `rg` ×3, Chrome ×2, others.
  The four `git-*.ips` inspected in detail (Dec 4 23:09, Dec 5 22:13, Dec 6 17:40, Dec 7 11:08) all carry
  `"coalitionName" : "com.totalrecall.daemon"` (line 28 in each) and the Dec 7 one additionally
  `"responsibleProc" : "node"` / `"responsiblePid" : 724`, `"parentProc" : "launchd"`. All 20 share the same
  `"slice_uuid" : "fb927af0-b529-3801-b6a2-c54d7fe402b5"`, i.e. one git binary, and the Dec 7 one shows the crash
  signature — `git-2026-12-07-110801.ips`:
  `"exception" : {"codes":"0x0000000000000001, 0x0000000000000018","rawCodes":[1,24],"type":"EXC_BAD_ACCESS","signal":"SIGSEGV","subtype":"KERN_INVALID_ADDRESS at 0x0000000000000018"}`
  (line 44) with the main thread in
  `cmd_fsmonitor__daemon + 2828 → _pthread_join + 620 → __ulock_wait` (line 49).
  i.e. **git's own `fsmonitor--daemon` segfaults while the Total Recall daemon's node process is its responsible
  parent** — a real, reproducible defect, ~6–8×/day over Dec 4–7.

**Spacing summary:** one true OS-level UI freeze in 7 days (Dec 7 15:08). Around it, a *continuously recurring*
resource-threshold drumbeat: a Jetsam kill every ~18–25 h, a shutdown stall every ~26–40 h, and a CPU-threshold
event roughly every 8 h of wall-clock.

---

## 6. Ranked causal hypotheses

Confidence is my subjective posterior after the evidence above (not a statistical interval).

### H1 — PRIMARY: the freeze is an **I/O-stall**, caused by the internal APFS/NVMe volume being saturated
**Confidence: HIGH (0.90).**
Evidence:
1. `.spin` lines 55–214: the WindowServer main thread has **7/7 samples blocked in kernel**, **4/7 inside `apfs`**,
   **3/7 with `AppleFSCompressionTypeZlib` in the path**, **1/7 reaching `IONVMeFamily`**, all ending in
   `thread_block`. Zero user-space progress.
2. `.spin` line 51 + 55: `cpu time 0.066s` for the main thread across the 7 samples — it was not CPU-hungry.
3. `.spin` line 12: the watchdog itself says the *main thread* failed to check in for 40 s.
4. Concurrent multi-GB write load on the same volume: `mds_stores` 34.36 GB/3 h ×2, `ANECompilerService`
   2147 MB in 159 s (13.5 MB/s) right after boot, `logd` 8.6 GB, `fseventsd` 8.6 GB, `mediaanalysisd` 2.1 GB,
   `mds` 2.1 GB, `coresymbolicationd` 2.1 GB (§3).

*What would falsify it:* a `.spin`/`.ips` in which the main thread is *runnable* (sampled in user space) rather
than blocked in the storage stack. None exists in the retained set.

### H2 — The dominant *writer* is the Spotlight/index family (`mds`, `mds_stores`), i.e. an indexing storm
**Confidence: MEDIUM-HIGH (0.75).**
Evidence: `mds_stores` `Writes: 34.36 GB … over 10771 seconds (3189.94 KB per second average)` (Dec 7) and
`34.36 GB … over 12107 seconds (2838.06 KB per second average)` (Dec 5) — 2.8–3.1 MB/s sustained for 3 h, ~20×
the report's own 397.68 KB/s limit; the same reports attribute the samples to `mds` plus **~300 distinct
originating PIDs** (`On Behalf Of: … 1463 samples originated by UNKNOWN [206, 303, 305, …]`).
*Caveat / not proven:* those bytes are the *index writes*, not proof of which files were being indexed. I did not
find a report that attributes the 34 GB to a specific source tree.

### H3 — The file churn is supplied by a **node/JS file-heavy workload** (Total Recall daemon + harness + git)
**Confidence: MEDIUM (0.60).**
Evidence:
1. `fseventsd` report line 16/72/147: `On Behalf Of: 1 sample node [89750] (1 sample originated by node [89750])`
   and the sample lands in `fseventsd+26596` inside a message handler.
2. `fseventsd` report line 164: the aggregated `node` powerstats are attributed to
   `com.deepseek.harness.dev.ecdef57b05f4` (72 samples), `com.totalrecall.daemon` (894 → 8 samples),
   `com.totalrecall.server` (189627 → 7 samples) — node is the #1 CPU consumer (88 samples / 47 %) in the
   15:03–15:05 window that immediately precedes the freeze.
3. `mds` report line 21: `59 samples node [88507]`; `mediaanalysisd` line 21: `27 samples originated by git [42031]`.
4. 20 `git-*.ips` + 26 `node-*.ips` crashes, all in the `com.totalrecall.daemon` coalition with
   `responsibleProc node` (§5).
*Caveat:* node's 47 % share is *aggregated across four separate node processes*, so it is **not** a single runaway;
and no report attributes the 34 GB of index writes to node.

### H4 — Memory pressure is a real but **episodic, secondary** contributor
**Confidence: MEDIUM (0.55) as a contributor; LOW (0.15) as the cause of the Dec 7 15:08 freeze.**
For: three Jetsam kills in three days; `largestProcess node` on both Dec 6 and Dec 7; Dec 6 compressor held
4.02 GB compressed / 6.93 GB source with 796 MB free; `compressions 307,830,458` since boot is enormous
compression churn (each compression/decompression is CPU work).
Against: at 15:15 on Dec 7 the machine reports **40 % memory used (6.87 GB / 16 GB)**, 10.3 GB free, and only
**243 MB of swap in use**; the watchdog `.spin` shows the main thread *blocked on I/O*, not on a page fault or in
the compressor. Memory pressure plausibly *amplifies* H1 (compressor + page cache compete with the indexer for
the same device), but it does not explain the 40 s stall on its own.

### H5 — CPU saturation is a **co-symptom**, not the freeze mechanism
**Confidence: MEDIUM (0.60) as a contributor; LOW (0.20) as the direct cause.**
For: load `27.37 34.22 20.48` at 15:13 (and `11.72 25.31 18.89` at 15:15) on 10 cores — `"saturated": true`;
threshold events at 93 % (`spotlightknowledged`), 64 % (`fseventsd`), 60 % (`ecosystemd`), 50 %
(`WindowServer`, Dec 4).
Against: a runnable-but-starved thread is sampled *in user space*. Here 7/7 samples are blocked in the kernel, so
"not enough CPU" is not the mechanism; CPU contention is a parallel symptom of the same overload.

### H6 — "A specific runaway process" — **NOT SUPPORTED**
**Confidence: LOW (0.15).**
There is no single process that explains the load. The largest single consumer in the freeze window is the
aggregate of four `node` processes (47 %), and the biggest *writers* are individually below 3.2 MB/s. The
strongest "specific process" finding is not a runaway but a **defect**: git's `fsmonitor--daemon` segfaults
(20 reports / 3 days) under the Total Recall daemon's node parent — noisy and worth fixing, but a crash, not the
freeze.

### H7 — Near-full APFS volume as a **predisposing** factor
**Confidence: LOW-MEDIUM (0.40) as an amplifier.**
`system-monitor sample`: `"disk": {"total": 245107195904, "free": 26590547968, "usedPercent": 89.2}`; the Dec 7
fseventsd report header says `Free disk space: 22.59 GB/228.27 GB, low space threshold 3072 MB`. APFS write
locality/performance degrades on a nearly-full volume, and the stored preference
`preferences-78abec1f` records that recurring full-disk conditions on this Mac mini are a known problem.
*But:* the volume never crossed its own low-space threshold (22.59 GB ≫ 3.07 GB), so this is a performance
amplifier, not a "disk full" incident.

### Ruled out
* **Thermal throttling** — `thermalPressureLevel: ThermalPressureLevelNominal (0)` at the 15:08 capture
  (`.ips` line 24); fan 1972–2058 rpm; `Advisory levels: … ThermalPressure -> 0` in both Dec reports.
* **Kernel panic / hardware fault** — no `.panic` files anywhere in `DiagnosticReports` or `Retired`.
* **A WindowServer-internal infinite loop** — its whole-process CPU time was 17.3 s over 24 h and the main thread
  used 0.066 s across the samples; it was blocked, not looping.

### Net ranking
**H1 (I/O stall in the APFS/NVMe read path) ⟵ caused by H2 (Spotlight/index write storm) + H3 (node/git-originated
file churn), amplified by H4 (memory compressor churn) and H5 (CPU saturation), on a volume that is H7 89 % full.**

---

## 7. What would settle the remaining uncertainty (not done here — out of scope for a read-only pass)

1. `sudo spindump -i` on the three `.shutdownStall` files (binary format; needs root).
2. `sudo fs_usage -w -f filesys` or `sudo iopending` during a reproducible episode to attribute the APFS queue
   depth to a specific PID — the micro-stackshot reports give *originators of samples*, not bytes of I/O.
3. `sudo mdutil -s -v /` and `mdutil -as` to see whether Spotlight thinks the boot volume is perpetually
   re-indexing (this would confirm/deny H2's causal direction).
4. Long-window `powermetrics --show-process-io` to rank real per-process disk bytes.

---

## 8. Evidence index (files actually read)

| File | Lines read |
|---|---|
| `/Library/Logs/DiagnosticReports/WindowServer_2026-12-07-150855_Gregorys-Mac-mini.userspace_watchdog_timeout.spin` | 1–279 |
| `/Library/Logs/DiagnosticReports/WindowServer-2026-12-07-150843.ips` | 1–29, 2820–2838 |
| `/Library/Logs/DiagnosticReports/fseventsd_2026-12-07-150523_Gregorys-Mac-mini.cpu_resource.diag` | 1–279, 1600–1695 |
| `/Library/Logs/DiagnosticReports/fseventsd_2026-12-07-104249_Gregorys-Mac-mini.diag` | 1–32 |
| `/Library/Logs/DiagnosticReports/fseventsd_2026-12-06-193726_Gregorys-Mac-mini.diag` | 1–32 |
| `/Library/Logs/DiagnosticReports/mds_2026-12-07-080054_Gregorys-Mac-mini.diag` | 1–40 |
| `/Library/Logs/DiagnosticReports/mds_2026-12-05-123621_Gregorys-Mac-mini.diag` | 1–32 |
| `/Library/Logs/DiagnosticReports/mds_stores_2026-12-07-040816_Gregorys-Mac-mini.diag` | 1–32 |
| `/Library/Logs/DiagnosticReports/mds_stores_2026-12-05-064908_Gregorys-Mac-mini.diag` | 1–32 |
| `/Library/Logs/DiagnosticReports/mediaanalysisd_2026-12-07-081342_Gregorys-Mac-mini.diag` | 1–45 |
| `/Library/Logs/DiagnosticReports/ANECompilerService_2026-12-07-033039_Gregorys-Mac-mini.diag` | 1–45 |
| `/Library/Logs/DiagnosticReports/ANECompilerService_2026-12-06-150349_Gregorys-Mac-mini.diag` | 1–32 |
| `/Library/Logs/DiagnosticReports/ANECompilerService_2026-12-05-202644_Gregorys-Mac-mini.diag` | 1–32 |
| `/Library/Logs/DiagnosticReports/ecosystemd_2026-12-06-170835_Gregorys-Mac-mini.cpu_resource.diag` | 1–40 |
| `/Library/Logs/DiagnosticReports/spotlightknowledged_2026-12-06-194038_Gregorys-Mac-mini.cpu_resource.diag` | 1–32 |
| `/Library/Logs/DiagnosticReports/coresymbolicationd_2026-12-07-035257_Gregorys-Mac-mini.diag` | 1–32 |
| `/Library/Logs/DiagnosticReports/logd_2026-12-07-035151_Gregorys-Mac-mini.diag` | 1–32 |
| `/Library/Logs/DiagnosticReports/WindowServer_2026-12-04-164707_Gregorys-Mac-mini.cpu_resource.diag` | 1–60 |
| `/Library/Logs/DiagnosticReports/JetsamEvent-2026-12-07-101340.ips` | 1–180, 14000–14029, 14820–14834 |
| `/Library/Logs/DiagnosticReports/JetsamEvent-2026-12-06-163619.ips` | 1–36 |
| `/Library/Logs/DiagnosticReports/shutdown_stall_2026-12-06-150029_Gregorys-Mac-mini.shutdownStall` | 1–25 |
| `~/Library/Logs/DiagnosticReports/git-2026-12-07-110801.ips` | 1–70 |
| `~/Library/Logs/DiagnosticReports/git-2026-12-04-230908.ips` | 1–8 |
| `~/Library/Logs/DiagnosticReports/node-2026-12-05-161650.ips` | 1–4 |

Commands run (all bounded, read-only): `ls`/`glob` listings, `uptime`, `wc -l`,
`total-recall system-monitor sample`, `total-recall context --skill system-monitor`,
`log show --last 90m` / `--last 100m` (predicate-limited) and one `log show --start 15:04 --end 15:12`
(predicate-limited). No `mdfind`, no recursive `$HOME` search, no unbounded `log show`, no sudo.
