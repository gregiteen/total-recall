---
type: ui-chunk:chunk
plugin: operator-alerts
id: delivery-ledger
title: Recent alert receipts
description: Review recorded notification outcomes and spot submissions requiring follow-up.
timestamp: "2026-11-08T10:00:00Z"
intents: [show alert history, inspect recent notification outcomes, find failed or unknown alert submissions]
surfaces: [page, right]
panel: home
operations: [log, status, acknowledge]
data: ["status:/recentReceipts", "status:/recentReceipts/0/channel", "status:/recentReceipts/0/status", "status:/recentReceipts/0/at", "status:/recentReceipts/0/outcome", "status:/recentReceipts/0/acknowledgedAt", "acknowledge:/acknowledgedAt"]
---
<section data-design-component="dispatch-note" aria-label="Alert receipt ledger">
  <p data-design-component="dispatch-marker">Recorded evidence</p>
  <h2>Recent alert receipts</h2>
  <p>Open Needs attention to review failed, pending and unknown outcomes. Choose Acknowledge after reviewing a receipt. Its delivery outcome remains in All receipts.</p>
  <p>Reconcile unknown outcomes before retrying. The terminal ledger holds private receipt details.</p>
</section>
