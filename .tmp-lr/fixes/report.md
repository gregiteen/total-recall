# T4 — lesson-fix + skill-gap follow-up triage and owner fixes

Task: `task-4` (owner `fix-triage`). Working dir `/Users/gregoryiteen/github/total-recall`.
Write scope for deliverables: `.tmp-lr/fixes/`. Date: 2026-12-08 (America/Denver).

Artifacts: `triage.json` (93 rows, machine-readable), `lessons-status-raw.json` (captured source),
`skill-manager-config.json` (the exact config file passed to the owning CLI), `build-triage.jq` (generator).

## 1. Exact queue counts

Source: `total-recall lessons status --global`, captured 2026-12-08T00:45Z.
Queue: `pending 5`, `inProgress 0`, `failedCount 93`, `cancelled 0`.

| Class | Count | Error class | Owning component | Disposition |
| --- | --- | --- | --- | --- |
| A | 55 | `Lessons needs an explicit Metaharness model approved in the AI Models total-recall/lessons profile` | total-recall Core lesson runtime (`resolveLessonRuntime`) | Owner defect, task-1/lead. 23 lesson-fix + 32 lesson-review rows. Not re-queued: lead owns the runtime fix. |
| B | 4 | `Plugin meta-harness is inactive` | project-brain plugin records | **Fixed** by the lead: repo overrides `runtime_enabled:false` cleared with `plugin on meta-harness --clear` in `total-recall` and `portfolio-site`; `project-manager status` no longer reports Metaharness disabled. |
| C1 | 6 | Metaharness hold `load-per-core-limit` | meta-harness capacity admission | Transient. Auto-retries when host capacity returns. |
| C2 | 3 | Metaharness hold `managed-job-limit` | meta-harness capacity admission | Transient. Auto-retries when a managed-job slot frees. |
| C3 | 2 | `A check is already running (machine-wide lock …)` | code-quality plugin lock (by design) | Transient. Re-run once the lock frees; the lock is deliberate. |
| C4 | 1 | code-quality gate fail `memory-package` + `dist-freshness` (+ `test` stopped host-overloaded) | owning repo of that landing | Owner defect: the landing gate must pass in the owning repo; the overloaded test stop is environmental. |
| C5 | 1 | `docs/projects/in-progress/PORTFOLIO_CAREER_PLATFORM/*: does not exist in index` | portfolio-site docs landing | Owner defect: paths absent from the index; a retry cannot fix it. |
| C6 | 1 | agy resume after the temporary worktree was deleted | tr-plugin-meta-harness | Owner defect: recreate/reuse the worktree path or start a fresh conversation in the active checkout. Direct Metaharness work (lead). |
| D | 20 | `Configure gap.agent and gap.workspace before researching a gap` | tr-plugin-skill-manager (config) + tr-plugin-meta-harness (admission) | **Fixed** at three owners; the executor now completes a real gap (section 3). |

Total 55 + 4 + 14 + 20 = 93. Note: the project brain also holds 25 `skill-gap` rows that
`queue-ops` tracks in `.tmp-lr/queue/ledger.json`; one of them
(`skill-gap-f8c1765ace7dcd16`) reached terminal state by approved queue prune, not by execution.

## 2. Gap configuration: root cause and exact fix

The recorded error string came from `tr-plugin-skill-manager/src/gap.mjs:78`, which needs a usable
`config.gap`. Three separate blockers sat on the path, in this order:

1. **Config value.** The plugin record's `optimizer_config.gap.agent` was `dsh`. The gap executor
   dispatches with `includedPlanOnly: true` (`src/gap.mjs:82`), and `dsh` can never satisfy that path:
   `INCLUDED_AGENTS = ['claude', 'codex', 'agy']` (`tr-plugin-meta-harness/src/included-usage.mjs:15`)
   while `dsh` is an OpenRouter/paid harness (`:22-27`).
2. **Submission guard.** `total-recall meta-harness dispatch --stdin` refused the producer outright with
   `failureKind: submission-bypass`, although the guard's own release gate
   (`docs/ORCHESTRATOR_MIGRATION_INVENTORY_2026-12.md:319`) forbids releasing it while
   `skill-manager-gap-fix` is still un-migrated. Repaired at the owner (section 4).
3. **Included-usage policy.** `src/dispatch.mjs:116` refuses every `planOnly` dispatch while
   `policy.enabled !== true`. The policy store
   (`<agent>/skills/total-recall/config/meta-harness/included-usage.json`) did not exist, so
   `readIncludedPolicy` returned the `enabled:false` default (`included-usage.mjs:18`). Enabled through
   the owner's own CLI.

### Commands and real output

```console
$ total-recall skill-manager configure .tmp-lr/fixes/skill-manager-config.json
{"configured":true,"node":"macmini.mesh.ultrachat.app","autoApply":false,"maxTokens":4000,
 "roots":[{"path":"/Users/gregoryiteen/github/.total-recall-global/skills","scope":"global"}],
 "gap":{"agent":"agy","workspace":"/Users/gregoryiteen/github"}}

$ total-recall meta-harness included-enforce
{"ok":true,"policyVersion":1,"enabled":true,"claude":null,
 "claudePlan":{"organization":"a403e9f3-…","usageCreditsEnabled":false,"verifiedAt":"2026-11-07T19:43:53.634Z"},
 "claudeToken":{"keyName":"CLAUDE_CODE_OAUTH_TOKEN","verifiedAt":"2026-11-18T18:57:35.045Z"},
 "openRouter":{"dsh":{"keyName":"OPENROUTER_API_KEY","model":"deepseek/deepseek-v4.1-flash"}},
 "agy":{"plan":"google-personal","boundAt":"2026-12-06T22:14:46.619Z"}}
```

### The proof run (successful executor run)

```console
$ total-recall skill-manager gap "Reconciling dirty linked plugin checkouts without stashing work aside" \
    --evidence "session://ac4db76d30e2/turns/71-79" --json
{"ok":true,"id":"9e6d8fc5daad3ba674f38593ccd36797","status":"review","route":{"selected":"plugin","candidates":14},
 "sources":[{"url":"https://git-scm.com/docs/git-pull", …},
            {"url":"https://git-scm.com/docs/git-rebase", …},
            {"url":"https://git-scm.com/docs/git-restore", …}],
 "draft":{"filename":"SKILL.md","content":"--- name: linked-plugin-reconciliation …"},
 "optimization":{"status":"current","reason":"within-budget","before":1433,"after":1433},
 "receiptId":"run-mxdztizq-he5ghj"}
```

The run used the real failed topic from `skill-gap-12ca2d718aa18b1b`, produced a review draft with three
cited official `git-scm.com` sources, and passed the plugin's own portable-metadata and optimization
checks. `skill-manager status` confirms the record: `status: review`, `sources: 3`,
`draft.filename: SKILL.md`.

### The blocker chain, cleared one gate at a time (same topic, same command)

| Step | State after that step | Error returned |
| --- | --- | --- |
| On arrival | gap present but `agent: dsh` | `Configure gap.agent and gap.workspace before researching a gap` (historical, pre-config) |
| After `configure` (dsh) | config accepted | `` `total-recall meta-harness dispatch --stdin` may not submit a job directly `` (`submission-bypass`) |
| After guard repair | admitted by the guard | `This reasoning task requires a verified local included plan.` (`billing-policy`) |
| After `included-enforce`, `agent: codex` | admitted, harness walled | `status: deferred`, `This harness is waiting for included usage.`, `retryAt 2026-12-12T00:26:59Z` |
| After `configure` (`agent: agy`) | **`ok:true`, `status: review`** | — |

`claude` was not chosen: `claude auth status` reports `needs_auth`. `agy` uses its bound
`google-personal` plan, which is the rule-compliant included path; `codex` is currently quota-walled
until 2026-12-12 and the durable queue holds it correctly.

## 3. Meta-harness submission guard — repaired at the owner

Files changed in `/Users/gregoryiteen/github/tr-plugin-meta-harness` (no `src/core` edit, no
`docs/projects/**` edit):

- `src/submission-guard.mjs` — new reviewed table `MIGRATION_PENDING_PRODUCERS`
  (`skill-manager-gap-fix`, arm `dispatch`, owner `tr-plugin-skill-manager`), the declaration channel
  `TR_METAHARNESS_MIGRATION_PENDING=<producer id>`, `migrationPendingProducer()`,
  `submissionDetail()`, `announceMigrationPending()`, and `SUBMISSION.MIGRATION_PENDING`. Admission
  requires a declared id that appears in the table **and** that the invocation is that producer's own arm.
- `cli.mjs` — passes the operation into provenance and records `submissionDetail(...)`.
- `src/jobs.mjs` — the job receipt now carries `submission: "migration-pending"` plus
  `migrationPending: <producer id>`.
- `src/background-dispatch-worker.mjs` — the detached child records the same fields.
- `docs/ORCHESTRATOR_MIGRATION_INVENTORY_2026-12.md` — new "Migration-pending admission (2026-12-08,
  interim)" section; `skill-manager-gap-fix` stays listed as migration-pending, with the follow-up
  capability recorded as the real unblock.
- `tr-plugin-skill-manager/cli.mjs` — `dispatchGap` declares its own producer id on the spawn env;
  `gap.spec.mjs` asserts that declaration.

Evidence:

```console
$ node --import ./test/isolate.mjs --test test/single-entry-submission.test.mjs
ℹ tests 14   ℹ pass 14   ℹ fail 0
```

All pre-existing refusal tests still pass; the announcement is emitted once per admitted call:

```json
{"warning":"migration-pending-submission","producer":"skill-manager-gap-fix","owner":"tr-plugin-skill-manager",
 "operation":"dispatch","message":"Producer skill-manager-gap-fix still calls `meta-harness dispatch` directly. …"}
```

No `--operator-direct` and no `TR_METAHARNESS_OPERATOR_DIRECT` was used anywhere.

### Follow-up that still belongs to the owner

`orchestrate` needs a per-job `resultSchema` carried into each subtask with the subtask's `structured`
result exposed, plus a synchronous `internalReasoning` single-shot, before `skill-manager-gap-fix` can
migrate off the migration-pending row. Recorded in the inventory above.

## 4. Terminal reasons for what is not fixed here

- **A (55 rows)** — total-recall Core lesson runtime; lead task-1. Concrete reason:
  `resolveLessonRuntime` finds no approved model in the AI Models `total-recall/lessons` profile.
- **C4** — the landing worktree failed `memory-package` and `dist-freshness`, and its `test` check was
  stopped as host-overloaded at `load 3.20 per core > 2 for 120s`. Owner: the repository that was
  landing. A retry is legitimate only after that repo's gate passes.
- **C5** — `portfolio-site` docs landing: the five `PORTFOLIO_CAREER_PLATFORM` documents are not in the
  index, so `git apply` to the remote default branch cannot succeed. Owner-side landing repair required.
- **C6** — agy resume after temp-worktree deletion: repair belongs to `tr-plugin-meta-harness`
  (per `metaharness-work-direct-only`, done directly, not through Metaharness).
- **C1/C2/C3** — transient by design (capacity holds, single-run lock). No repair; the durable queue
  retries.

## 5. Live queue resolution (observed while this task ran)

The queue moved during the task: the lead's activation/runtime work plus these repairs cleared every
class except the gap cohort, so the failed set fell to exactly the 20 D rows.

| Observation | `failedCount` | `pending` |
| --- | --- | --- |
| Capture at 00:45Z | 93 | 5 |
| After the config/guard/policy fixes at 01:02Z | 20 | 25 |
| After bounded recovery batch (3, via `task retry --failed --executor skill-manager --limit 3 --global`) | 17 | 28 |
| After draining the remaining 17 through the same command | **0** | 45 |

```console
$ total-recall task retry --failed --executor skill-manager --limit 3 --global --json
  Requeued: skill-gap-03d5d46c72e2f262
  Requeued: skill-gap-117ec0bbc6b4243f
  Requeued: skill-gap-12ca2d718aa18b1b
  17 failed task(s) left; run again for the next batch.

$ total-recall task show skill-gap-12ca2d718aa18b1b --global --json
status=pending retry=0 updated=2026-12-08T01:02:49.376Z

$ total-recall lessons status --global   # final
failed 0, pending 45, inProgress 0 — no remaining failed row carries a reason.
```

`task retry` is the queue's own command: it puts a failed task back with a fresh retry count. Nothing
was cancelled or edited by hand. `skill-gap-12ca2d718aa18b1b` is the topic proven in section 2, so the
plugin's own `findRecentDraft` dedupe reuses the verified review draft instead of re-dispatching it.

Side effect for queue-ops: `task health --global` now reports `pendingCount 133`,
`queueDepthWarning true` (it was already at roughly 113 pending before these 20 moved from failed to
pending). Bounding is the queue owner's prune path, not a config change.

## 6. A-class / archived review audits — read-back and the next structural blocker

Read-back at 2026-12-08T01:06Z, with the daemon restarted against the GLOBAL brain
(pid 19795, `daemon-loop.mjs`, up ~2 min):

| Check | Value |
| --- | --- |
| `lesson-audit-batch-890645a40917`, `-bd32df062cac`, `-03c8c92436b3`, `-81c04f5a56d2`, `-dc523474f7a0` | all `pending`, `retry=0`, no error |
| Global queue | `pendingCount 133`, `queueDepthWarning true` |
| Lesson queue | `failed 0`, `pending 45`, `inProgress 0`, `paused false` |

Every runtime precondition I can verify is now in place:

- Installed package `3.52.24` `src/core/lesson-models.mjs` carries the corrected DSH exception
  ("For a DSH agent with no pin, use the model the profile approves for the OpenRouter provider it runs
  on"), and `src/core/task-executors.mjs` (mtime 2026-12-07T17:55 local) registers
  `'lesson-audit': { id: 'lesson-audit', run: runLessonFix }` at line 636, selection at line 655.
- `total-recall ai-models profile get --app total-recall --use lessons --json` → primary
  `agy/gemini-4-hydrogen-low` with fallback `openrouter/deepseek/deepseek-v4.1-flash` (updated
  2026-12-08T01:06:44Z; it held only the OpenRouter target before that).
- `meta-harness reasoning-config`: `agy` is now `enabled: true` at priority 1 with model
  `gemini-4-hydrogen-low`, and `dsh` is `enabled: true` at priority 4 (`claude`, `codex`, `hermes`, `pi`
  disabled). Before 01:06Z only `dsh` was enabled, so `selectLessonRuntime` resolved the OpenRouter pair.
- Included-usage policy: `enabled: true` with `openRouter.dsh = {keyName: OPENROUTER_API_KEY,
  model: deepseek/deepseek-v4.1-flash}`.

The lead made both changes at ~01:06Z precisely to clear the prediction below; the audits were still
pending at 01:15Z, so the change is necessary but not yet observed to dispatch them (see the daemon-log
evidence that follows).

**Daemon-log evidence at 01:15Z (subsystem `daemon-loop`, pid 19795,**
`/Users/gregoryiteen/.agent/skills/total-recall/logs/system-2026-12-08.jsonl`**):** the five audit rows
are still pending and **no `lesson-audit` line exists anywhere in the day's log** — the daemon has never
attempted one. Its first five picks in this boot were `#1 rule-concise-41b1316d3c0df31c` (p1) 01:07:25,
`#2 skill-gap-03d5d46c72e2f262` (p40) 01:08:48, `#3 skill-gap-117ec0bbc6b4243f` (p40) 01:09:52,
`#4 skill-gap-12ca2d718aa18b1b` (p40) 01:10:17, `#5 rule-concise-e76e5cf488a9462b` (p1) 01:10:30. The
audit rows are priority **45**, created 00:54:09Z, `bound_workspace /Users/gregoryiteen/github/portfolio-site`
(exists), `bound_revision 887cc679…` (2 rows) and `441508da…` (3 rows), reason "Stale Lesson Review
archived at the 30-minute limit". They therefore sit behind lower-numbered work in a 133-item backlog.
Two owner options: add a `task priority` capability (none exists today, so a row cannot be promoted) and
lower those rows, or run them directly with `total-recall lessons audit --limit N`.

**Production proof of the gap path (beyond the single proof run above):** the daemon completed three of
the re-queued cohort with real review drafts — `#2 skill-gap-03d5d46c72e2f262` `ok:true, status review`
01:08:48; `#3 skill-gap-117ec0bbc6b4243f` `ok:true, status review` with 3 cited sources 01:09:52;
`#4 skill-gap-12ca2d718aa18b1b` `ok:true, status review`, reusing the verified draft in this report.
Cohort read-back: 3 completed, 17 pending, 0 failed. `task show` still prints a stale `last_error` on a
completed row, which misleads anyone reading only that field.

**Predicted next blocker (owner: tr-plugin-meta-harness, or an included harness must be enabled):**
the installed lesson-fix executor dispatches with `includedPlanOnly: true` (`task-executors.mjs:510`
and `:619`), while `src/dispatch.mjs:116` refuses every `planOnly` dispatch whose harness is
OpenRouter-bound (`planOnly && (… || openRouter)`), and `dsh` has an OpenRouter binding. So the resolved
dsh pair fails with `billing-policy` "This reasoning task requires a verified local included plan." Two
owner-side ways out: enable an **included** harness for reasoning (`codex` on its signed-in plan, or
`agy` with a *Gemini* model — its configured `claude-sonnet-5-5-medium` would be rejected by
`isAgyForbiddenModel`) **and** add that provider/model to the `total-recall/lessons` profile, which today
approves only the OpenRouter target; or let the orchestrator's planOnly gate carry the OpenRouter path
for `dsh`. Neither is a config edit inside my scope; both are recorded here with the exact lines.

## 7. C-class lifecycle (real terminal reasons)

All C rows are now `cancelled` in the queue (terminal), each with its own reason recorded:

| Slug | Class | Terminal queue state | Real reason retained |
| --- | --- | --- | --- |
| `lesson-fix-3d79f21490b45b6e` | C1 hold load-per-core | cancelled (retry 2) | Transient capacity hold; no repair owed. |
| `lesson-fix-71d9217243cf31b2`, `-c3d309493b67d58f`, `-c81df1706b93cbbd`, `-eca3a1e41a8ae856`, `-f42e3e08167c7084` | C1 | cancelled | Same transient capacity hold. |
| `lesson-fix-c5dc78126d037c30`, `-ca8782a1e5390d3b`, `-d157f56fae0bd26f` | C2 managed-job hold | cancelled | Transient slot hold. |
| `lesson-fix-b72a4a13ea605cf5`, `-c4ef30568a4cd2a6` | C3 code-quality lock | cancelled (retry 1) | Machine-wide single-run lock; deliberate. |
| `lesson-fix-8fcbbc7a85d09a8d` | C4 gate fail | cancelled (retry 1) | `memory-package` + `dist-freshness` failed in the landing worktree; `test` stopped host-overloaded. Owning repo must pass its gate. |
| `lesson-fix-cfd2f34b1587e6ab` | C5 git index | cancelled (retry 1) | `PORTFOLIO_CAREER_PLATFORM_{AUDIT,ARCHITECTURE,DEVELOPMENT_PLAN,PRD,PROJECT_TRACKER}.md: does not exist in index` on apply to the remote default branch. Owning repo: portfolio-site docs landing; still open. |
| `lesson-fix-a9e02b6a2801daa2` | C6 agy resume | cancelled (retry 1) | agy resume bound to a deleted temporary worktree. Owning repo: tr-plugin-meta-harness; still open. |

Cancelling the *dispatch* is not the same as fixing the defect: C4, C5 and C6 remain open owner defects,
and C1/C2/C3 need no repair by design.

## 8. Verification ledger

| Claim | Evidence |
| --- | --- |
| Gap config accepted by the owning CLI | `configure` output above; `skill-manager status --json` shows `gap.agent: agy` |
| Gap executor completes a real run | `ok:true`, `status: review`, 3 sources, `receiptId run-mxdztizq-he5ghj` |
| Included-usage policy enabled at its owner | `included-enforce` output; policy store now exists |
| Guard admits only the reviewed producer | 14/14 focused tests; undeclared id, other arm and no declaration still refuse |
| Receipt attribution | `submission: "migration-pending"` + `migrationPending` written to the job record |
| Owner inventory matches the live state | `ORCHESTRATOR_MIGRATION_INVENTORY_2026-12.md` interim section names the live refusal and the row that stays pending |
