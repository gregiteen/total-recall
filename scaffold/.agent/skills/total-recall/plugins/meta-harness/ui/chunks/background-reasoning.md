---
type: ui-chunk:chunk
plugin: meta-harness
id: background-reasoning
title: Set background reasoning
description: Review the harness order, model and usage threshold for background reasoning, and the checkouts given cache priority.
timestamp: "2026-12-03T06:20:00Z"
intents: [choose background reasoning harness, set lesson review model, change usage threshold, prioritize a checkout]
surfaces: [page, right]
operations: [reasoning-config, priority-cache]
data: ["reasoning-config:/configured", "reasoning-config:/maxUsagePercent", "priority-cache:/roots"]
---

<section>
  <h2>Set background reasoning</h2>
  <dl>
    <dt><strong>Harness order</strong></dt><dd><code>reasoning-config</code> shows the saved order, each model and the usage percent where reasoning holds. Change one setting at a time with its option, and check a model with its owner first.</dd>
    <dt><strong>Priority checkouts</strong></dt><dd><code>priority-cache</code> lists checkouts whose interactive cache reads stay outside the token-velocity limit. Add or remove one by its absolute path.</dd>
  </dl>
</section>
