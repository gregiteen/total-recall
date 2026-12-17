---
name: ssss
description: "Canonical SSSS distribution, scaffolding and validation for Total Recall installations."
version: 0.2.10
repo_scoped: false
---

# SSSS

Canonical SSSS distribution, scaffolding and validation for Total Recall installations.

## When to Use

Use the `ssss` Total Recall plugin (`total-recall ssss`) instead of ad-hoc scripts or raw commands whenever working on ssss tasks.

## Commands

```bash
total-recall ssss --help
total-recall ssss status  # Inspect the installed engine, skill and full scaffold
total-recall ssss repair  # Restore missing or previously repinned managed SSSS installation files
total-recall ssss validate  # Validate a document against the effective SSSS registry
total-recall ssss registry  # Verify the effective registry against a lock file
total-recall ssss scaffold  # Create a complete canonical SSSS project
total-recall ssss conformance  # Run the canonical reference engine conformance suite
```

## Carrying an SSSS release

Installations receive SSSS only through this plugin. A new SSSS release is not propagated until the plugin carries that version and `total-recall ssss repair` has restored each brain's SSSS scaffold, on every node. Until then every root still pinned to the old version fails validation against the canonical package, so a version that is only on npm is not released. The SSSS repository's release procedure does both steps (its `verify-publish.mjs` runs `propagate-release.mjs <version>`); confirm with `total-recall ssss status` that each installation reads the released version.

## Owned Raw Commands

This plugin owns: `npx\s+(--yes\s+)?@gregiteen/ssss-cli\s+new\b`.
