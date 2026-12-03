---
type: ui-chunk:chunk
plugin: meta-harness
id: reasoning-and-evaluations
title: Reasoning failover, bindings and evaluations
description: Configure background reasoning order, included-plan bindings, priority cache and held-out model evaluations.
timestamp: "2026-12-03T06:35:00Z"
intents: [configure reasoning failover, inspect model profiles, run router benchmark, inspect lesson review studies, bind included harness token]
surfaces: [page, right]
operations: [reasoning-config, model-profiles, priority-cache, usage-reconcile, agent-user, included-bind-claude-token, included-bind-agy, router-benchmark, evaluation-run, evaluation-latest, profile-evaluation-run, profile-evaluation-latest, profile-evaluation-review, profile-study-start, profile-study-round, profile-study-latest, profile-study-interactions, profile-study-regrade]
data: ["reasoning-config:/ok", "model-profiles:/ok"]
---

<section>
  <h2>Reasoning failover, bindings and evaluations</h2>
  <ol>
    <li>Use <code>reasoning-config</code> to inspect or update background failover order and usage caps.</li>
    <li>Use <code>included-bind-claude-token</code>, <code>included-bind-agy</code>, <code>agent-user</code>, <code>usage-reconcile</code> and <code>priority-cache</code> for included-plan capacity and operator identity.</li>
    <li>Use <code>model-profiles</code>, <code>router-benchmark</code>, <code>evaluation-latest</code>, <code>profile-evaluation-latest</code> and <code>profile-study-latest</code> to inspect verified benchmarks and held-out studies.</li>
  </ol>
</section>
