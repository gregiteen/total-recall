---
version: alpha
name: Project Manager
description: Project progress, Metaharness runs, and decisions that need attention.
colors:
  background: "#0f2226"
  surface: "#142d31"
  text: "#f1faf8"
  muted: "#b3ccc7"
  border: "#416568"
  primary: "#124347"
  accent: "#95d5cb"
typography:
  title: { fontFamily: "IBM Plex Sans, system-ui, sans-serif", fontSize: 30px, lineHeight: 1.15 }
  body: { fontFamily: "IBM Plex Sans, system-ui, sans-serif", fontSize: 15px, lineHeight: 1.5 }
spacing: { sm: 8px, md: 16px, lg: 24px, touch: 44px }
rounded: { sm: 4px, md: 8px }
---

# Project Manager

Display dispatch, orchestrator guardrails, and dependency status above project counts and the repository list. Each repository card shows a live telemetry strip (package version, branch + ahead/behind, clean/dirty counts, worktrees/checkouts, latest commit, and publish status). Each project card shows a `role="progressbar"` task progress bar (`done/total`, percentage), an opt-in Auto-advance switch for non-completed projects, its next task or explicit verification gaps with its status, and the job ID and last recorded job state on a separate line.

Use charcoal teal surfaces, mint focus outlines, and readable light text. State names carry meaning independently of color. The repository filter and refresh button have visible keyboard focus and a 44-pixel touch target. Stack them on narrow screens. Use a polite status region while loading and an alert for read failures. Avoid animations on refresh.

## Closure on the Home surface

The Home surface states the process above every list: a job enters through Project Manager, Project Manager submits it to the orchestrator, and the run stays open until the changes are deployed and the documents are updated. Show the closure verdict for the latest submission beside the project status, and list the unmet checklist items by name — orchestrator result, full gate, review and landing, project documents, deployment. Never render `Complete` for a project whose closure is still open, and never hide a missing item behind a generic status: render `Awaiting orchestrator`, `Gate pending`, `Awaiting landing`, `Held for authorization`, `Docs pending`, `Awaiting deploy` and `Lost orchestration job` verbatim, with the recorded reason. A lost job is shown as an alert, not as progress. Keep the open-item count in the totals row so an operator can see the final step is still pending at a glance.
