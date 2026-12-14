# build-ledger.jq — authoritative Lesson Review ledger for both brains (task-2, queue-ops)
# Input:  -n --slurpfile g raw/global-tasks.json --slurpfile p raw/project-tasks.json
#              --slurpfile cwdmap raw/lesson-review-cwd.json
# Output: ledger.json on stdout
# Every row is derived from real `total-recall task show <slug>` read-back captured in raw/*.json.

def parse_ts:
  if . == null then null
  else (sub("\\.[0-9]+Z$"; "Z") | try fromdateiso8601 catch null) end;

def err_class($e):
  if ($e // "") == "" then "none"
  elif ($e | test("Lessons needs an explicit Metaharness model approved")) then "model-profile-missing"
  elif ($e | test("Plugin meta-harness is inactive")) then "plugin-inactive"
  elif ($e | test("held for host capacity \\(load-per-core-limit\\)")) then "capacity-hold-load-per-core"
  elif ($e | test("held for host capacity \\(managed-job-limit\\)")) then "capacity-hold-managed-job"
  elif ($e | test("held for host capacity")) then "capacity-hold-other"
  elif ($e | test("Configure gap\\.agent and gap\\.workspace")) then "skill-gap-config-missing"
  elif ($e | test("machine-wide lock")) then "code-quality-lock-held"
  elif ($e | test("code-quality")) then "code-quality-gate-failed"
  elif ($e | test("does not exist in index")) then "landing-apply-failed"
  elif ($e | test("^Metaharness job request-")) then "metaharness-job-nonterminal-result"
  elif ($e | test("out of quota until")) then "quota-hold-multiday"
  else "other" end;

def repo_name($p):
  if ($p // "") == "" then null else ($p | split("/") | .[-1]) end;

def owning_repo($t; $cwdmap):
  ($t.payload.cwd // "") as $c
  | if $c != "" then {path: $c, name: (repo_name($c)), source: "payload.cwd"}
    elif ($cwdmap[$t.slug] // "") != "" then
      {path: $cwdmap[$t.slug], name: (repo_name($cwdmap[$t.slug])), source: "lesson-review transcript cwd"}
    elif $t.brain == "project" then
      {path: "/Users/gregoryiteen/github/total-recall", name: "total-recall",
       source: "project brain owner (payload records no cwd)"}
    else {path: null, name: null, source: "not determinable from task envelope"} end;

def row($cwdmap):
  . as $t
  | ($t.created_at // $t.created // $t.origin.created_at // $t.updated_at // $t.updated) as $created
  | (($created | parse_ts)) as $epoch
  | (if $epoch == null then null else ((now - $epoch) / 60 | floor) end) as $age
  | (if $age == null then "unknown" elif $age < 30 then "lt_30_min" else "gte_30_min" end) as $bucket
  | (err_class($t.last_error)) as $cls
  | (["lesson-review", "lesson-fix", "skill-engineering", "rule-concise"] | index($t.category // "")) as $is_lesson_work
  | {
      brain: $t.brain,
      slug: $t.slug,
      executor: ($t.executor // "none"),
      status: $t.status,
      category: ($t.category // "none"),
      lesson_work: ($is_lesson_work != null),
      created_at: $created,
      age_minutes: $age,
      age_bucket: $bucket,
      retry_count: ($t.retry_count // 0),
      retry_at: ($t.retry_at // null),
      last_error_class: $cls,
      last_error_excerpt: ((($t.last_error // "") | gsub("\\s+"; " "))[0:200]),
      owning_repo: owning_repo($t; $cwdmap),
      intent_excerpt: ((($t.intent // "") | gsub("\\s+"; " "))[0:150]),
      disposition: (
        if ($is_lesson_work | not) then "out-of-scope-of-30m-rule"
        elif $bucket == "gte_30_min" then "cancel-and-rereview-current-code"
        elif $t.status == "pending" then "execute-as-is"
        else "retry-in-place" end),
      disposition_blockers: (
        (if $is_lesson_work and $bucket == "gte_30_min" then ["T1 automatic cancel/re-review capability not live (lead task-1)"] else [] end)
        + (if $t.retry_at != null then ["task carries retry_at hold: \($t.retry_at)"] else [] end)
        + (if $cls == "model-profile-missing" then ["installed runtime v3.52.24 lacks the committed lesson-models fix (STALE-02)"] else [] end)
        + (if $cls == "plugin-inactive" then ["Metaharness plugin inactive/disabled (STALE-04)"] else [] end)
        + (if ($cls | startswith("capacity-hold")) then ["Metaharness host-capacity hold"] else [] end)
        + (if $cls == "quota-hold-multiday" then ["multi-day lesson-fix quota hold (REACTIVE-HOLDS-01 HOLD-03)"] else [] end)
        + (if $cls == "skill-gap-config-missing" then ["skill-manager gap.agent/gap.workspace unset"] else [] end)
        + (if ($cls | startswith("code-quality")) then ["code-quality gate/landing failure"] else [] end)
        + (if $cls == "landing-apply-failed" then ["landing apply failed on missing project docs in index"] else [] end))
    };

($g[0] | map(. + {brain: "global"})) as $grows
| ($p[0] | map(. + {brain: "project"})) as $prows
| ($cwdmap[0]) as $cm
| (($grows + $prows) | map(row($cm)) | sort_by(.brain, .status, .category, (-(.age_minutes // 0)))) as $rows
| {
    generated_at: (now | todateiso8601),
    generated_by: "queue-ops (team task-2)",
    reference_epoch: now,
    purpose: "Authoritative ledger of every pending and failed Lesson Review work item in both brains",
    stale_rule: {
      rule: "LESSON-STALE-30M-01",
      statement: "Any Lesson Review work item older than 30 minutes is stale: cancel and re-review against the current code. Until the T1 capability is live, no item may be cancelled.",
      threshold_minutes: 30
    },
    sources: {
      global_brain_dir: "/Users/gregoryiteen/.agent/skills/total-recall",
      global_queue_dir: "/Users/gregoryiteen/.agent/skills/total-recall/scheduler/queue",
      project_brain_dir: "/Users/gregoryiteen/github/total-recall/.agent/skills/total-recall",
      project_queue_dir: "/Users/gregoryiteen/github/total-recall/.agent/skills/total-recall/scheduler/queue",
      commands: [
        "total-recall lessons status --global   (global brain, captured raw/global-lessons-status.json)",
        "total-recall lessons status            (project brain, captured raw/project-lessons-status.json)",
        "total-recall task list --status pending (both brains; slugs captured raw/*-pending-slugs.txt)",
        "total-recall task show <slug>          (98 global + 27 project read-backs; raw/global-tasks.json, raw/project-tasks.json)"
      ],
      read_back_counts: {
        global_pending_slugs: ($g[0] | map(select(.status == "pending")) | length),
        global_failed_slugs: ($g[0] | map(select(.status == "failed")) | length),
        project_pending_slugs: ($p[0] | length),
        project_failed_slugs: ($p[0] | map(select(.status == "failed")) | length)
      }
    },
    queue_audit: {
      note: "lessons status reports lesson-scoped executors only; the queue itself holds more failed items.",
      global: {
        lessons_status_pending: 5,
        lessons_status_failed: 93,
        queue_readback_pending: ($g[0] | map(select(.status == "pending")) | length),
        queue_readback_failed: ($g[0] | map(select(.status == "failed")) | length),
        failed_not_counted_by_lessons_status: ($g[0] | map(select((.status == "failed") and (.category != "lesson-review") and (.category != "lesson-fix") and (.category != "skill-engineering"))) | map(.slug))
      },
      project: {
        lessons_status_pending: 26,
        lessons_status_failed: 0,
        queue_readback_pending: ($p[0] | length),
        queue_readback_failed: ($p[0] | map(select(.status == "failed")) | length),
        pending_not_counted_by_lessons_status: ($p[0] | map(select(.category != "lesson-review" and .category != "lesson-fix" and .category != "skill-engineering")) | map(.slug))
      }
    },
    counts: {
      total_items: ($rows | length),
      by_brain: ($rows | group_by(.brain) | map({key: .[0].brain, value: {total: length,
        pending: (map(select(.status == "pending")) | length),
        failed: (map(select(.status == "failed")) | length)}}) | from_entries),
      by_status: ($rows | group_by(.status) | map({key: .[0].status, value: length}) | from_entries),
      by_category: ($rows | group_by(.category) | map({key: .[0].category, value: length}) | from_entries),
      by_executor: ($rows | group_by(.executor) | map({key: .[0].executor, value: length}) | from_entries),
      by_error_class: ($rows | group_by(.last_error_class) | map({key: .[0].last_error_class, value: length}) | from_entries),
      by_retry_count: ($rows | group_by(.retry_count) | map({key: (.[0].retry_count | tostring), value: length}) | from_entries),
      by_age_bucket: ($rows | group_by(.age_bucket) | map({key: .[0].age_bucket, value: length}) | from_entries),
      by_disposition: ($rows | group_by(.disposition) | map({key: .[0].disposition, value: length}) | from_entries),
      owning_repo_resolved: ($rows | map(select(.owning_repo.name != null)) | length),
      owning_repo_unresolved: ($rows | map(select(.owning_repo.name == null)) | length),
      lesson_work_items: ($rows | map(select(.lesson_work)) | length),
      non_lesson_items: ($rows | map(select(.lesson_work | not)) | length),
      held_by_retry_at: ($rows | map(select(.retry_at != null)) | length)
    },
    age_buckets_detail: {
      lt_30_min: ($rows | map(select(.age_bucket == "lt_30_min") | .slug)),
      gte_30_min: ($rows | map(select(.age_bucket == "gte_30_min") | .slug))
    },
    rows: $rows
  }
