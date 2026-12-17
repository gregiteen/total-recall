---
type: ui-chunk:chunk
plugin: code-quality
id: cloudroom-check
title: Verify Cloudroom concurrency
description: Exercise two independent Cloudroom test controls and verify their overlap and cleanup without claiming repository gate qualification.
timestamp: '2026-12-17T14:47:00Z'
intents: [check Cloudroom concurrency, verify isolated test transport, inspect Cloudroom readiness]
surfaces: [page]
operations: [cloudroom-check]
---
<section data-design-component="workflow">
  <h2>Verify Cloudroom concurrency</h2>
  <p>Run two deterministic controls and inspect their actual exit codes, isolated workspaces, overlap, and cleanup. A control pass does not qualify a repository or a release.</p>
</section>
