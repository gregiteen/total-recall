---
type: ui-chunk:chunk
plugin: decision
id: run
title: Decision outcome
description: The result of running a question set or inline questions through the decision provider. Separates a gated decision, an abstention, a question-set fallback and a failure, with each answer's confidence against its gate.
timestamp: '2026-11-08T08:12:00Z'
intents:
  - run a decision for a question set
  - see whether a decision passed its gates
  - see why a decision abstained
  - see whether a fallback was used
surfaces:
  - page
operations:
  - run
data:
  - run:/ok
  - run:/outcome
  - run:/act
  - run:/answers
  - run:/fallback
  - run:/latency_ms
  - run:/cost_usd
  - run:/model
  - run:/endpoint
  - run:/error
panel: home
---
<style>
  .dec-run { color: var(--colors-text, #f3e8ff); background: var(--colors-surface, #1c1829); border: 1px solid var(--colors-line, #3b2a63); border-radius: var(--rounded-md, 8px); padding: var(--spacing-md, 12px); font-family: var(--typography-body-font-family, 'Outfit', sans-serif); font-size: var(--typography-body-font-size, 13px); }
  .dec-run h3 { margin: 0 0 var(--spacing-sm, 8px); font-size: var(--typography-label-font-size, 11px); letter-spacing: 0.05em; text-transform: uppercase; color: var(--colors-accent, #c084fc); }
  .dec-run ul { list-style: none; margin: 0; padding: 0; display: grid; gap: var(--spacing-xs, 4px); }
  .dec-run .chip { font-size: var(--typography-label-font-size, 11px); font-weight: 700; text-transform: uppercase; padding: 0 var(--spacing-sm, 8px); border-radius: var(--rounded-pill, 999px); border: 1px solid currentColor; }
  .dec-run .ok { color: var(--colors-ok, #34d399); }
  .dec-run .warn { color: var(--colors-warn, #fbbf24); }
  .dec-run .bad { color: var(--colors-danger, #f87171); }
  .dec-run .meter { position: relative; display: inline-block; vertical-align: middle; width: 96px; height: 6px; border-radius: var(--rounded-pill, 999px); background: var(--colors-background, #13111c); border: 1px solid var(--colors-line, #3b2a63); }
  .dec-run .fill { position: absolute; inset: 0 auto 0 0; width: 82%; border-radius: inherit; background: var(--colors-accent, #c084fc); }
  .dec-run .mark { position: absolute; top: -3px; bottom: -3px; left: 70%; width: 2px; background: var(--colors-text, #f3e8ff); }
  .dec-run p { margin: var(--spacing-sm, 8px) 0 0; color: var(--colors-muted, #c4b5fd); }
</style>
<section class="dec-run" data-design-component="section">
  <h3>Decision outcome</h3>
  <ul>
    <li><span class="chip ok" data-design-component="outcome-chip">Decision</span> the provider answered and every confidence met its gate.</li>
    <li><span class="chip warn">Abstained</span> the provider answered and at least one confidence fell below its gate, so nothing acts on it.</li>
    <li><span class="chip warn">Set fallback</span> no provider answer arrived and the question set fallback applies. No confidence was observed.</li>
    <li><span class="chip bad">Failed</span> the request could not be made, for example no model selected or no key in Auth.</li>
  </ul>
  <p>Each answer is read by its question type: an option for choice, yes or no for noul, a number for score. Confidence is drawn against the gate: <span class="meter" data-design-component="gate-meter" role="img" aria-label="how the confidence bar marks the gate"><span class="fill"></span><span class="mark"></span></span> the bar is the confidence and the line is the gate.</p>
  <p>Every run is recorded in the decision log. Run a set from the Decisions page.</p>
</section>
