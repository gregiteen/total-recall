---
type: ui-chunk:chunk
plugin: openwiki
id: generate-wiki
title: Start a wiki job
description: Preview the repository and output location, then start a background job that writes its wiki.
timestamp: "2026-11-29T19:40:00Z"
intents: [preview wiki generation, generate repo documentation, inspect generation destination]
surfaces: [page]
operations: [generate]
data: ["generate:/ok", "generate:/dryRun", "generate:/job"]
---

<section>
  <h2>Start a wiki job</h2>
  <ol>
    <li>Run <code>total-recall openwiki generate --dry-run --json</code> for the current workspace, or select a registered repository with <code>--repo</code>.</li>
    <li>Review the selected repository and wiki output directory.</li>
    <li>Run it without <code>--dry-run</code> to start a background job; <code>refresh --repo &lt;name&gt; --apply</code> collects it when it finishes.</li>
  </ol>
</section>
