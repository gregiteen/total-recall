---
type: ui-chunk:chunk
plugin: operator-alerts
id: watch
title: Operational watch monitors
description: Inspect deduplicated, auto-clearing operational alerts across Lesson Review, Metaharness, auth/quota, capacity/Cloudroom, Project Manager, and Git drift.
timestamp: "2026-12-07T10:20:00Z"
intents: [check operational watch alerts, dry-run operational health monitors, inspect auto-clearing alerts]
surfaces: [page, right]
operations: [watch]
data: ["watch:/activeCount", "watch:/channels"]
---
<section data-design-component="dispatch-note" aria-label="Operational watch monitors">
  <h2>Operational watch monitors</h2>
  <p>Run <code>total-recall alerts watch --dry-run --json</code> to evaluate Lesson Review, Metaharness stalls and dead-ends, auth/quota walls, sustained capacity and Cloudroom health, Project Manager campaigns, and Git fleet drift without delivering notifications.</p>
  <p>Scheduled watch runs deduplicate active conditions across OS and Telegram and send one automatic clear notice when each condition recovers.</p>
</section>
