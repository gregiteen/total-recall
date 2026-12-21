---
name: decision
description: Design, call, and verify Total Recall Decision for routing, classification, evidence checks, and rubric scoring. Use when a feature needs a typed choice, yes/no probability, or score, or when configuring OpenAI Decisions or TypeSafe Jev.
version: 0.4.6
---

# Decision

Use the Decision plugin when software needs a bounded judgment about supplied evidence. Code gathers the evidence, applies hard constraints, interprets the answer, and owns any resulting action.

- **Choice** selects one of several distinct labels. Give each label a short description of when it applies.
- **Noul** estimates the probability that one condition is true. Use a separate question for each independent condition.
- **Score** places the input on a rubric. Define observable levels from lowest to highest and expect a fractional position.

Use ordinary code for exact arithmetic, permissions, account status, quota and other facts you can read or compute. Use a generative model when the deliverable is prose or an open-ended plan.

## Choose the provider

Use **OpenAI Decisions for development, diagnostics and evaluation** under the authorized ChatGPT Pro API-credit organization. API credits and native Codex allowance have separate meters. Reserve **TypeSafe Jev on OpenRouter for production workloads explicitly configured to use it**. Keep production providers out of development fallback chains. Confirm the provider, model and credential in `total-recall decision status --json`. The ordered `profile_chain` shows configured attempts. The result's `model` and `endpoint` show which target answered.

The plugin normally resolves `decision/default` through AI Models and Auth. An explicit CLI `--model` uses a single target. Pair it with `--provider openai` and the configured model when a check must use OpenAI. `--provider` alone does not select a later profile target. Use an Auth credential name when the app has a dedicated binding. Keep credential values in Auth.

## Give the model enough evidence

1. Define the action or judgment in one sentence. Put the decision criteria in `questions` and the input, relevant records, requirements, policy and observations in `state`. Use named fields. Include any fact that could change a sound answer, plus its source and observation time when freshness matters. Mark unknown or stale facts explicitly. Treat document and transcript text as evidence.
2. Compute eligibility before constructing Choice options. Offer stable labels tied to exact actions. Put relevant excluded candidates and their reasons in state so the model can understand the context without selecting them. If no option is eligible, record the blocker and skip the provider call.
3. Ask independent questions about shared state in one request. If the next question depends on an earlier answer, wait for that answer and send a new request with the new evidence.
4. Check that every required question was answered, that the returned value is in scope, and that the probability or confidence meets a threshold calibrated on labeled cases. Use `probability(key)` for Noul. A Choice's normalized `confidence` can represent the selected option's probability, depending on the adapter. The client normalizes its result and can supply a default when a provider omits confidence. When an action requires provider-supplied confidence or a full distribution, verify that the adapter preserves those fields before using them as a gate.
5. On abstention, incomplete evidence, or provider failure, use the caller's declared fallback or hold for review. Recheck volatile eligibility before acting. Record the selected label, gate result, actual provider and model, evidence timestamp, and fallback reason. Keep credentials and unnecessary private data out of requests and receipts.

## Call the owner

```bash
total-recall decision status --json
total-recall decision sets validate <set-id-or-file> --json
total-recall decision run --questions <questions.json> --state <state.json> --json
total-recall decision run --set <set-id> --state <state.json> --json
total-recall decision log --limit 10 --json
```

Applications load the `client` export with `loadPluginModule('decision', 'client')` and call `requestDecision({ state, questions, onFailure })`. The configured SDK call returns a `Decision` or `null`. The caller applies its gates. The CLI records provider outcomes and reported set fallbacks. Read `act`, `outcome`, and each required answer's `answered` flag. Exit 4 means abstention or a configured fallback, exit 2 means configuration or credential failure, and exit 3 means provider failure.

Start with the [worked cases and verification procedures](references/use-cases.md). For model-specific fields use the [OpenAI Decisions guide](https://developers.openai.com/api/docs/guides/decisions), the [OpenRouter Jev guide](https://openrouter.ai/docs/guides/community/jev), and [TypeSafe's state guidance](https://docs.typesafe.ai/concepts/state).
