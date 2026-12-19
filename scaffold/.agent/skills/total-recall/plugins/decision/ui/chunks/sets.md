---
type: ui-chunk:chunk
plugin: decision
id: sets
title: Question sets
description: The decision question sets in the vault, each with its question keys, per-question confidence gates, fallback and owner, plus a validation report of every set file.
timestamp: '2026-11-08T08:12:00Z'
intents:
  - list decision question sets
  - see the gates and fallback of a question set
  - validate question set files
surfaces:
  - page
operations:
  - sets
data:
  - sets:/ok
  - sets:/sets
  - sets:/data
  - sets:/results
  - sets:/total
  - sets:/passed
  - sets:/error
panel: home
---
<style>
  .dec-sets { color: var(--colors-text, #f3e8ff); background: var(--colors-surface, #1c1829); border: 1px solid var(--colors-line, #3b2a63); border-radius: var(--rounded-md, 8px); padding: var(--spacing-md, 12px); font-family: var(--typography-body-font-family, 'Outfit', sans-serif); font-size: var(--typography-body-font-size, 13px); }
  .dec-sets h3 { margin: 0 0 var(--spacing-sm, 8px); font-size: var(--typography-label-font-size, 11px); letter-spacing: 0.05em; text-transform: uppercase; color: var(--colors-accent, #c084fc); }
  .dec-sets .row { background: var(--colors-background, #13111c); border: 1px solid var(--colors-line, #3b2a63); border-radius: var(--rounded-sm, 4px); padding: var(--spacing-sm, 8px); display: grid; gap: var(--spacing-xs, 4px); }
  .dec-sets code { font-family: var(--typography-mono-font-family, 'JetBrains Mono', monospace); font-size: var(--typography-mono-font-size, 12px); }
  .dec-sets .q { font-family: var(--typography-mono-font-family, 'JetBrains Mono', monospace); font-size: 11px; padding: 0 6px; border: 1px solid var(--colors-line, #3b2a63); border-radius: var(--rounded-sm, 4px); background: var(--colors-surface, #1c1829); }
  .dec-sets .label { color: var(--colors-muted, #c4b5fd); }
  .dec-sets p { margin: var(--spacing-sm, 8px) 0 0; color: var(--colors-muted, #c4b5fd); }
</style>
<section class="dec-sets" data-design-component="section">
  <h3>Question sets</h3>
  <div class="row" data-design-component="set-row">
    <div><code>set id</code> and its question keys, each shown as <span class="q" data-design-component="question-chip">question_key</span></div>
    <div><span class="label">Gates</span> the minimum confidence each answer needs before anything acts on it, with <code>*</code> as the default for the set.</div>
    <div><span class="label">Fallback</span> the named outcome used when no provider answer arrives.</div>
    <div><span class="label">Owner</span> the plugin or app that owns the set.</div>
  </div>
  <p>Validation reports how many set files parse and pass the <code>decision_questions</code> schema, and names each failure. Run a set from the Decisions page.</p>
</section>
