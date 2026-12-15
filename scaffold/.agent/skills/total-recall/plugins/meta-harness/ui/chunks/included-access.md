---
type: ui-chunk:chunk
plugin: meta-harness
id: included-access
title: Inspect included access
description: Review the saved usage policy and the separate approval paths for provider bindings.
timestamp: "2026-12-03T06:20:00Z"
intents: [check included usage policy, inspect harness billing bindings, verify approved connector access, bind a signed-in plan]
surfaces: [page, right]
operations: [included-status, included-enforce, included-bind-claude, included-bind-claude-plan, included-bind-claude-token, included-unbind-claude, included-bind-agy, openrouter-bind, harness]
data: ["included-status:/enabled", "included-status:/policyVersion"]
---

<section>
  <h2>Inspect included access</h2>
  <p>Read <code>included-status</code> to check the saved policy. The policy distinguishes included subscription access from approved provider bindings.</p>
  <p>Use the owning CLI for an explicit enforcement or binding change. Validate billing evidence and use the Auth store for credential references.</p>
  <p><code>included-bind-claude-token</code> binds a subscription token already saved in Auth, once the provider accepts it. <code>included-bind-agy</code> binds the signed-in personal plan and refuses while saved settings select a key, paid credits or a cloud project.</p>
</section>
