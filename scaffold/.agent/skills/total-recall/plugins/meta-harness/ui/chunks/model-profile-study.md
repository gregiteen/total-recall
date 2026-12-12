---
type: ui-chunk:chunk
plugin: meta-harness
id: model-profile-study
title: Read the model profile study
description: Review repeated multilingual Lesson Review results per model and setting, with every logged attempt and forecast.
timestamp: "2026-12-03T06:20:00Z"
intents: [compare model settings across languages, read lesson review study results, inspect logged model attempts, check forecast accuracy]
surfaces: [page, right]
operations: [profile-study-latest, profile-study-interactions, profile-study-start, profile-study-round, profile-study-regrade]
data: ["profile-study-latest:/state", "profile-study-latest:/study/roundsRecorded", "profile-study-latest:/study/measuredCases", "profile-study-latest:/study/passedCases"]
---

<section style="border-inline-start:2px solid var(--color-signal,#38bdf8);padding-inline-start:1rem">
  <h2>Read the model profile study</h2>
  <dl>
    <dt><strong>Totals</strong></dt><dd><code>profile-study-latest</code> reports recorded rounds, measured and passed cases, and forecast accuracy per model, setting and language.</dd>
    <dt><strong>Evidence</strong></dt><dd><code>profile-study-interactions</code> lists each logged attempt with its forecast, grader and the reason for any unavailable run.</dd>
    <dt><strong>New rounds</strong></dt><dd>A study runs from the terminal. <code>profile-study-start</code> saves the plan, <code>profile-study-round</code> records one round, and <code>profile-study-regrade</code> rechecks stored plans while keeping their original forecasts.</dd>
  </dl>
</section>
