---
type: ui-chunk:chunk
plugin: operator-alerts
id: incident-inbox
title: Incident inbox
description: Find an operator alert, open its safe details, and record your review.
timestamp: "2026-12-04T05:09:00Z"
intents: [find unreviewed incidents, review an operator incident, look up a reviewed incident]
surfaces: [page, right]
panel: home
operations: [incidents, incident, review-incident]
data: ["incidents:/incidents", "incidents:/nextCursor", "incident:/incident", "review-incident:/incident/reviewedAt"]
---
<section data-design-component="dispatch-note" aria-label="Incident inbox">
  <h2>Incident inbox</h2>
  <p>Open an unreviewed incident to see its source and timestamp. Choose Mark reviewed when finished. The incident remains available under Archived.</p>
</section>
