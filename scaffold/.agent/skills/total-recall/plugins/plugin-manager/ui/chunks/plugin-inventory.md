---
type: ui-chunk:chunk
plugin: plugin-manager
id: plugin-inventory
title: Plugin Inventory & Activation
description: Inspect installed Total Recall plugins, CLI operation libraries, SSSS UI chunks, refresh inventories, and toggle plugin activation.
timestamp: "2026-12-03T05:13:00Z"
intents:
  - list installed total recall plugins
  - inspect plugin info and operation library
  - refresh plugin inventory or toggle plugin activation
surfaces: [page, right]
panel: home
operations: [status, list, library, chunks, refresh, info, on, off, on-use]
data:
  - "status:/implemented"
  - "library:/plugins"
---

<section data-design-component="notice" aria-label="Plugin Inventory">
  <h2>Plugin Inventory & Activation</h2>
  <p>Inspect installed plugins, rebuild command inventories, validate SSSS UI chunks, and enable or disable plugins per repository.</p>
</section>
