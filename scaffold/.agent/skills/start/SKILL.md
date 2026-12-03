---
name: start
description: "Start a session: verify shared runtime, summarize the repo, follow
  its local startup."
repo_scoped: false
---

<!-- total-recall:skill-router:v1 -->

# Session start

**🔴 MANDATORY PREREQUISITE — TOTAL RECALL FIRST:**
Before executing any startup step, running any launcher, or doing ANY work, you MUST read and follow `.agent/skills/total-recall/SKILL.md` and run `total-recall context "session start" --action run`. Total Recall is the mandatory entrypoint and working memory across all tasks and harnesses without exception. NEVER SKIP THIS.

Use the installed CLI or repository launcher, at session start and at the start of any task in any repository. Run `startup-check ensure --json` (native `startup ensure --json` fallback), then `brief`. Together they check the Total Recall CLI, the configured server and daemon, SSSS tooling, and the current repository's declared app CLI and required services. A stopped configured service is started only through its existing managed command, and its readiness is verified afterwards; brief is read-only. The bounded `scripts/start-session.mjs` wrapper implements this sequence.

Report transport health, authenticated brain access, daemon identity, SSSS tooling, integrated harness quota readiness (5-hour rolling session and weekly remaining percentages), version currency, and app readiness separately. Report missing configuration, missing authentication, exhausted quotas, failed startup and stale app data as they are. Unknown app configuration stays unknown. A CLI tool is not a service: never invent a daemon for one. Never guess service commands, change credentials, restart a live process to hide a timeout or start sibling or unrelated repos.

This startup workflow is shared by every repository. Follow a verified repo-owned start skill once; it holds only verified local differences. A shared copy of this workflow is not another startup step. Read the repo expert/entry page only when needed for the requested work. Report branch, active work, dirty state, freshness and material warnings briefly; fix a warning only when it blocks requested work. Load runtime diagnostics references only on failures.

Before an operation, read its [task references](references/optimized/index.md), including prerequisites and constraints. If the applicable procedure is unclear, read the preserved original instead of guessing. Commands assume the skill root.
