---
type: ui-chunk:chunk
plugin: openwiki
id: auto-refresh
title: Scheduled wiki refresh
description: Understand the nightly run that collects finished wiki jobs and starts new ones for due repositories.
timestamp: "2026-11-29T19:40:00Z"
intents: [inspect scheduled wiki refresh, understand automatic regeneration, review daemon wiki refresh]
surfaces: [page]
operations: [auto-refresh]
data: ["auto-refresh:/counts/current", "auto-refresh:/counts/refreshed", "auto-refresh:/counts/dispatched"]
---

<section style="border-inline-start:3px solid var(--color-primary,#8d3e10);padding-inline-start:1rem">
  <h2>Scheduled wiki refresh</h2>
  <p><code>auto-refresh</code> runs each night on the selected node. It collects finished wiki jobs, then starts a background Metaharness job for each due repository, two at a time.</p>
  <p>Use <code>total-recall openwiki refresh --json</code> for an operator preview. Review the scheduled run receipt to see which jobs it collected and started.</p>
</section>
