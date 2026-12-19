---
type: ui-chunk:chunk
plugin: creative-search
id: engine-evidence
title: Search instance and engine evidence
description: Check reachability, observed engines and the outcomes of category probes.
timestamp: "2026-11-08T10:33:00Z"
intents: [check search engine health, inspect metasearch latency, find degraded search engines]
surfaces: [page, right]
panel: home
operations: [health, engines, stats]
data: ["health:/status", "health:/reachable", "health:/ms", "engines:/count", "engines:/engines", "stats:/status", "stats:/probes/0/label", "stats:/probes/0/ms"]
---
<section data-design-component="source-note" aria-label="Engine diagnostics">
  <p data-design-component="desk-label">Instance evidence</p>
  <h2>Check search coverage</h2>
  <p>Check the connection first, then inspect which engines contributed results. Category probes reveal partial failures and measured timings.</p>
</section>
