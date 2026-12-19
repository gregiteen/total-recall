# tr-plugin-decision

White-label Total Recall decision plugin: typed decisions (choice, yes/no, score) from a System One decision model with confidence gates, fallbacks and SSSS decision records; the layout engine for composing UI from SSSS documents.

Status: source tests cover canonical question parsing, recursive state hashing and native SSSS decision records. Provider and consumer acceptance is tracked in `docs/projects/`.

## Quick start

Run these commands with the installed Total Recall CLI. Prepare a typed question set for a configured provider.

### First workflow

```sh
total-recall decision sets validate docs/projects/archived/DECISION_QUICKSTART/decision-example.md --json
```

Read the validity result for a synthetic decision question set. `ok: true` confirms the local question-set validation. [Synthetic question set](docs/projects/archived/DECISION_QUICKSTART/decision-example.md).

[Local CLI screenshot](docs/projects/archived/DECISION_QUICKSTART/quickstart.png) · [Quickstart project history](docs/projects/archived/DECISION_QUICKSTART/ARCHIVED.md)

### Practical workflow

After validating the example, install only your reviewed question set through your normal SSSS authoring workflow. When a provider and model are authorized, run `total-recall decision run --set SET_ID --state '{"message":"Example task"}' --json` with your registered set ID. Inspect `act` and `outcome`. An exit of 4 represents abstention or deterministic fallback. A provider failure with no fallback exits 3.

Validation reads the specified file and uses neither provider nor credentials. `run` can transmit its inputs to the selected provider and write a native decision record. An accepted schema does not establish provider readiness.

## CLI Commands

```bash
npx total-recall decision status        # Show configuration and status
npx total-recall decision run            # Run a decision with --state, --questions, or --set
npx total-recall decision sets list      # List question sets in vault
npx total-recall decision sets show <id> # Show details of a question set
npx total-recall decision sets validate  # Validate question set documents
npx total-recall decision log            # View decision event log
npx total-recall decision test           # Live smoke test
```

Use `--json` for structured results. Inspect `act` and `outcome`. A recorded abstention or deterministic fallback exits 4. A provider failure without a configured fallback exits 3.

Use `decision compose` to publish blocks chosen by Jev. To save a named page in a specific brain, provide `--page`, `--title` and `--brain` together. The result includes the dashboard path.

```bash
total-recall decision compose --plugin decision --intent "Summarize release verification" \
  --brain global --page release-verification --title "Release verification" --json
```

## Host connection report

The plugin declares a `connections` runtime module (`src/connections.mjs`). The host Settings page reads it to show the authentication method and provider connection. It reads only the decision ledger this plugin already wrote: a decision answered by the provider is the connected receipt, a recorded deterministic fallback is a failed receipt, and no ledger is unknown. It never calls the provider, reads a credential or writes. A saved key proves nothing and is never consulted.

## Development

```bash
npm test              # Run all tests
node cli.mjs          # Direct CLI invocation
```

Install into a Total Recall brain: `total-recall plugin install <git url of this repo>`.

## Question Sets

Live in `vault/decisions/<set-id>.md` as SSSS frontmatter documents (type: `decision_questions`). They declare Jev-shaped questions (choice with options, noul yes/no, score), per-outcome confidence gates, a fallback string, and plugin/app owner. The body describes when to use the set.

## Current readiness

The plugin writes decision events through the native SSSS state service and validates question-set frontmatter and gates. Its native Home shows question sets, confidence gates and the decision log. Six portable SSSS blocks cover all declared operations. [Decision project tracker](docs/projects/in-progress/TR_PLUGIN_DECISION_MASTER/TR_PLUGIN_DECISION_MASTER_PROJECT_TRACKER.md)

## Install in Total Recall

Install with `total-recall plugin install <git URL of this repository>`. Select the current Jev Decisions model from [OpenRouter's Jev guide](https://openrouter.ai/docs/guides/community/jev) and save it in AI Models. Read the model and key availability with `total-recall decision status`.

```sh
total-recall ai-models profile set --app decision --use default --provider openrouter --model <model-id> --fallback openai:<model-id>
total-recall decision test --json
```

Decision uses `--model`, the saved model, or `DECISION_MODEL` before reading `decision/default`. The default path tries the primary and then supported fallback targets in profile order. Each target supplies its model and provider and resolves its endpoint and Auth credential. Unavailable targets are skipped, and the first typed answer wins. `decision status --json` lists the ordered `profile_chain`. A missing required profile exits 2 with the setup command.

Apps call `requestDecision({ state, questions })` to use the plugin-owned profile. The explicit SDK form accepts a caller-supplied `model`, `provider`, and `apiKey` for existing integrations. Both forms return `null` when a decision is unavailable. The model-less form can report a final configuration or provider failure through `onFailure(error)` with its Decision error code.

Credentials are Auth key names. `--credential` or a saved `credential` takes precedence for the selected target. Each fallback uses its declared credential or the provider's key resolution. For OpenRouter, an existing `DECISION_MODEL_API_KEY` is used before the default `OPENROUTER_API_KEY`. Saved `credentialSource` can select `dedicated` or `openrouter` explicitly. The shared key is restricted to official OpenRouter endpoints. OpenAI defaults to `OPENAI_API_KEY`.

Use the dashboard's plugin settings or `total-recall api plugins configuration-put decision --data '{"values":{"credentialSource":"openrouter"}}'` to save settings. This replaces the saved values. Use `configuration-get` to read the current settings before replacing them. `decision run` writes a native decision event, and `decision test` makes a live provider call.

The [Decision project tracker](docs/projects/in-progress/TR_PLUGIN_DECISION_MASTER/TR_PLUGIN_DECISION_MASTER_PROJECT_TRACKER.md) tracks native SSSS persistence, manifest effects, abstention behavior, and remaining client and composer scope.

## Using this from an agent

Send work here when a program needs a typed answer: a choice, a yes or no, or a score, with a confidence gate. Inspect `act` and fallback metadata before acting.

```bash
total-recall decision status
total-recall decision run --set <id>
total-recall decision log
```

This plugin owns no raw commands.
