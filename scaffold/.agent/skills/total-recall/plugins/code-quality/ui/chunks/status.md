---
type: ui-chunk:chunk
plugin: code-quality
id: status
title: Repository quality status
description: Check this node for missing evidence, stale results and failed quality checks.
timestamp: '2026-12-02T03:00:00Z'
intents: [check fleet quality status, triage repository anomalies, summarize quality evidence]
surfaces: [page]
operations: [status, coverage, report]
---
<section data-design-component="report">
  <h2>Repository quality status</h2>
  <p>Check registered repositories for missing gates, unverified evidence and failures. A failed report can also be stale. Check its revision before starting a repair.</p>
</section>
