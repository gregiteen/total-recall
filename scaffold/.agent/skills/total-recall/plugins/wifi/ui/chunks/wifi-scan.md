---
type: ui-chunk:chunk
plugin: wifi
id: wifi-scan
title: Nearby Wi-Fi networks
description: Scan surrounding wireless channels, bands, PHY modes, and security protocols.
timestamp: "2026-12-03T03:00:00Z"
intents: [scan wifi networks, list nearby wireless networks, inspect wifi channels]
surfaces: [page]
operations: [scan]
data:
  - scan:/interface
  - scan:/count
  - scan:/redactedCount
  - scan:/networks
  - scan:/observedAt
panel: wifi-home
---
<section data-design-component="wifi-scan-table">
  <h2>Nearby Wi-Fi networks</h2>
  <p>Run an on-demand wireless scan to inspect surrounding channels, frequency bands, PHY modes, and security modes.</p>
</section>
