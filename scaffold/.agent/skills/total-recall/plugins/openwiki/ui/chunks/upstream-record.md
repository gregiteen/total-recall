---
type: ui-chunk:chunk
plugin: openwiki
id: upstream-record
title: Wiki generation status
description: Read how wiki pages are generated on this install.
timestamp: "2026-11-29T19:40:00Z"
intents: [show OpenWiki status, check how wikis are generated, inspect wiki generation]
surfaces: [page, right]
operations: [status]
data: ["status:/generation"]
---

<section>
  <h2>Wiki generation status</h2>
  <p>Wiki pages are written by background Metaharness jobs on the model from the ai-models profile <code>openwiki/wiki</code>.</p>
  <p>Use <code>total-recall openwiki status --json</code> to inspect the complete record.</p>
</section>
