---
type: ui-chunk:chunk
plugin: plugin-manager
id: plugin-audits
title: Skill & Dependency Audits
description: Verify SKILL.md compliance across installed plugins and run shared dependency audits, migrations, and finalization.
timestamp: "2026-12-03T05:13:00Z"
intents:
  - audit plugin skills coverage
  - audit and migrate shared plugin dependencies
surfaces: [page, right]
panel: home
operations: [audit-skills, dependency-audit, dependency-migrate, dependency-finalize]
data:
  - "audit-skills:/compliant"
  - "audit-skills:/total"
---

<section data-design-component="notice" aria-label="Skill and Dependency Audits">
  <h2>Skill & Dependency Audits</h2>
  <p>Verify every installed plugin ships <code>SKILL.md</code> and audit or migrate owner dependencies to the shared store.</p>
</section>
