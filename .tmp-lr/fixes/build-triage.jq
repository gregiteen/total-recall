# T4 ledger generator: one row per failed lesson-fix / skill-gap / lesson-review queue row.
# Input: the raw `total-recall lessons status --global` JSON captured at 2026-12-08T00:45Z.
def cwdOf($slug):
  {
    "lesson-fix-41ae893e6e571698": "portfolio-site",
    "lesson-fix-60b8539dae9b7b73": "tr-plugin-git",
    "lesson-fix-80a666e03d76a2b1": "tr-plugin-git",
    "lesson-fix-af6515b134a2ed00": "total-recall",
    "lesson-fix-cfd2f34b1587e6ab": "portfolio-site",
    "lesson-fix-a9e02b6a2801daa2": "portfolio-site",
    "lesson-fix-c81df1706b93cbbd": "gro-crm"
  }[$slug] // "total-recall";

def cls($e; $slug):
  if ($e | test("approved in the AI Models")) then
    { id: "A", name: "lesson-runtime-no-model",
      rootCause: "resolveLessonRuntime finds no Metaharness model approved in the AI Models total-recall/lessons profile, so the review/fix never dispatches.",
      owner: "total-recall (src/core lesson runtime)",
      disposition: "owning-repo defect (T1/lead): runtime fix; re-queue once the corrected Core is live. Not re-run in bulk per lead instruction." }
  elif ($e | test("Plugin meta-harness is inactive")) then
    { id: "B", name: "meta-harness-inactive",
      rootCause: "Project-brain plugin_record for meta-harness carried runtime_enabled:false, which overrides the shared (global) setting runtime_enabled:true (src/core/plugin-state.mjs:28-51).",
      owner: "project brain of " + cwdOf($slug),
      disposition: "fixed: lead cleared the overrides with `plugin on meta-harness --clear`; project-manager status no longer reports Metaharness disabled. Re-queue after T1's runtime fix." }
  elif ($e | test("held for host capacity \\(load-per-core-limit\\)")) then
    { id: "C1", name: "hold-load-per-core",
      rootCause: "Host load per core stayed above the configured admission limit when the job was admitted.",
      owner: "tr-plugin-meta-harness (capacity admission)",
      disposition: "transient: the durable queue retries automatically when capacity returns; no repair needed." }
  elif ($e | test("held for host capacity \\(managed-job-limit\\)")) then
    { id: "C2", name: "hold-managed-job",
      rootCause: "Managed-job slot limit was reached when the job was admitted.",
      owner: "tr-plugin-meta-harness (capacity admission)",
      disposition: "transient: retries automatically when a managed-job slot frees; no repair needed." }
  elif ($e | test("check is already running")) then
    { id: "C3", name: "cq-lock-contention",
      rootCause: "A landing gate run found the machine-wide code-quality lock held by another check (deliberate single-run lock).",
      owner: "tr-plugin-code-quality (machine-wide lock)",
      disposition: "transient: re-run once the lock frees. Lock contention is by design, not a defect." }
  elif ($e | test("memory-package|dist-freshness")) then
    { id: "C4", name: "cq-gate-fail",
      rootCause: "The landing worktree's code-quality gate failed: memory-package and dist-freshness errors, and the test check was stopped as host-overloaded.",
      owner: "owning repo of that landing (see audit trail)",
      disposition: "owning-repo defect: the gate must pass in the owning repo before landing; the overloaded test stop is environmental and re-runs." }
  elif ($e | test("does not exist in index")) then
    { id: "C5", name: "git-index-missing",
      rootCause: "Applying the job to the remote default branch used docs/projects/in-progress/PORTFOLIO_CAREER_PLATFORM/* paths that are absent from the index.",
      owner: "portfolio-site (docs landing)",
      disposition: "owning-repo defect: the docs set must exist in the index before the landing applies; needs owner-side landing repair, not a retry." }
  elif ($e | test("Directly in a session opened")) then
    { id: "C6", name: "agy-worktree-resume",
      rootCause: "agy resume was attempted after the previous temporary Metaharness worktree path was deleted, so the saved conversation bound to a missing directory.",
      owner: "tr-plugin-meta-harness",
      disposition: "owning-repo defect: repair agy resume to recreate/reuse the worktree path or start a fresh conversation in the active checkout (direct Metaharness work, lead)." }
  elif ($e | test("Configure gap.agent")) then
    { id: "D", name: "skill-gap-unconfigured",
      rootCause: "The skill-manager plugin record had no usable gap config; gap.agent dsh is also outside the included-plan harnesses and the submission guard / included-usage policy blocked the dispatch.",
      owner: "tr-plugin-skill-manager (gap config) + tr-plugin-meta-harness (admission)",
      disposition: "repaired at three owners: gap.agent/gap.workspace configured (codex/agy + workspace), submission guard admits the declared migration-pending producer, included-usage policy enabled with `included-enforce`. Executor now reaches real dispatch." }
  else { id: "Z", name: "other", rootCause: "unclassified", owner: "unknown", disposition: "needs manual classification" } end;

.queue.failedTasks as $rows
| ($rows | map(. + { c: cls(.last_error; .slug) })) as $classified
| {
    generatedAt: "2026-12-08T00:56Z",
    source: "total-recall lessons status --global (failedTasks), captured 2026-12-08T00:45Z",
    brainDir: .brainDir,
    queue: { pending: .queue.pending, inProgress: .queue.inProgress, failedCount: .queue.failedCount, cancelled: .queue.cancelled },
    counts: {
      total: ($classified | length),
      A_lesson_runtime_no_model: ($classified | map(select(.c.id == "A")) | length),
      B_meta_harness_inactive: ($classified | map(select(.c.id == "B")) | length),
      C1_hold_load_per_core: ($classified | map(select(.c.id == "C1")) | length),
      C2_hold_managed_job: ($classified | map(select(.c.id == "C2")) | length),
      C3_cq_lock_contention: ($classified | map(select(.c.id == "C3")) | length),
      C4_cq_gate_fail: ($classified | map(select(.c.id == "C4")) | length),
      C5_git_index_missing: ($classified | map(select(.c.id == "C5")) | length),
      C6_agy_worktree_resume: ($classified | map(select(.c.id == "C6")) | length),
      D_skill_gap_unconfigured: ($classified | map(select(.c.id == "D")) | length)
    },
    rows: ($classified | map({
      slug,
      kind: (.slug | if startswith("skill-gap") then "skill-gap" elif startswith("lesson-review") then "lesson-review" else "lesson-fix" end),
      status: "failed",
      retryCount: .retry_count,
      errorClass: .c.name,
      errorClassId: .c.id,
      lastError: (.last_error | .[0:300]),
      rootCause: .c.rootCause,
      owningRepo: .c.owner,
      disposition: .c.disposition
    }))
  }
