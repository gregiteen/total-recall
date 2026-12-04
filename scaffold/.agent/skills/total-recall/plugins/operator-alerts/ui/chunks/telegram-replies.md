---
type: ui-chunk:chunk
plugin: operator-alerts
id: telegram-replies
title: Decision reply intake
description: Collect authenticated answers to decision alerts and inspect the handoff result.
timestamp: "2026-12-03T06:37:00Z"
intents: [route replies to a decision alert, diagnose a queued operator reply, check decision handoff failures]
surfaces: [page, right]
operations: [telegram-replies]
data: ["telegram-replies:/status", "telegram-replies:/received"]
---
<section data-design-component="dispatch-note" aria-label="Decision reply intake">
  <h2>Decision reply intake</h2>
  <p>Reply directly to the original decision alert in the private conversation. The scheduled intake passes authenticated replies to the responsible workflow.</p>
  <p>Review the latest intake result on the selected node. A queued reply awaits a retry. A failed handoff needs investigation before requesting another decision.</p>
</section>
