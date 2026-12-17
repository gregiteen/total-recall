---
type: ui-chunk:chunk
plugin: wifi
id: wifi-controls
title: Wi-Fi radio and profile controls
description: Toggle radio power, join a network using Auth credentials or stdin, or remove a saved wireless profile.
timestamp: "2026-12-03T03:00:00Z"
intents: [toggle wifi radio, connect to wifi network, forget saved wifi profile]
surfaces: [page]
operations: [power, connect, forget]
data:
  - power:/interface
  - power:/power
  - connect:/ssid
  - connect:/action
  - forget:/ssid
  - forget:/action
panel: wifi-home
---
<section data-design-component="wifi-action-bar">
  <h2>Wi-Fi radio and profile controls</h2>
  <p>Toggle radio power, join a target SSID using credentials resolved through Auth or stdin, or remove an obsolete saved profile.</p>
</section>
