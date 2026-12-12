---
type: ui-chunk:chunk
plugin: meta-harness
id: quota-recovery
title: Inspect queued work and quota
description: Review observed usage and decide whether to retry or cancel a queued job.
timestamp: "2026-12-03T06:20:00Z"
intents: [show quota wait queue, inspect harness limits, retry after quota resets, cancel queued job, clear expired queue records]
surfaces: [page, right]
operations: [quota, usage-queue, usage-retry, usage-cancel, usage-drain, usage-reconcile, usage-recover, usage-reset-report, usage-auth-preview, usage-auth-rearm, usage-allow-same-family, usage-priority, usage-reorder]
data: ["usage-queue:/ok"]
---

<section>
  <h2>Inspect queued work and quota</h2>
  <ol>
    <li>Use <code>quota</code> for observed limits on the selected host.</li>
    <li>Use <code>usage-queue</code> to find jobs waiting for included capacity.</li>
    <li>After reviewing the selected job, use <code>usage-retry</code> for an explicit retry or <code>usage-cancel</code> to stop waiting.</li>
    <li>Use <code>usage-reconcile</code> to count expired legacy reasoning records with no replay request. It archives them only when you choose to apply.</li>
    <li>Use <code>usage-recover</code> to preview a native quota failure under its original job ID; apply only with the recorded reset evidence. Use <code>usage-reset-report</code> to record discretionary resets.</li>
    <li>Inspect Decision Auth holds with <code>usage-auth-preview</code>; use <code>usage-auth-rearm</code> only for explicitly approved IDs and the matching fingerprint.</li>
    <li>Use <code>usage-allow-same-family</code> only for an explicitly approved orchestration; use <code>usage-priority</code> or <code>usage-reorder</code> to arrange waiting work. Reordering can use the current queue revision to prevent stale updates.</li>
  </ol>
</section>
