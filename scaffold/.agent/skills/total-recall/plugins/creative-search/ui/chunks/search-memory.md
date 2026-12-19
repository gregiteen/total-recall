---
type: ui-chunk:chunk
plugin: creative-search
id: search-memory
title: Search defaults and deliberate recall
description: Review the active search settings before deciding which findings belong in memory.
timestamp: "2026-11-08T10:33:00Z"
intents: [review search settings, save search findings, remember selected research]
surfaces: [page, right]
operations: [config, remember]
data: ["config:/defaultLang", "config:/maxResults", "config:/timeoutMs", "config:/categories", "config:/endpointConfigured", "config:/endpointSource"]
---
<section data-design-component="source-note" aria-label="Search settings and memory">
  <p data-design-component="desk-label">Operator decision</p>
  <h2>Review settings and save findings</h2>
  <p>Read the endpoint readiness, language, category and result defaults. Use <code>total-recall csearch remember</code> in the terminal when the findings belong in memory.</p>
</section>
