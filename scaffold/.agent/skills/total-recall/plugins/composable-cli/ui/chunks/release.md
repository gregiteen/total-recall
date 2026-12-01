---
type: ui-chunk:chunk
plugin: composable-cli
id: release
title: Build a command bundle
description: Writes a local bundle of store commands with SHA-256 digests for verification.
timestamp: '2026-11-08T08:12:00Z'
intents:
  - Build a bundle from the command store
surfaces: [page]
operations: [release]
---
<section data-design-component="op-sheet">
<h2>Build a command bundle</h2>
<p><code>total-recall command release --json</code> reports the path and SHA-256 of the local bundle. Publishing through the mesh is a separate rollout step.</p>
</section>
