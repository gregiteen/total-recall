# Decision use cases

## Metaharness routing

Separate account admission from matching work to a model. Check destination capacity and current allowance through the provider endpoint or native account-status command using the credential and plan that would run the job. Evaluate exact model support, billing authorization, repository access, permissions, and reviewer independence in code. A successful login, cached catalog entry, or old run proves only what it observed. Exclude exhausted or unverified pairs and keep the source, timestamp, window and reset in the evidence.

Give Decision the user's objective, current stage, remaining work, prior attempts and checkpoint, acceptance checks, and hard constraints. For each eligible pair pass its exact harness and model, measured allowance and reset windows, route locality, billing mode, relevant benchmarks, and applicable recent outcomes. Include exclusion reasons as context. Ask which eligible pair best satisfies the stage and what trade-off to prioritize. Use a stable Choice label for each pair and map the result back to that exact pair. A fallback to the first admitted pair is a policy selection. Confirm actual Decision use from the returned model and decision receipt.

Probe again on the destination immediately before launch. If the result has changed, select again from current candidates. If none can run, retain the original job, checkpoint and reset evidence in the existing queue. This applies to a planner, worker, reviewer, or retry.

Useful provider surfaces include Codex app-server's `account/rateLimits/read`, Antigravity CLI's `/usage`, and OpenRouter's `GET /api/v1/key` plus the approved account balance source for a metered route. Match the observation to the account and exact model or shared quota group. Record unavailable measurements and their causes explicitly. [Codex app-server](https://developers.openai.com/codex/app-server/), [Antigravity model quotas](https://antigravity.google/docs/cli/commands/usage/), [OpenRouter current-key limits](https://openrouter.ai/docs/api/api-reference/api-keys/get-current-key), [OpenRouter account credits](https://openrouter.ai/docs/api/api-reference/credits/get-credits).

## Creative Search as evidence

For a decision that needs current public sources, have the workflow query the installed Creative Search plugin first. Select excerpts that answer the question and include each source's title, URL, and retrieval time. Pass those records and the question to Decision as structured state. For example, ask whether official vendor documentation confirms support for a required feature. A `choice` can distinguish `confirmed`, `contradicted`, and `insufficient_evidence`.

Check the source itself when a search snippet is incomplete. Record access failures, competing claims and missing dates in state. The typed Decision call evaluates the evidence the workflow supplies. An agent can find supporting context upstream while access policy and release or dispatch checks remain in code.

## Support triage and evidence checks

For a complaint about an invoice, include the message, relevant conversation history, the invoice and payment records, and the policy clauses needed to classify it. Ask a Choice for the owning team and a separate Noul for whether the supplied records support a duplicate charge. A second independent Noul can check whether the customer is asking for a refund. Route the ticket using the classification. Keep calculation, authorization and actual refunds in the owning workflow.

For source verification, supply the exact claim, source excerpt and surrounding context. Use a Choice such as `supported`, `contradicted`, or `insufficient_evidence`. Review answers near action thresholds. [OpenAI structured evidence examples](https://developers.openai.com/api/docs/guides/decisions#evaluate-json-data), [TypeSafe evidence verification cookbook](https://docs.typesafe.ai/cookbooks/verify_llm_outputs).

## Severity scoring

Include the failure, affected users, impact and available workarounds. Define distinguishable levels in order, such as cosmetic, degraded with a usable workaround, and blocked without a workaround. The score may fall between levels when the evidence supports more than one. Use the probability distribution or a separate Choice when the workflow requires an exact severity label. Preserve an uncertainty path when the source lacks impact or workaround evidence. [TypeSafe Score](https://docs.typesafe.ai/primitives/score), [TypeSafe confidence](https://docs.typesafe.ai/confidence).

## Verify the integration

- Use fixtures for a clear result, an ambiguous result, incomplete evidence, an out-of-scope label, and provider refusal or outage. For routing, also cover an exhausted candidate, an allowance change before launch, and no eligible candidates. Assert the outbound state and the resulting action or hold.
- Compare both mistakes and abstentions on held-out labeled cases. Calibrate thresholds to the cost of a wrong action. Verify provider identity and compare results when changing a model, prompt, evidence field or threshold.
- Run a small synthetic live check with the configured OpenAI Decisions model and an explicit OpenAI provider. Read the actual answering model and endpoint, and verify the account's credit coverage through its authorized usage reporting. A successful probe establishes that provider path. Verify each caller separately through its normal entry point. [OpenAI Decisions evaluation guidance](https://developers.openai.com/api/docs/guides/decisions#interpret-the-answers), [OpenAI API credits for ChatGPT subscribers](https://developers.openai.com/api/docs/guides/chatgpt-api-credits).
