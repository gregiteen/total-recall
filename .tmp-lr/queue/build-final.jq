# build-final.jq — final disposition of every baseline ledger row after T1 went live.
# Usage:
#   jq -n --slurpfile L ledger.json --slurpfile g raw/after-originals-global.json \
#         --slurpfile p raw/after-originals-project.json --slurpfile rc raw/after-rule-concise.json \
#         --rawfile cur raw/cur-global-pending-slugs.txt -f build-final.jq

def pending_list: ($cur | split("\n") | map(select(length > 0)));

def final_of($slug):
  (($rc[0] | map(select(.slug == $slug)) | .[0].status)
   // ($g[0] | map(select(.slug == $slug)) | .[0].status)
   // ($p[0] | map(select(.slug == $slug)) | .[0].status)
   // "not-found");

def updated_of($slug):
  (($rc[0] | map(select(.slug == $slug)) | .[0].updated_at)
   // ($g[0] | map(select(.slug == $slug)) | .[0].updated_at)
   // ($p[0] | map(select(.slug == $slug)) | .[0].updated_at)
   // null);

def terminal_of($status): (["completed", "cancelled", "failed"] | index($status)) != null;

def audit_of($slug):
  if ($slug | startswith("lesson-fix")) then "\($slug)-audit1" else null end;

($L[0]) as $ledger
| (pending_list) as $pend
| ($ledger.rows | map(
    . as $r
    | (final_of($r.slug)) as $fin
    | {
        brain: $r.brain,
        slug: $r.slug,
        category: $r.category,
        executor: $r.executor,
        baseline_status: $r.status,
        baseline_error_class: $r.last_error_class,
        baseline_age_minutes: $r.age_minutes,
        final_status: $fin,
        final_updated_at: updated_of($r.slug),
        terminal: terminal_of($fin),
        audit_task: audit_of($r.slug),
        audit_task_queued: (audit_of($r.slug) != null and ($pend | index(audit_of($r.slug)) != null))
      })) as $rows
| {
    generated_at: (now | todateiso8601),
    baseline_ledger_generated_at: $ledger.generated_at,
    baseline_rows: ($ledger.rows | length),
    note: "Final state read back after T1 (30-minute archive sweep) went live in the daemon at 2026-12-08T00:52-00:54Z.",
    transitions: {
      by_final_status: ($rows | group_by(.final_status) | map({key: .[0].final_status, value: length}) | from_entries),
      by_brain: ($rows | group_by(.brain) | map({key: .[0].brain, value: (group_by(.final_status) | map({key: .[0].final_status, value: length}) | from_entries)}) | from_entries),
      by_baseline_error_class: ($rows | group_by(.baseline_error_class) | map({key: .[0].baseline_error_class, value: (group_by(.final_status) | map({key: .[0].final_status, value: length}) | from_entries)}) | from_entries)
    },
    terminal_coverage: {
      terminal: ($rows | map(select(.terminal)) | length),
      non_terminal: ($rows | map(select(.terminal | not)) | length),
      non_terminal_rows: ($rows | map(select(.terminal | not) | {brain, slug, category, executor, final_status}))
    },
    audit_work_queued: {
      per_item_lesson_fix_audits: ($rows | map(select(.audit_task_queued)) | length),
      batch_tasks_in_pending: ($pend | map(select(startswith("lesson-audit-batch-"))) | length),
      pending_total: ($pend | length)
    },
    rows: $rows
  }
