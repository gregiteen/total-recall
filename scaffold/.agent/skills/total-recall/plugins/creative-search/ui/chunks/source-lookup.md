---
type: ui-chunk:chunk
plugin: creative-search
id: source-lookup
title: Find and filter sources
description: Run a scoped lookup and review returned source counts and engine evidence.
timestamp: "2026-11-08T10:33:00Z"
intents: [search for sources, find research links, search a chosen web category]
surfaces: [page, right]
panel: home
operations: [query, categories]
data: ["query:/status", "query:/count", "query:/engines", "categories:/categories", "categories:/count"]
---
<section data-design-component="source-note" aria-label="Search lookup workflow">
  <p data-design-component="desk-label">Focused search</p>
  <h2>Find sources</h2>
  <p>Enter a query and review the ranked citations. Load the instance categories to refine the next lookup.</p>
</section>
