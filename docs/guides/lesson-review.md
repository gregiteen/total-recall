# Local lesson review

Total Recall hands off each completed turn for review and checks for unfinished
turns at session end. The hook saves the evidence and wakes the local daemon.
If the daemon is busy or no approved harness has capacity, the evidence stays
queued. The ingest fallback groups older turns from harnesses without native hooks.

The operator pins each harness and model with
`total-recall meta-harness reasoning-config` and approves model IDs in the AI
Models profile `total-recall/lessons`. Reviews, follow-up fixes and skill gap
drafts require an explicitly approved model. Eligible harnesses are tried in
priority order under the existing included-usage policy.

A turn is something the person typed. Hook output, `<system-reminder>` text,
slash-command output, interruption notes, compaction summaries, Codex
instruction blocks and automatic goal checks are kept as context but never
count. The review passes visible chat and fixed tool outcomes to the reviewer
in byte-bounded requests. Raw tool output and injected context stay out.

When every eligible reviewer is out of capacity, `lessons status` displays the
hold and the daemon tries again after the earliest reported reset or a short
retry interval. When a follow-up cannot launch on any approved harness, the
worker defers that follow-up while review work remains eligible.

`total-recall lessons tick` reads hook JSON from stdin. Claude and Codex supply
`session_id` and `transcript_path`. Hermes supplies conversation history. The Pi
extension supplies branch messages. Use `lessons session-end` to queue the last
partial range. Use `lessons scan` for locally ingested sessions.

Each task has a fixed transcript snapshot, a session id and a turn range. The
session cursor advances after the task is persisted. A repeated hook does not
queue the range twice. Failed reviews remain visible in the task queue. Local
lesson reviews and their skill requests run on followers as well as leaders.

The existing hook installer adds observers for Claude, Codex, Cursor,
Antigravity, DSH, Hermes and Pi. Native trust or hook approval still applies.
The installer reports unsupported owners. The daemon scans locally ingested
transcripts on every node. OpenClaw uses that path. A quiet transcript receives
a final partial review after five minutes; a later turn can resume the session.
This is an inactivity boundary, not proof that a native session ended.

Patterns, corrections, facts, conventions and violation reports enter the
memory inbox. Reviewers can synthesize standing rules from several messages.
They select supporting chat entries, including at least one human message.
Core records the session, reviewed turn range and supporting message positions.
For a review that spans several requests, source-linked notes carry earlier
messages into the next request. The notes are discarded after the review.
Unsupported rules are skipped individually. General rules use the shared
memory writer with its length, duplicate and validated-write guards. Scoped
skill rules pass through Skill Manager's placement flow. Skill gaps
become `skill-engineering` tasks with session evidence. Their executor calls
`total-recall skill-manager gap "<topic>" --evidence <ref>`. It fails clearly
until the installed owner declares that operation.

Lesson reviews also look for scripts and repeated CLI sequences that should
be reusable commands. A candidate needs exact evidence from the reviewed
turns and an unambiguous workspace. The review queues a deduplicated
registration task for Metaharness. The registration agent verifies the
procedure and checks for an existing command before using Composable CLI
to register it at workspace scope. Held reviews skip command registration.
Use Automations to schedule a registered command when recurring execution is
authorized.

Optional settings live at `<brain>/config/lessons.json`:

```json
{ "enabled": true, "interval": 10, "holdWrites": true }
```

`--interval N` selects a tick interval. `--hold` holds that review's writes.
Held inbox drafts carry `x_review_hold`; dream cannot promote or age-prune
them. Held rules are saved by `remember` with draft status. Review held entries
before promoting them through the memory owner. Skill-manager owns skill
draft review. Dream no longer extracts session lessons with keywords.

# Scheduled leader maintenance

`total-recall task idle --global` is the core entry for an automations manifest
task. The automations owner must expose a handler that calls this entry and
declare its schedule through the existing manifest-task path. Core does not
install a second timer. The operation checks leadership and persists inference,
clarity and cleanup tasks. It does not depend on queue exhaustion. Repeated
runs suppress the same target and day. `TR_IDLE_TASKS` no longer fills a queue.

Compaction generates memory-cleanup proposals. It uses the existing duplicate
suppression and proposal gate. It does not rewrite or archive canonical nodes.
Proposal application remains a separate reviewed operation.

Each queued review reads a copy of its turns in `lesson-reviews/lesson-review-<session>-<from>-<to>.jsonl`. The copy is deleted when the review succeeds, and the daemon's cache prune removes any copy whose range is done, whose task is completed or cancelled, or that has had no task for a week. The `.done` markers and per-session cursors stay.
