---
type: ui-chunk:chunk
plugin: meta-harness
id: model-profile-evaluation
title: Compare model settings
description: Read registered model profiles and the latest held-out comparison, then record the human review choice.
timestamp: "2026-12-03T06:20:00Z"
intents: [compare reasoning effort settings, read model and harness profiles, review held-out evaluation, record evaluation review choice]
surfaces: [page, right]
operations: [model-profiles, profile-evaluation-latest, profile-evaluation-review, profile-evaluation-run]
data: ["model-profiles:/profiles", "profile-evaluation-latest:/state", "profile-evaluation-latest:/batch/suite"]
---

<section>
  <h2>Compare model settings</h2>
  <ol>
    <li>Use <code>model-profiles</code> to see each registered harness, model and its versioned settings.</li>
    <li>Use <code>profile-evaluation-latest</code> for the held-out comparison, its forecast and any saved review.</li>
    <li>Record your decision with <code>profile-evaluation-review</code>, naming the batch and one of its configured options.</li>
  </ol>
  <p>A new comparison runs from the terminal with <code>profile-evaluation-run</code> and a configuration file.</p>
</section>
