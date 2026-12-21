---
type: ui-chunk:chunk
plugin: code-quality
id: test
title: Run repository tests
description: Run a configured test check and inspect its output and exit status.
timestamp: '2026-12-19T20:49:00Z'
intents: [run repository tests, run a specific test check, pass arguments to the test runner]
surfaces: [page]
operations: [test]
---
<section data-design-component="workflow">
  <h2>Run repository tests</h2>
  <p>Select the configured check with <code>--only</code>. Arguments after <code>--</code> go to the test runner. Check which tests ran before treating the result as evidence. A test run does not replace the full quality gates.</p>
</section>
