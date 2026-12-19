---
name: Decisions
description: Typed decisions with confidence gates, question-set fallbacks and a recorded decision log for a Total Recall brain.
colors:
  primary: "#7c3aed"
  primary-hover: "#8b5cf6"
  background: "#13111c"
  surface: "#1c1829"
  line: "#3b2a63"
  text: "#f3e8ff"
  muted: "#c4b5fd"
  accent: "#c084fc"
  on-primary: "#ffffff"
  ok: "#34d399"
  warn: "#fbbf24"
  danger: "#f87171"
typography:
  body:
    fontFamily: "'Outfit', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"
    fontSize: 13px
    fontWeight: 500
  heading:
    fontFamily: "'Outfit', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"
    fontSize: 18px
    fontWeight: 800
  label:
    fontFamily: "'Outfit', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"
    fontSize: 11px
    fontWeight: 700
  mono:
    fontFamily: "'JetBrains Mono', ui-monospace, monospace"
    fontSize: 12px
    fontWeight: 500
rounded:
  sm: 4px
  md: 8px
  pill: 999px
spacing:
  xs: 4px
  sm: 8px
  md: 12px
  lg: 16px
components:
  section:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    rounded: "{rounded.md}"
    padding: "{spacing.md}"
  outcome-chip:
    textColor: "{colors.ok}"
    typography: "{typography.label}"
    rounded: "{rounded.pill}"
    padding: "{spacing.xs}"
  gate-meter:
    backgroundColor: "{colors.background}"
    textColor: "{colors.accent}"
    rounded: "{rounded.pill}"
    height: 6px
  question-chip:
    backgroundColor: "{colors.background}"
    textColor: "{colors.text}"
    typography: "{typography.mono}"
    rounded: "{rounded.sm}"
    padding: "{spacing.xs}"
  set-row:
    backgroundColor: "{colors.background}"
    textColor: "{colors.text}"
    rounded: "{rounded.sm}"
    padding: "{spacing.sm}"
  event-row:
    backgroundColor: "{colors.background}"
    textColor: "{colors.text}"
    typography: "{typography.mono}"
    rounded: "{rounded.sm}"
    padding: "{spacing.sm}"
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.on-primary}"
    typography: "{typography.label}"
    rounded: "{rounded.sm}"
    padding: "{spacing.sm}"
  button-primary-hover:
    backgroundColor: "{colors.primary-hover}"
  button-secondary:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    typography: "{typography.label}"
    rounded: "{rounded.sm}"
    padding: "{spacing.sm}"
  notice:
    backgroundColor: "{colors.background}"
    textColor: "{colors.muted}"
    rounded: "{rounded.sm}"
    padding: "{spacing.sm}"
---

# Decisions

## Overview

An operator console for typed decisions. It answers three questions, in this order: can a decision run here (a model is selected and the decision key is listed in Auth), what will be asked (each question set with its questions, gates and fallback), and what was decided (the recorded log with outcome and provenance). Every value comes from the plugin's own JSON operations. Anything not reported renders as a dash.

## Colors

Obsidian background with violet surfaces and a violet primary. Outcomes use the state colors: `ok` when every gate was met, `warn` for an abstention or a set fallback, `danger` for a failed request. `accent` draws the observed confidence on a gate meter. Text uses `text` on `surface`, with `muted` for labels.

## Typography

Outfit for prose, labels and the page heading. JetBrains Mono for anything an operator might copy or compare: set ids, question keys, thresholds, confidences, timings and timestamps.

## Components

- `section`: one bordered panel per question the page answers (setup, question sets, decision log, smoke test, compose).
- `outcome-chip`: decision, abstained, set fallback or failed, coloured by state.
- `gate-meter`: observed confidence as a bar with the gate threshold marked. Only drawn when a provider answered.
- `question-chip`: one question key with its type.
- `set-row`: one question set with owner, fallback, gates and its run action.
- `event-row`: one recorded decision with time, set, outcome and provenance.
- `button-primary`: an operator-triggered action that calls the decision provider or publishes a page. Touch targets are at least 44px.
- `button-secondary`: a local read the operator asks for, such as refresh or validate.
- `notice`: unavailable, failed or explanatory text.

## Do's and Don'ts

- Do keep provider answer, abstention, set fallback and failure visibly distinct.
- Do show a fallback's confidence as a dash. It was not observed.
- Don't show model ids, endpoint hosts or credential values.
- Don't run a decision, smoke test or compose on load.
- Respect `prefers-reduced-motion`.
