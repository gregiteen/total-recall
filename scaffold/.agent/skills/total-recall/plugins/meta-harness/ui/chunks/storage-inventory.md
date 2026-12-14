---
type: ui-chunk:chunk
plugin: meta-harness
id: storage-inventory
title: Review managed session storage
description: Inspect protected native Codex session storage and reconcile ownership without changing history.
timestamp: "2026-12-12T20:49:00Z"
intents: [inspect session storage, find managed session owners, audit native session files, review protected sessions]
surfaces: [page]
operations: [storage-inventory]
data: ["storage-inventory:/managedCodex/files", "storage-inventory:/managedCodex/bytes", "storage-inventory:/archiveAuthorized"]
---

<section>
  <h2>Review managed session storage</h2>
  <p>Use the Storage tab to inspect the current node's managed Codex files, bytes and protection reasons. The inventory is read-only and does not archive or remove sessions.</p>
  <dl>
    <dt><strong>Protected history</strong></dt><dd>Interactive overlap, unknown or ambiguous ownership, active and retained work, duplicate IDs and incomplete receipts remain protected.</dd>
    <dt><strong>Owner reconciliation</strong></dt><dd>Use <code>storage-inventory --details --json</code> in the owning CLI for exact session and job IDs. A terminal receipt alone does not authorize archival.</dd>
    <dt><strong>Archive evidence</strong></dt><dd>Native archive and restore verification is separate from the storage inventory. No write action is exposed here.</dd>
  </dl>
</section>
