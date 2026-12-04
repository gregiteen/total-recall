---
type: ui-chunk:chunk
plugin: operator-alerts
id: responder
title: Automatic failure response
description: Review automatic investigations and change the responder policy deliberately.
timestamp: "2026-12-03T06:37:00Z"
intents: [inspect automatic alert investigations, check failure response policy, enable or pause the alert responder]
surfaces: [page, right]
operations: [responder]
data: ["responder:/config/enabled"]
---
<section data-design-component="dispatch-note" aria-label="Automatic failure response">
  <h2>Automatic failure response</h2>
  <p>Run <code>total-recall alerts responder status</code> in the operator terminal to see whether investigations are enabled and to review recent handoffs.</p>
  <p>Review cooldowns and limits before enabling automatic investigations. Run <code>total-recall alerts responder disable</code> to pause new investigations.</p>
</section>
