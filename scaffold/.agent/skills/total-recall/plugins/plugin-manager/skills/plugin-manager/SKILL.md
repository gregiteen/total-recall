---
name: plugin-manager
description: Autonomous plugin lifecycle manager for Total Recall plugins (create, install, update, refresh, info, library, vendor, audit-skills, and audit-lifecycle).
repo_scoped: false
metadata:
  version: "0.1.5"
---

# Plugin Manager (`total-recall plugin-manager` / `total-recall plugin`)

Use this plugin when creating, installing, inspecting, refreshing, updating, vendoring, or auditing Total Recall plugins.

## Rules
1. Never hand-build `plugin.json` or plugin folder layout from scratch — always use `total-recall plugin-manager create <id> ...` (which ships `skills/<id>/SKILL.md` and `manifest.skills` by default and requests private GitHub provisioning). Choose `--local-only` explicitly for offline work; use `--public` only when authorized. Never guess an origin, skip a failed identity check or upload code without the Git owner gate.
2. Keep `manifest.skills` aligned with the declared skill. Use Skill Manager to update the canonical skill, and record the requirement and resulting source revision in the owning project.
3. After plugin changes, run `total-recall plugin refresh` and verify with `total-recall plugin info <id>`, `total-recall plugin-manager audit-skills --json`, and `total-recall plugin-manager audit-lifecycle --plugin <id> --json`.
4. Every plugin keeps operator-specific stack and information out of its code and manifest. Paths, usernames, hostnames, mesh addresses, node names, provider accounts and personal repositories come from configuration, Auth, the project registry or the host's resolvers. Move a hardcoded value to configuration; never delete it. Prove the configured value reproduces today's behavior with a test before removing the literal. A hardcoded value is a defect to report to the operator, never a default.

## Mandatory End-to-End Plugin Lifecycle Checklist

Plugin Manager owns and enforces the complete end-to-end plugin lifecycle. Every Total Recall plugin must complete every stage in order before its owning project can be archived:

1. **(a) Scaffold inside `TR_REPOSITORIES_ROOT`**: Create the plugin repository with `total-recall plugin-manager create <id> ...` inside `TR_REPOSITORIES_ROOT` (defaults to private GitHub provisioning; use `--local-only` only for offline work and `--public` only when explicitly authorized). Never hand-build `plugin.json` or repo layout from scratch.
2. **(b) Current compatible core dependencies**: Declare current compatible `@gregiteen/ssss-cli` and `total-recall-brain` versions in `package.json` matching the host fleet baseline.
3. **(c) Project brain, SSSS vault, and quality gates**: Run `total-recall init --project --yes` in the plugin repository so it has a registered project brain, an SSSS vault (`.agent/skills/total-recall`), and configured `code-quality` gates.
4. **(d) Per-repo Project Manager 5-doc set**: Maintain the plugin repository's own Project Manager 5-doc set under `docs/projects/<state>/<PROJECT>/` (`<PROJECT>_AUDIT.md`, `<PROJECT>_PRD.md`, `<PROJECT>_ARCHITECTURE.md`, `<PROJECT>_DEVELOPMENT_PLAN.md`, and `<PROJECT>_PROJECT_TRACKER.md` with an `Action Log`) tracked via `total-recall project-manager`. Record design decisions, changes, and verification evidence in the repo's tracker.
5. **(e) Bespoke interactive native Home UI**: For every non-brick plugin, author a bespoke interactive native Home UI (the relative `.js` or `.mjs` module of the panel selected by `ui.home`, plus `DESIGN.md`, declared in `plugin.json`) that exposes all configs, preferences, workflows, and primary actions interactively — never read-only tables, CLI help wrappers, or placeholder dashboards.
6. **(f) Skills and compliance verification**: Ensure `plugin.json` declares `manifest.skills` pointing to a valid `SKILL.md`, and verify both `total-recall plugin-manager audit-skills --json` and `total-recall code-quality plugin-check` pass with zero errors.
7. **(g) Global link and inventory refresh**: Install the plugin globally via `total-recall plugin-manager install <path> --link` and rebuild inventories with `total-recall plugin-manager refresh` — never maintain per-repo copies of plugins.
8. **(h) Clean push to private GitHub repo**: Verify `git remote origin` is configured, working tree is clean, all quality gates pass, and push cleanly to the private GitHub repository through the Git owner gate.
9. **(i) Publish to the Total Recall Plugin Store and share**: Publish to the Total Recall Plugin Store via `total-recall plugin-manager publish <id>` (never publish plugins to public npm) and share via `total-recall plugin-manager share <id>`.
10. **(j) Mesh fleet deployment and live verification**: Deploy across the Mesh fleet and verify live execution, native Home rendering, and operations on target nodes before archiving the owning project.

Run `total-recall plugin-manager audit-lifecycle --path <checkout> --json` (or `--plugin <id> --json`) to verify checkout readiness against these lifecycle gates. Add `--release-receipt <cq-uuid>` to require Code Quality's recorded exact committed Cloudroom release evidence. A normal scaffold audit has `releaseEvidenceVerified:false`; configured gates alone never prove release qualification. A named receipt audit starts no gates and does not prove publication or deployment.

## Mandatory Home design and functionality SOP

The native Home is the primary product, not a secondary wrapper for CLI commands. Every user-facing plugin must ship an outstanding, bespoke, operational Home. Treat Home quality as a release acceptance gate, not optional polish.

- During audit and PRD, identify the real operator jobs, frequent decisions, data sources and workflows; make the Home the fastest way to perform them. Inspect existing UI, design skills, owner operations and current user requirements before authoring.
- Use Plugin Manager to scaffold new plugins with UI authoring enabled; for existing plugins, extend their native Home in place. Author a complete DESIGN.md, purposeful responsive HTML/CSS, native ui.home, and reusable validated SSSS chunks. Use the Design plugin to inspect and validate the actual DESIGN.md with design status and design tokens, and derive CSS using design css. Consume the canonical tokens; do not duplicate or hardcode a competing palette, typography or spacing system. Record the verified token source and browser review in the project tracker. Do not use generic generated dashboards, CLI help pages, decorative placeholder metrics or duplicate stand-alone UIs as substitutes.
- Prioritize information hierarchy, efficient navigation, readable typography, visual consistency, useful density, accessibility, and polished empty/loading/error states. Design deliberately for desktop, tablet and mobile. Avoid unnecessary clicks, forms and clutter.
- Bind real workflows and live data to the exact owner plugin operations and verified outputs. Provide functional search/filtering, contextual actions, review and confirmation appropriate to the task, clear outcome feedback, and recovery paths. All primary workflows must be usable in the Home wherever authorized. A blocked operation needs an explicit reason and safe next step, not a fake button or fabricated result.
- Preserve Auth, SSSS, scoped permissions, payment approvals, idempotency, and tenant boundaries. Never weaken a security control for UI convenience or expose secrets or personal configuration in source, metadata or screenshots.
- Before declaring ready, use actual rendered browser testing at desktop (1440px), tablet (768px) and mobile (390px) widths. Inspect screenshots and interaction results; check overflow, keyboard focus, labels, contrast, responsive layout, success/failure states, and primary workflows with safe fixtures or authorized real data. Record exact revision, test results, screenshots or review references, and unresolved limitations in the private project tracker. Test the installed native Home, not only an isolated HTML mock.
- A valid manifest, passing CLI tests or installed package alone does not establish Home readiness. Do not publish as a finished user-facing release or archive its project until the design and functionality acceptance evidence is verified. Genuine capability-only bricks remain UI-free; do not classify a user-facing plugin as a brick to avoid this gate.
- Audit existing Homes against this standard during maintenance. Prioritize deficiencies by impact and keep remediation tracked; never claim portfolio-wide compliance without evidence.


## Commands
- `total-recall plugin-manager status --json` — list implemented subcommands.
- `total-recall plugin-manager audit-skills --json` — verify all installed plugins declare `manifest.skills` and ship `SKILL.md`.
- `total-recall plugin-manager audit-lifecycle [--path PATH | --plugin ID] [--json]` — audit a plugin checkout against the end-to-end lifecycle gates (`package.json` versions, `manifest.skills` + `SKILL.md`, registered project brain + SSSS, per-repo `docs/projects/` 5-doc Project Manager set, interactive Home UI, `origin` remote, and clean git status).
- `total-recall plugin-manager dependency-audit --json` — read installed owner host versions, realpaths and shared targets.
- `total-recall plugin-manager dependency-migrate --plugin ID --checkout ABSOLUTE_PATH --json` — preview one owner. Apply only during a quiesced maintenance window with `--apply --quiesced --shared-host APPROVED_REALPATH`. Retain the reported rollback directory.
- `total-recall plugin-manager list|info|library|refresh|create|install|update|vendor` — delegates to `total-recall plugin <cmd>`.
