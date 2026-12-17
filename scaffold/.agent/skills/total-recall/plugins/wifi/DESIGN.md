---
name: Wi-Fi
description: OS-level Wi-Fi link telemetry, nearby network scans, saved profiles, and mesh fleet radio status from live host readings.
tokens:
  color-primary: "#0f766e"
  color-accent: "#14b8a6"
  color-ok: "#047857"
  color-warn: "#b45309"
  color-danger: "#b91c1c"
  color-text: "#0f172a"
  color-muted: "#475569"
  color-line: "#cbd5e1"
  color-surface: "#f8fafc"
  font-body: "'IBM Plex Sans', system-ui, -apple-system, sans-serif"
  font-mono: "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace"
  radius: "6px"
  motion: "150ms ease-out"
  density: "compact"
  touch-target: "44px"
components:
  wifi-status-card:
    backgroundColor: "{tokens.color-surface}"
    textColor: "{tokens.color-text}"
    borderColor: "{tokens.color-line}"
    borderWidth: 1px
    borderStyle: solid
    padding: 14px
    rounded: "{tokens.radius}"
  wifi-scan-table:
    backgroundColor: "{tokens.color-surface}"
    textColor: "{tokens.color-text}"
    borderColor: "{tokens.color-line}"
    borderWidth: 1px
    borderStyle: solid
    padding: 14px
    rounded: "{tokens.radius}"
  wifi-preferred-list:
    backgroundColor: "{tokens.color-surface}"
    textColor: "{tokens.color-text}"
    borderColor: "{tokens.color-line}"
    borderWidth: 1px
    borderStyle: solid
    padding: 14px
    rounded: "{tokens.radius}"
  wifi-fleet-board:
    backgroundColor: "{tokens.color-surface}"
    textColor: "{tokens.color-text}"
    borderColor: "{tokens.color-line}"
    borderWidth: 1px
    borderStyle: solid
    padding: 14px
    rounded: "{tokens.radius}"
  wifi-action-bar:
    backgroundColor: "{tokens.color-surface}"
    textColor: "{tokens.color-text}"
    borderColor: "{tokens.color-primary}"
    borderWidth: 1px
    borderStyle: solid
    padding: 12px
    rounded: "{tokens.radius}"
---

# DESIGN.md — Wi-Fi

The native Home panel (`<tr-wifi-home>`) and its SSSS blocks share these tokens.

## Visual Identity & Typography

- **Palette:** Slate ink (`--color-text`) on cool instrument surface (`--color-surface`), anchored by RF teal (`--color-primary` / `--color-accent`). Status channels use semantic tokens (`--color-ok`, `--color-warn`, `--color-danger`) paired with explicit text labels.
- **Typography:** `IBM Plex Sans` for labels and headings; tabular monospace (`--font-mono`, `font-variant-numeric: tabular-nums`) for IPv4 addresses, channels, RSSI/noise, MAC addresses, and ISO timestamps.
- **Layout:** Compact two-column telemetry ledger on desktop, single column on narrow viewports. Every interactive control meets the `44px` minimum touch target.
- **Motion:** Transitions use `--motion` for live state changes only and disable under `prefers-reduced-motion: reduce`.

## Honest States

- **Active with macOS Privacy Redaction:** When `connected` is `true` and `ssidRedacted` is `true`, display `Connected (SSID redacted by macOS privacy)` alongside live IPv4, gateway, and security mode. Never render a redacted network as disconnected.
- **Unavailable / Error:** Display the exact error code, message, and last attempt timestamp. Never render fabricated signal bars, placeholder SSIDs, or synthetic green status badges.
- **Partial Fleet:** Unconfigured or unreachable mesh nodes remain visible with their exact state and remediation command (`total-recall mesh access import`).

## Accessibility

- Color never carries state alone; every status pill pairs color with a word (`Connected`, `Disconnected`, `Radio Off`, `Error`).
- Destructive and mutating controls (`Turn Radio Off`, `Forget`, `Connect`) require explicit operator confirmation and clear focus rings.

Home now presents structured responsive tables for nearby networks, saved profiles, mesh coverage and passive diagnosis, plus committed evidence receipts. Old readings are explicitly stale; power-off confirmation is scoped to the observed interface and expires after ten seconds. The Linux radio command is host-wide. Missing fleet observations are not outage claims. The isolated 390px Chromium fixture verifies click handling and horizontal viewport fit; no native host mutation is exercised.
