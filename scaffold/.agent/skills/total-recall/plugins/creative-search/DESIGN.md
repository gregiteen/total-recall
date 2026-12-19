---
version: alpha
name: Source Desk
description: An editorial search desk for ranked sources and engine evidence.
colors:
  background: "#f5eee8"
  surface: "#fffbf7"
  text: "#382431"
  muted: "#65515d"
  primary: "#773b54"
  on-primary: "#ffffff"
  border: "#cbb8bd"
  accent: "#a04c32"
typography:
  title:
    fontFamily: "Georgia, serif"
    fontSize: 52px
    fontWeight: 700
    lineHeight: 1.02
  body:
    fontFamily: "system-ui, sans-serif"
    fontSize: 15px
    lineHeight: 1.55
  label:
    fontFamily: "ui-monospace, monospace"
    fontSize: 12px
    fontWeight: 650
    letterSpacing: 0.06em
rounded:
  sm: 4px
  md: 8px
spacing:
  sm: 8px
  md: 16px
  lg: 24px
  touch: 44px
components:
  source-note:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    typography: "{typography.body}"
    padding: "{spacing.md}"
    rounded: "{rounded.sm}"
  desk-label:
    textColor: "{colors.accent}"
    typography: "{typography.label}"
---

# Source Desk

## Overview

The desk is an indexed bibliography. Start with a question, refine its scope, then read the returned citations and their coverage.

## Colors

Use warm paper, plum ink, and clay markers. Give controls strong contrast and pair degraded engine evidence with a visible label.

## Typography

Use an editorial serif masthead and readable body text. Reserve monospace for source addresses and evidence labels.

## Layout

Keep the query prominent and put the ranked sources below. Present diagnostics in a separate disclosure and let all controls wrap in a compact drawer.

## Elevation & Depth

Use horizontal rules to separate sources. Keep diagnostics on a pale panel.

## Shapes

Use small radii and visible focus outlines. Give every interactive element a target height of at least 44 pixels.

## Components

A source note supports one research decision. Desk labels distinguish query, research, engine coverage and memory.

## Do's and Don'ts

Show real result counts and distinguish partial engine responses from empty searches. Render external excerpts as text. Save findings through the explicit owner command.
