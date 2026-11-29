---
type: ui-chunk:chunk
title: Remote mesh job
description: Follow a long command started on a peer with exec --detach until it reports its own exit code.
timestamp: "2026-11-29T17:50:00Z"
plugin: mesh
id: remote-job
intents: [follow remote job, long running command on peer, detached command status, read job log]
surfaces: [page]
operations: [job]
data: ["job:/state", "job:/exit_code"]
---

<style>
  .mesh-job { padding:var(--spacing-md); background:var(--color-surface); border-block-end:1px solid var(--color-border); }
  .mesh-job h2 { margin-top:0; }
  .mesh-job strong { color:var(--color-accent); }
</style>
<section class="mesh-job">
  <h2>Follow the job</h2>
  <p>A job keeps running on the peer after the session that started it ends. Read its <strong>state</strong> until it is done, then check the <strong>exit code</strong> the job itself wrote before treating its work as finished.</p>
</section>
