---
colors:
  paper: "#ffffff"
  panel: "#f8fafc"
  surface: "#ffffff"
  surfaceDark: "#09090b"
  panelDark: "#111114"
  ink: "#1e293b"
  inkDark: "#f4f4f5"
  text: "#111113"
  muted: "#475569"
  border: "#e2e8f0"
  primary: "#111113"
  secondary: "#09090b"
  accent: "#1e293b"
  success: "#047857"
  amber: "#b45309"
  danger: "#b91c1c"
typography:
  fontFamily:
    heading: "'Inter', -apple-system, BlinkMacSystemFont, sans-serif"
    body: "'Inter', -apple-system, BlinkMacSystemFont, sans-serif"
    code: "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace"
  scale:
    h1: "2.25rem"
    h2: "1.5rem"
    h3: "1.125rem"
    body: "0.875rem"
    caption: "0.75rem"
rounded:
  sm: "7px"
  md: "10px"
  lg: "14px"
  full: "9999px"
spacing:
  xs: "4px"
  sm: "8px"
  md: "16px"
  lg: "24px"
  xl: "32px"
---

# present (`present.dev`) — Minimal Sheer Surface Design System

Canonical design specifications for `present` web surfaces, native Plugin Homes, and portable `.present` SSSS workspaces.

## Visual Identity & Wordmark

- **Wordmark (`present|` / `present.dev|`):** Lowercase `Inter` (`500` weight, `-0.03em` tracking) in crisp ink (`#111113` on light paper, `#f4f4f5` on dark obsidian) followed by a baseline-aligned blinking thin-bar cursor (`present|`). When `.dev` is included (`present.dev|`), `.dev` renders at `42%` ink opacity.
- **Icon Mark (`p|`):** Matching lowercase `p` + baseline thin-bar cursor inside a `64x64` (`rx="14"`) hairline-framed tile (`present-mark-light.svg` and `present-mark-dark.svg`).
- **White Sheer & Subtle Single-Color Ink:** Interfaces use a translucent white sheer veil (`rgba(255, 255, 255, 0.82)` with `24px–26px` backdrop blur; `rgba(11, 11, 14, 0.82)` in dark mode) over a subtle single-color slate wash (`#1e293b` ink, `#475569` muted). Never render busy multi-widget dashboards, neon glows, or rainbow badge clutter.

## Shell & Plugin Home Interaction Contract

- **Single Slide-Over Sheer Drawer:** Closed by default; opened from the top-left `p|` edge handle without reserving a permanent sidebar column.
- **Edge-to-Edge Plugin Home Canvas:** Native Plugin Homes inherit `--tr-surface`, `--tr-ink`, `--tr-muted`, `--tr-hairline`, `--tr-font-sans`, `--tr-font-mono`, and `--tr-radius` directly with `44px` minimum touch targets.
- **Fulfillment-First Actions:** Project Manager and operational views surface concise tabular numbers (`pending`, `ready`, `fulfilled`) paired strictly with direct fulfillment action buttons as work arrives from agents.
