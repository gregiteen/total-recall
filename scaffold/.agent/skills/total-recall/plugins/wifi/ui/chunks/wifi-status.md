---
type: ui-chunk:chunk
plugin: wifi
id: wifi-status
title: Wi-Fi link status
description: Inspect live radio power, link association, IPv4, gateway, security mode, and channel on this host.
timestamp: "2026-12-03T03:00:00Z"
intents: [check wifi status, inspect wireless link, check wifi ip and security]
surfaces: [page]
operations: [status]
data:
  - status:/interface
  - status:/platform
  - status:/power
  - status:/connected
  - status:/ssid
  - status:/ssidRedacted
  - status:/security
  - status:/channel
  - status:/band
  - status:/ipv4
  - status:/router
  - status:/observedAt
panel: wifi-home
---
<section data-design-component="wifi-status-card">
  <h2>Wi-Fi link status</h2>
  <p>Inspect radio power, association state, IPv4 address, gateway, and security mode from a live host reading. Redacted macOS SSIDs remain distinct from disconnected interfaces.</p>
</section>
