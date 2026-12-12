---
name: project-management
description: Manage five-file project docs, trackers, GitHub issues and reviews.
command: /project-management
repo_scoped: false
---

<!-- total-recall:skill-router:v1 -->

# Project management

Resolve work from the current request, handoff and active tracker. Use verified repository facts and an existing local overlay; never hardcode an active epic or create an unnecessary overlay.

## 🔴 MANDATORY 5-FILE SEQUENTIAL ORDER
Every project under `docs/projects/<state>/<PREFIX>/` requires five documents created strictly in sequence:
1. **AUDIT (FIRST):** Comprehensive, evidence-based audit with live test baseline. Must reach `Audit Status: Complete` before any subsequent document exists; check it with `node scripts/check-audit.mjs`. The audit records and does not implement: a verified missing feature is a valid finding, and the audit is complete without building it. Classify the owner's decisions and deployments as external operator gates, separate from findings the agent can close.
2. **PRD (SECOND):** Product requirements derived strictly from the completed audit findings.
3. **ARCHITECTURE (THIRD):** Technical architecture and domain boundaries derived from the audit and PRD.
4. **DEVELOPMENT PLAN (FOURTH):** Step-by-step phased execution plan derived from the architecture.
5. **PROJECT TRACKER (FIFTH):** Task breakdown with Phase 0 (Audit), Phase 1 (P0/P1 audit fixes), final Phase (Verification), and the mandatory bottom append-only Action Log.

**NEVER CREATE OR TOUCH LATER DOCUMENTS BEFORE EARLIER DOCUMENTS ARE COMPLETE.** Continue existing projects in their existing files. Move the whole folder as status changes.

Use project specification documents for everything: document every finding, requirement, architectural decision, development task, and verification entry inside the active five-file project documents before making source code modifications.

Track every blocker and append timestamp, actor, action, outcome and evidence to the tracker's final append-only Action Log. Preserve history. Move completed work to `completed/` only after required verification. For consolidation, transfer all unfinished work and evidence into the surviving tracker, add successor pointers, then move superseded folders to `archived/` immediately. Never leave duplicate active trackers or equate supersession with completion; see the archival procedure. Never infer retirement from absence: call an item or missing functionality superseded only when a source or document establishes its replacement, and respect the author's intent. Do not defer remaining work without the user's instruction.

Read the document conventions and the relevant operating mode from the task index when planning, triaging, reviewing or verifying. Discover real test/deploy commands; synthetic checks do not prove production readiness. Vault changes use their owning CLI/API. Delegation requires authorization, and an audit the user designates as synchronous is done in the current turn without handing it to new subagents. Keep running continuously across the operator's active repositories only, and never touch an inactive repository. Own every dispatched job end to end: follow it from dispatch to verified completion instead of sending and forgetting, while Metaharness keeps ownership of all git operations for the jobs it runs.

## Fleet Monitoring & Status
Run `node scripts/fleet-status.mjs` (or with `--json`, `--repo <name>`) to inspect project status across all registered brains. It validates five-file suite completeness, parses tasks, reports percentage progress, and surfaces immediate next steps alongside the latest Action Log entry.

Before an operation, read its [task references](references/optimized/index.md), including prerequisites and constraints. If the applicable procedure is unclear, read the preserved original instead of guessing. Commands assume the skill root.

