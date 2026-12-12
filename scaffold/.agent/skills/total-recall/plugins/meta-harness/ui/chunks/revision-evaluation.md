---
type: ui-chunk:chunk
plugin: meta-harness
id: revision-evaluation
title: Check a revision evaluation
description: Read the latest paired comparison of two pinned revisions and its independent verification.
timestamp: "2026-12-03T06:20:00Z"
intents: [compare two revisions, read latest evaluation batch, check independent verification verdict, find evaluation regressions]
surfaces: [page, right]
operations: [evaluation-latest, evaluation-run]
data: ["evaluation-latest:/state", "evaluation-latest:/batch/verdict"]
---

<section>
  <h2>Check a revision evaluation</h2>
  <p><code>evaluation-latest</code> reads the saved batch without launching one. It shows both revisions, fixes and regressions per surface, the verdict from the second node and any infrastructure failures.</p>
  <p>A new batch runs from the terminal with <code>evaluation-run</code>. Name the baseline and candidate commits, an evaluation node and a different verification node, each with its own checkout.</p>
</section>
