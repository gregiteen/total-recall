---
type: ui-chunk:chunk
plugin: meta-harness
id: fleet-maintenance
title: Maintain the harness registry
description: Review upstream versions, register supported adapters and explicitly maintain integrations.
timestamp: "2026-12-03T06:20:00Z"
intents: [check harness updates, inspect changelog, configure a custom harness, maintain fleet integrations, set the agent user on a root host]
surfaces: [page]
operations: [upstream, changelog, adapter, setup, maintenance, agent-user, workspace-ownership, capacity-status, configuration]
data: ["adapter:/active/0/id"]
---

<section>
  <h2>Maintain the harness registry</h2>
  <dl>
    <dt><strong>Release evidence</strong></dt><dd>Check <code>upstream</code> and request <code>changelog</code> where an adapter supports it.</dd>
    <dt><strong>Adapter declarations</strong></dt><dd>Inspect the active registry with <code>adapter list</code>. Register a reviewed definition through the same owner command.</dd>
    <dt><strong>Integration work</strong></dt><dd>Choose a host before using <code>setup</code> or <code>maintenance</code> and review the resulting receipts.</dd>
    <dt><strong>Root hosts</strong></dt><dd>On a Linux host where Metaharness runs as root, <code>agent-user</code> shows, sets or clears the non-root user for Claude runs.</dd>
    <dt><strong>Capacity and ownership</strong></dt><dd>Inspect <code>workspace-ownership</code> and <code>capacity-status</code> before placing work.</dd>
    <dt><strong>Configuration</strong></dt><dd>Read <code>configuration</code> before making an explicit policy change, including manual-only operation.</dd>
  </dl>
</section>
