---
type: ui-chunk:chunk
plugin: decision
id: test
title: Decision smoke test
description: A single readiness question sent to the decision provider with the selected model, reporting whether it answered yes above its gate, with the confidence, latency and reported cost. Not recorded in the decision log.
timestamp: '2026-11-08T08:12:00Z'
intents:
  - check that the decision provider answers
  - test the selected decision model
surfaces:
  - page
operations:
  - test
data:
  - test:/ok
  - test:/ready
  - test:/confidence
  - test:/act
  - test:/latency_ms
  - test:/cost_usd
  - test:/model
  - test:/endpoint
  - test:/error
panel: home
---
<style>
  .dec-test { color: var(--colors-text, #f3e8ff); background: var(--colors-surface, #1c1829); border: 1px solid var(--colors-line, #3b2a63); border-radius: var(--rounded-md, 8px); padding: var(--spacing-md, 12px); font-family: var(--typography-body-font-family, 'Outfit', sans-serif); font-size: var(--typography-body-font-size, 13px); }
  .dec-test h3 { margin: 0 0 var(--spacing-sm, 8px); font-size: var(--typography-label-font-size, 11px); letter-spacing: 0.05em; text-transform: uppercase; color: var(--colors-accent, #c084fc); }
  .dec-test dl { display: grid; grid-template-columns: max-content 1fr; gap: var(--spacing-xs, 4px) var(--spacing-md, 12px); margin: 0; }
  .dec-test dt { color: var(--colors-muted, #c4b5fd); }
  .dec-test dd { margin: 0; }
  .dec-test .chip { font-size: var(--typography-label-font-size, 11px); font-weight: 700; text-transform: uppercase; padding: 0 var(--spacing-sm, 8px); border-radius: var(--rounded-pill, 999px); border: 1px solid currentColor; }
  .dec-test .ok { color: var(--colors-ok, #34d399); }
  .dec-test .warn { color: var(--colors-warn, #fbbf24); }
  .dec-test p { margin: var(--spacing-sm, 8px) 0 0; color: var(--colors-muted, #c4b5fd); }
</style>
<section class="dec-test" data-design-component="section">
  <h3>Decision smoke test</h3>
  <dl>
    <dt>Verdict</dt><dd><span class="chip ok" data-design-component="outcome-chip">Ready</span> when the provider answers yes at or above the gate, otherwise <span class="chip warn">Not ready</span>.</dd>
    <dt>Confidence</dt><dd>The probability behind the answer.</dd>
    <dt>Latency</dt><dd>Time for the provider to answer, in milliseconds.</dd>
    <dt>Reported cost</dt><dd>The cost the provider reported for this call.</dd>
  </dl>
  <p>The test calls the decision provider, so it only runs when you start it from the Decisions page.</p>
</section>
