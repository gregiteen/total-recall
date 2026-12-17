---
type: ui-chunk:chunk
plugin: project-manager
id: run-projects
title: Run documented projects
description: Start, follow, and stop Project Manager coordination from the terminal.
timestamp: "2026-12-04T02:03:00Z"
intents: [run project work, resume project runs, stop coordinating projects]
surfaces: [page]
sizes: [wide]
operations: [run, reconcile, stop]
---

<section aria-labelledby="project-manager-run-heading">
  <h2 id="project-manager-run-heading">Run documented projects</h2>
  <p>Start or resume orchestration in a terminal.</p>
  <pre><code>total-recall project-manager run --execute</code></pre>
  <p>For a background run, use the selected Total Recall daemon node. Its <code>reconcile</code> task advances the saved run. Use <code>total-recall project-manager stop</code> to stop scheduling work.</p>
</section>
