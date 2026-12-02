---
type: ui-chunk:chunk
plugin: openwiki
id: generator-settings
title: Wiki job settings
description: Review the wiki job timeout and where the job model comes from.
timestamp: "2026-11-29T19:40:00Z"
intents: [inspect OpenWiki configuration, review wiki job timeout, change wiki job settings]
surfaces: [page, right]
operations: [config]
data: ["config:/config/timeout_ms"]
---

<section>
  <h2>Wiki job settings</h2>
  <p>Run <code>total-recall openwiki config show --json</code> to read how long one wiki job may run. <code>config set timeout_ms &lt;ms&gt;</code> changes it, up to 90 minutes.</p>
  <p>The harness and model come from the ai-models profile <code>openwiki/wiki</code>: <code>total-recall ai-models profile get --app openwiki --use wiki</code>.</p>
</section>
