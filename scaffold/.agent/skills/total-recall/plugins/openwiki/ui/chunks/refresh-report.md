---
type: ui-chunk:chunk
plugin: openwiki
id: refresh-report
title: Review wiki freshness
description: Report which registered projects' wiki pages are current, running or due for regeneration.
timestamp: "2026-11-29T19:40:00Z"
intents: [report stale wiki pages, check wiki freshness, plan documentation refresh]
surfaces: [page, right]
operations: [refresh]
data: ["refresh:/counts/due", "refresh:/counts/current", "refresh:/counts/running"]
---

<section>
  <h2>Review wiki freshness</h2>
  <p>Run <code>total-recall openwiki refresh --json</code> to inspect due, running and current projects. Limit the report to a registered repository with <code>--repo</code>.</p>
  <p><code>--apply</code> collects finished jobs and starts a background wiki job for each due project.</p>
</section>
