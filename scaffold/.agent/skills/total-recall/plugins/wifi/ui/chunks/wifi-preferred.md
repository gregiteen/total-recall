---
type: ui-chunk:chunk
plugin: wifi
id: wifi-preferred
title: Saved Wi-Fi profiles
description: Review preferred wireless networks stored on the active interface.
timestamp: "2026-12-03T03:00:00Z"
intents: [list saved wifi networks, view preferred wireless profiles]
surfaces: [page]
operations: [preferred]
data:
  - preferred:/interface
  - preferred:/count
  - preferred:/preferred
  - preferred:/observedAt
panel: wifi-home
---
<section data-design-component="wifi-preferred-list">
  <h2>Saved Wi-Fi profiles</h2>
  <p>Review preferred networks remembered by the local interface before connecting or pruning stale entries.</p>
</section>
