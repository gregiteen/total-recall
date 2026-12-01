---
type: ui-chunk:chunk
plugin: composable-cli
id: sync
title: Sync released commands
description: Verifies a bundle and installs read-only command files that target this node.
timestamp: '2026-11-08T08:12:00Z'
intents:
  - Sync a command bundle on this node
surfaces: [page]
operations: [sync]
---
<section data-design-component="op-sheet">
<h2>Sync released commands</h2>
<p>Pass a bundle path to <code>total-recall command sync</code>. The command verifies every digest before replacing the released copy.</p>
</section>
