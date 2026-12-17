---
type: ui-chunk:chunk
plugin: project-manager
id: portfolio
title: Project portfolio
description: Inspect documented project status and Metaharness runs across registered repositories.
timestamp: "2026-12-04T01:55:00Z"
intents: [project status, project progress, metaharness runs, project blockers]
surfaces: [page]
sizes: [wide]
operations: [status, plan]
data:
  - status:/totals
  - plan:/next
panel: portfolio
---

<section aria-label="Project portfolio">
  <p>Review project progress, the next recorded task, and Metaharness runs.</p>
</section>
