---
type: ui-chunk:chunk
plugin: code-quality
id: cloudroom-prepare
title: Prepare an offline Cloudroom worker
description: Prepare a pinned worker image from reviewed public npm dependency inputs for later network-isolated repository gates.
timestamp: '2026-12-17T14:47:00Z'
intents: [prepare Cloudroom dependencies, build an offline test worker, refresh a stale dependency image]
surfaces: [page]
operations: [cloudroom-prepare]
---
<section data-design-component="workflow">
  <h2>Prepare an offline worker</h2>
  <p>Choose the approved node and pinned base image. Review the package manifest and lockfile first. Preparation installs verified public dependencies without lifecycle scripts and returns an immutable image ID. Use that ID for isolated gates.</p>
</section>
