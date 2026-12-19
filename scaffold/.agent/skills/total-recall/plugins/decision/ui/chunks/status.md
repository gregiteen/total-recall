---
type: ui-chunk:chunk
plugin: decision
id: status
title: Decision readiness
description: Whether a decision can run on this brain, from the status read. Shows whether a decision model is selected, whether the decision key is listed in Auth, how many question sets the vault holds and where the vault is.
timestamp: '2026-11-08T08:12:00Z'
intents:
  - check whether decisions can run here
  - check whether a decision model is selected
  - check whether the decision key is in Auth
  - count question sets in the vault
surfaces:
  - page
operations:
  - status
data:
  - status:/configured
  - status:/has_key
  - status:/key_source
  - status:/question_sets
  - status:/vault_dir
  - status:/version
  - status:/model
  - status:/endpoint
  - status:/implemented_commands
  - status:/ok
  - status:/error
panel: home
---
<style>
  .dec-status { color: var(--colors-text, #f3e8ff); background: var(--colors-surface, #1c1829); border: 1px solid var(--colors-line, #3b2a63); border-radius: var(--rounded-md, 8px); padding: var(--spacing-md, 12px); font-family: var(--typography-body-font-family, 'Outfit', sans-serif); font-size: var(--typography-body-font-size, 13px); }
  .dec-status h3 { margin: 0 0 var(--spacing-sm, 8px); font-size: var(--typography-label-font-size, 11px); letter-spacing: 0.05em; text-transform: uppercase; color: var(--colors-accent, #c084fc); }
  .dec-status dl { display: grid; grid-template-columns: max-content 1fr; gap: var(--spacing-xs, 4px) var(--spacing-md, 12px); margin: 0; }
  .dec-status dt { color: var(--colors-muted, #c4b5fd); }
  .dec-status dd { margin: 0; }
  .dec-status code { font-family: var(--typography-mono-font-family, 'JetBrains Mono', monospace); font-size: var(--typography-mono-font-size, 12px); }
  .dec-status .chip { font-size: var(--typography-label-font-size, 11px); font-weight: 700; text-transform: uppercase; padding: 0 var(--spacing-sm, 8px); border-radius: var(--rounded-pill, 999px); border: 1px solid currentColor; }
  .dec-status .ok { color: var(--colors-ok, #34d399); }
  .dec-status .warn { color: var(--colors-warn, #fbbf24); }
  .dec-status p { margin: var(--spacing-sm, 8px) 0 0; color: var(--colors-muted, #c4b5fd); }
</style>
<section class="dec-status" data-design-component="section">
  <h3>Decision readiness</h3>
  <dl>
    <dt>Verdict</dt><dd><span class="chip ok" data-design-component="outcome-chip">Ready to decide</span> only when a model is selected and the decision key is listed in Auth. Otherwise <span class="chip warn">Not ready</span>, with what is missing.</dd>
    <dt>Decision model</dt><dd>Selected or not selected. The model id itself is not shown.</dd>
    <dt>Decision key</dt><dd>Listed in Auth, not found, or Auth metadata unavailable. The key value never leaves Auth.</dd>
    <dt>Question sets</dt><dd>The number of <code>decision_questions</code> documents under <code>decisions/</code> in the vault.</dd>
    <dt>Vault</dt><dd>The vault directory the plugin reads sets from and records decisions to.</dd>
  </dl>
  <p>Open the Decisions page for the live reading.</p>
</section>
