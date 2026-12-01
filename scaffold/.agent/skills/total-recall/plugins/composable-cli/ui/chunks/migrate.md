---
type: ui-chunk:chunk
plugin: composable-cli
id: migrate
title: Import legacy commands
description: Imports legacy command sources and tests into the command store with conflict reporting.
timestamp: '2026-11-08T08:12:00Z'
intents:
  - Preview or import legacy commands
surfaces: [page]
operations: [migrate]
---
<section data-design-component="op-sheet">
<h2>Import legacy commands</h2>
<p>Use <code>total-recall command migrate --dry-run</code> to preview imports. The migration keeps the newest source, saves the older source in history, and reports conflicts.</p>
</section>
