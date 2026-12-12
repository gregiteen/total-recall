---
type: ui-chunk:chunk
plugin: meta-harness
id: run-ledger
title: Follow managed work
description: Inspect work threads and track Metaharness-owned processes using recorded identities.
timestamp: "2026-11-08T09:34:00Z"
intents: [inspect managed process, follow a work thread, find a run receipt, check agent progress]
surfaces: [page, right]
operations: [successors, threads, process, active-sessions]
data: ["process:/ok"]
---

<section>
  <h2>Follow managed work</h2>
  <p>Use <code>threads list</code> to find tracked work. Use <code>process list</code> to find Metaharness-owned processes and select a run by its recorded ID.</p>
  <p>Inspect the selected process status or log in the owner. Keep the run receipt with the relevant work thread.</p>
  <p>Use <code>successors</code> with an exact original job ID to find its newer local receipts.</p>
</section>
