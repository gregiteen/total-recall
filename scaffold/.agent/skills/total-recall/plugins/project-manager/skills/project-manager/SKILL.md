---
name: project-manager
description: "Coordinate Metaharness to complete documented projects across registered repositories."
version: 0.2.6
repo_scoped: false
---

# Project Manager

**The Project Manager plugin owns all project documentation, and everything is documented.** Read the project docs for the full context of every project before acting, and record everything in them. Every change, decision, command, failure, verification, gate result, lock wait and delegated verdict is appended to the owning project's tracker **as it happens** — never after the fact, never only in chat, never only in a scratch file. A project's document set is `docs/projects/<state>/<PROJECT>/`: **AUDIT**, **PRD**, **ARCHITECTURE**, **DEVELOPMENT_PLAN** and **PROJECT_TRACKER**, with the Action Log as the tracker's final section. No agent and no other plugin keeps a rival copy. Saved as the invariant `project-manager-owns-docs-and-document-everything` in the global brain.

**Operator directive (2026-12-15):** This applies to all project work across all conversations, agents, tools and nodes, including resumed work and work spanning multiple repositories. Agents maintain all user-owned code, tests, dependencies and documentation within the requested scope; do not stop at identifying a defect that can be repaired safely. Begin with status and plan, inspect code and all five canonical documents, correct documentation before implementation, and log each change and its evidence in the correct owner tracker as it happens. On handoff reconcile actual Git revisions, configuration, verification and deployment evidence; record unknowns and blockers without claiming completion. MetaHarness stays paused until explicitly resumed by the operator. Use direct execution and Project Manager logging; never dispatch or arm a campaign to satisfy this instruction.

Read registered checkouts and follow the five-document project-management workflow. Project Manager is the sanctioned front door for **both direct in-session work and (when explicitly enabled) Metaharness work**:
- **Direct execution (default while Metaharness is paused, and for all focused/in-context tasks):** run `status` / `plan` to resolve the owning project, read its five docs (`AUDIT`, `PRD`, `ARCHITECTURE`, `DEVELOPMENT_PLAN`, `PROJECT_TRACKER`), execute the work directly in the repository, run `verify` (or `code-quality run`), and append every change, decision, failure, and verification receipt (plus `--tick "<task>"` to check off completed tracker boxes) using `total-recall project-manager log --repo <repo> --project <name> --action "..." --outcome "..." --verification "..." --tick "<task>"`.
- **Metaharness orchestration (only when explicitly enabled by the operator, strictly 1 repo / 1 bounded objective per job, never `moogie_crm`, 30m recent-completion dedup):** use `run --execute`, or toggle per-project opt-in with `total-recall project-manager auto-advance --repo <repo> --project <name> --on|--off`. Project Manager never routes, dispatches, resumes or forks a worker itself. Keep completed, archived, and explicitly deferred work closed unless the operator reopens it.

```bash
total-recall project-manager status --json
total-recall project-manager plan --repo <registered-repo> --json
total-recall project-manager auto-advance --repo <registered-repo> --project <name> --on --json
total-recall project-manager log --repo <registered-repo> --project <name> --action "<change>" --outcome "<result>" --verification "<evidence>" --tick "<task-id>" --json
total-recall project-manager verify --repo <registered-repo> --project <name> --node <sanctioned-node> --json
```

A submission closes only when the orchestrator result is `ok` and `executed`, the configured full gate passed with evidence, review completed and the landing is authorized and completed, the project's AUDIT, PRD, ARCHITECTURE, DEVELOPMENT_PLAN and PROJECT_TRACKER (including the Action Log) match the shipped reality, and deployment is evidenced or explicitly held. Until then the project reports a specific non-terminal state — `awaiting-orchestration`, `gate-pending`, `awaiting-landing`, `held-for-authorization`, `docs-pending` or `awaiting-deploy` — with the reason. A job that vanishes reports `lost` and keeps its claim.

Use `verify` for focused gates on work already assigned directly. Run it on the sanctioned node and join each invocation before starting the next. It returns the Code Quality receipt for the configured fast tier.

Use `--repo` and `--project` to narrow scope. Use `--objective` to submit one operator objective for the one project it resolves — one brief, never a second dispatcher. Use `--once` to advance one pass and return. A later run reconciles existing job IDs before starting more work. Metaharness owns harness choice, review, recovery and landing. The coordinator requires checked tracker tasks, audit and verification evidence, and the completed folder before reporting verified completion, and it re-reads a submission whose closure is still open on every pass. Record the deployment decision in the project documents as `Deploy: required`, `Deploy: none`, or `Deploy: authorized hold — <reason>`; without one the submission stays `awaiting-deploy`.

Place the Project Manager task on one Total Recall daemon node before executing work. Run execution commands there so they share the same SSSS ledger. Add `--background` to arm automatic dispatch. Without a campaign, the scheduler only refreshes existing receipts. Use `stop` to disarm future dispatch and Metaharness itself to cancel a particular job. Use `--retry-blocked` after a recorded failure has been addressed. Quota, review and unresolved launch receipts keep ownership of the project and reserve its repository. A disabled Metaharness leaves claims intact and pauses receipt reads until the next enabled pass. Follow the original parent through `total-recall meta-harness watch <job-id> --json`.

Use `archive-legacy --before <UTC-ISO-timestamp> --json` to preview historical completed records, and `--apply` only on operator authorization. Require clean tracked evidence before the cutoff, preserve original documents and gaps, and exclude unresolved claims. Archive receipts are revision-specific and never verified completion. Changed documents return to ordinary review. Do not archive new verification failures automatically.

Use `statusCounts` and project `status` for the visible status, or `job` for the last recorded execution state. A project can require verification or be complete independently of its last job. The `execution` field reports whether host policy permits Metaharness to run.
