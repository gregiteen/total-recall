---
type: ui-chunk:chunk
plugin: decision
id: log
title: Decision log
description: Recorded decisions from the vault event log, each with time, question set, outcome, provenance, latency, reported cost and per-question confidence against its gate.
timestamp: '2026-11-08T08:12:00Z'
intents:
  - review recorded decisions
  - see which decisions abstained or fell back
  - audit decisions for a question set
surfaces:
  - page
operations:
  - log
data:
  - log:/ok
  - log:/count
  - log:/events
panel: home
---
<style>
  .dec-log { color: var(--colors-text, #f3e8ff); background: var(--colors-surface, #1c1829); border: 1px solid var(--colors-line, #3b2a63); border-radius: var(--rounded-md, 8px); padding: var(--spacing-md, 12px); font-family: var(--typography-body-font-family, 'Outfit', sans-serif); font-size: var(--typography-body-font-size, 13px); }
  .dec-log h3 { margin: 0 0 var(--spacing-sm, 8px); font-size: var(--typography-label-font-size, 11px); letter-spacing: 0.05em; text-transform: uppercase; color: var(--colors-accent, #c084fc); }
  .dec-log .row { display: flex; gap: var(--spacing-sm, 8px); flex-wrap: wrap; align-items: center; background: var(--colors-background, #13111c); border: 1px solid var(--colors-line, #3b2a63); border-radius: var(--rounded-sm, 4px); padding: var(--spacing-sm, 8px); font-family: var(--typography-mono-font-family, 'JetBrains Mono', monospace); font-size: var(--typography-mono-font-size, 12px); }
  .dec-log .label { color: var(--colors-muted, #c4b5fd); font-family: var(--typography-body-font-family, 'Outfit', sans-serif); }
  .dec-log p { margin: var(--spacing-sm, 8px) 0 0; color: var(--colors-muted, #c4b5fd); }
</style>
<section class="dec-log" data-design-component="section">
  <h3>Decision log</h3>
  <div class="row" data-design-component="event-row">
    <span>time UTC</span><span>set id</span><span class="label">outcome</span><span class="label">answered by the decision provider or the set fallback</span>
  </div>
  <p>Each recorded decision keeps its latency, reported cost, a short state hash instead of the state itself, and every question's answer, confidence and gate. Fallback entries show no confidence because none was observed.</p>
  <p>The log is read oldest first, up to 100 entries. Open the Decisions page to read it.</p>
</section>
