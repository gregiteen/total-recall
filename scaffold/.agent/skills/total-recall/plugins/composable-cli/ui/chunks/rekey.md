---
type: ui-chunk:chunk
plugin: composable-cli
id: rekey
title: Rekey project commands
description: Move local commands from an earlier project identity into the current project bucket.
timestamp: '2026-11-08T08:12:00Z'
intents:
  - Move commands to the current project identity
surfaces: [page]
operations: [rekey]
---
<section data-design-component="op-sheet">
<h2>Rekey project commands</h2>
<p>Run <code>total-recall command rekey</code> from the project. Pass <code>--from &lt;previous-identity&gt;</code> to include a prior owner that cannot be inferred locally.</p>
</section>
