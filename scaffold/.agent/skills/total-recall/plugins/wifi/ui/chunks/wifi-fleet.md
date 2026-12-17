---
type: ui-chunk:chunk
plugin: wifi
id: wifi-fleet
title: Mesh fleet Wi-Fi status
description: Compare wireless link status across all known mesh nodes with explicit unreachable and unconfigured states.
timestamp: "2026-12-03T03:00:00Z"
intents: [check fleet wifi, compare mesh node wireless status]
surfaces: [page]
operations: [fleet]
data:
  - fleet:/total
  - fleet:/okCount
  - fleet:/failedCount
  - fleet:/nodes
  - fleet:/observedAt
panel: wifi-home
---
<section data-design-component="wifi-fleet-board">
  <h2>Mesh fleet Wi-Fi</h2>
  <p>Inspect wireless connectivity across reachable mesh nodes. Nodes lacking login accounts or connectivity appear with their exact reason.</p>
</section>
