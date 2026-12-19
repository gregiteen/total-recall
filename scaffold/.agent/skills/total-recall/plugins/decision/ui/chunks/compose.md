---
type: ui-chunk:chunk
plugin: decision
id: compose
title: Compose a plugin page
description: Uses Jev to select published SSSS blocks for a stated intent and publish them to a plugin Home or a named saved page in the selected brain. Reports the published path or why nothing was published.
timestamp: '2026-11-08T08:12:00Z'
intents:
  - compose a page for a plugin
  - build a dashboard view from published blocks
  - publish a contextual plugin page
  - compose a named saved page for a selected brain
surfaces:
  - page
operations:
  - compose
data:
  - compose:/ok
  - compose:/path
  - compose:/error
panel: home
---
<style>
  .dec-compose { color: var(--colors-text, #f3e8ff); background: var(--colors-surface, #1c1829); border: 1px solid var(--colors-line, #3b2a63); border-radius: var(--rounded-md, 8px); padding: var(--spacing-md, 12px); font-family: var(--typography-body-font-family, 'Outfit', sans-serif); font-size: var(--typography-body-font-size, 13px); }
  .dec-compose h3 { margin: 0 0 var(--spacing-sm, 8px); font-size: var(--typography-label-font-size, 11px); letter-spacing: 0.05em; text-transform: uppercase; color: var(--colors-accent, #c084fc); }
  .dec-compose ol { margin: 0; padding-left: var(--spacing-lg, 16px); display: grid; gap: var(--spacing-xs, 4px); }
  .dec-compose code { font-family: var(--typography-mono-font-family, 'JetBrains Mono', monospace); font-size: var(--typography-mono-font-size, 12px); }
  .dec-compose .notice { margin: var(--spacing-sm, 8px) 0 0; padding: var(--spacing-sm, 8px); background: var(--colors-background, #13111c); border-radius: var(--rounded-sm, 4px); color: var(--colors-muted, #c4b5fd); }
</style>
<section class="dec-compose" data-design-component="section">
  <h3>Compose a plugin page</h3>
  <ol>
    <li>Name the plugin by its ID and say what the page should help with.</li>
    <li>Jev selects published blocks from plugins enabled in the selected brain.</li>
    <li>For a named saved page, pass <code>--page</code>, <code>--title</code> and <code>--brain</code> to the compose command. Open the page from Saved pages in the left drawer.</li>
    <li>The dashboard publishes the page and reports its <code>path</code>, or the reason it did not publish.</li>
  </ol>
  <p class="notice" data-design-component="notice">Composing needs Total Recall with a configured dashboard connection.</p>
</section>
