---
name: plugin
description: Author, review or fix a Total Recall plugin (tr-plugin-*). Declare real operations and data, author its bespoke Home and SSSS UI blocks, and compose pages through Decision.
repo_scoped: false
metadata:
  version: "1.2.0"
  source: total-recall-brain
---

# The plugin creator

A recipe for agents: prompts with exact specifications, executed in order. Each prompt says what to produce and what "correct" means, and each has a runnable check.

A plugin adds **one capability** to Total Recall. Core holds portable memory and generic loading; everything else is a plugin.

## Reuse the ecosystem first

Before designing or writing a plugin, inventory `total-recall plugin library --json`, `total-recall plugin available --json` and `total-recall plugin bricks --json`. Match each dependency to an existing owner. Call installed plugins for shared services and vendor existing bricks for code the project needs to own. Document the verified gaps that need new code. Run `record.mjs --reuse` after drafting the manifest and before implementing the capability.

Extract before writing: where the owner's applications already hold a working implementation, the plugin is built from it. Never hardcode a vendor adapter into a bring-your-own-key plugin. [Prompt 1](prompts/01-function.md) states both rules in full.

**A plugin is not one shape.** It declares the surfaces its capability needs, and a capability can need almost any combination — memory, context, a CLI, skills, scheduled work, runtime behaviour, a Home, deployment, distribution, composition. Some plugins are only a memory category. Some are only a generator. Some are a CLI. Some are several at once. What it is, is decided by what it does.

```
references/   every field, every rule, and the failure catalogue
prompts/      the recipe, one prompt per step
scripts/      the checks, runnable at any point
subagents/    delegatable reviews and extractions
evals/        proof that the recipe produces correct plugins
```

---

## The invariants

True of every plugin, whatever it turns out to be. Check every one before calling it done.

1. **Everything is declared, and everything declared works.** If the plugin can do it, the manifest says so. Record its reused operations and brick dependencies as well. Every action, setting and secure credential operation the capability supports runs through a working CLI. Cover the full supported feature set of each underlying integration, checked against its current official documentation. A manifest declaration alone is not completion: verify interface and CLI parity, and verify the failure paths.
2. **Every executable operation declares an effect** — `read`, `write`, `destructive`, `send`. The host uses it to decide what may run read-only; an agent uses it to know what needs confirmation.
3. **Machine-facing output is structured.** A command emits JSON under `--json` and exits non-zero on failure, so an agent acts on a result instead of scraping prose.
4. **Credentials are declared, never held.** Resolved only through `total-recall auth secret`. Never a second store, never `argv`, never an ambient environment variable, never a log. Credential presence and saving go through Auth, and the interface tells a missing credential apart from a credential check that could not run.
5. **Real data only.** Every value traces to something that actually returned it. No seeded readings, no placeholders, no example defaults, no reassuring badges. A failure is reported as a failure, with the time of the last attempt.
6. **Owner design.** Every plugin ships a bespoke root `DESIGN.md` and a Home centered on its main workflows, live status and next actions. Author the interface in the owner repository, by hand: never generate, scaffold or bulk-edit plugin UI with a script. The Home exposes every supported setting, and a generic placeholder action never satisfies acceptance. The [design rules](references/generative-home.md#design-rules) hold for every surface the plugin draws.
7. **Composable coverage.** Ship reusable SSSS blocks for every routine workflow and meaningful safe data point. Provide editable inputs and real actions where the workflow needs them. Agents can author additional blocks and place them on a page. Jev selects from validated candidates through Decision.
8. **Fail closed.** A missing credential, a failed provider or an unreachable peer is an explicit error, never a success state. When a provider changes its response shape, adapt to it and report what could not be read; never render the old shape as current data.
9. **Copy.** No filler words, and no sentence ends with a preposition.
10. **Native only.** A new plugin or scaffold uses SSSS state and shared Auth, with no legacy imports and no compatibility fallbacks. Product state and audit history are written as validated SSSS operation and event envelopes. Prove that from the executable mutation paths and conformance evidence, never from a schema declaration or the presence of a brain.
11. **One repository, one definition.** Each plugin lives in its own repository with its implementation, manifest, purpose-built interface, configuration contract and tests. Never keep a second copy of a plugin definition in fixtures, and never share a fixture set between plugins.
12. **A current skill.** Every plugin ships a declared [skill](references/surfaces.md#skills) matching its current commands, options, limits and failure behaviour. A plugin change carries its skill update.
13. **Fleet scope.** A plugin whose function is host or machine state works across every machine on the mesh. A view of the local machine alone is incomplete.

---

## The recipe

| # | Prompt | Produce | Check |
| --- | --- | --- | --- |
| 1 | [Establish the function](prompts/01-function.md) | the users, the tasks, the reused plugins and bricks | owner interfaces and gaps are identified |
| 2 | [Choose the surfaces](prompts/02-surfaces.md) | the manifest's surface set | each declared surface is used |
| 3 | [Scaffold, then stop generating](prompts/03-scaffold.md) | repository skeleton | it exists, tests run |
| 4 | [Write the CLI as an agent interface](prompts/04-cli.md) | operations, args, effects, JSON | `record.mjs` passes |
| 5 | [Declare credentials and settings](prompts/05-credentials.md) | `secrets[]`, `configuration` | one credential path, auth |
| 6 | [Design the Home and blocks](references/generative-home.md) | `DESIGN.md`, native panels, SSSS blocks | validate every block and check coverage |
| 7 | [Extract the scaffold](prompts/07-scaffold.md) | the capability for another app | runs with Total Recall absent |
| 8 | [Verify and report](prompts/08-verify.md) | a truthful report | `record.mjs` passes every check |

Read [surfaces](references/surfaces.md) before Prompt 2 and [generative Home](references/generative-home.md) before Step 6.

For an existing dashboard task, follow [Author and place a block](references/generative-home.md#author-and-place-a-block). This works for any installed, enabled owner in the selected brain.

---

## Scripts

Run from the plugin repository.

```
node <skill>/scripts/record.mjs .              # every check
node <skill>/scripts/record.mjs . --manifest   # manifest only
node <skill>/scripts/record.mjs . --home       # Home, design and operation coverage
node <skill>/scripts/record.mjs . --secrets    # credential safety only
node <skill>/scripts/record.mjs . --scaffold   # standalone scaffold only
node <skill>/scripts/record.mjs . --reuse      # installed owner commands and required bricks
node <skill>/scripts/record.mjs . --json       # machine-readable result
```

`record.mjs` exits non-zero on any failure and prints the real reason. It is the same battery Prompt 8 asks you to run, so there is nothing to remember.

---

## Subagents

Delegate when the work is separable. Each is a prompt file, disposable and repeatable.

| Subagent | Use when | Returns |
| --- | --- | --- |
| [plugin-reviewer](subagents/plugin-reviewer.md) | a plugin is claimed finished | violations against the invariants, with evidence, or "clean" |
| [Home design procedure](references/generative-home.md) | the plugin's work is known and its Home is missing | a useful owner Home, verified bindings and bespoke design |
| [scaffold-extractor](subagents/scaffold-extractor.md) | a plugin holds a capability another app could use | capability module design, or "not separable, because…" |

The reviewer is adversarial by construction: it looks for fabricated values, host leaks, and an interface that would suit any other plugin.

---

## Evals

`evals/` proves the recipe works, using plugins whose correct outcome is already known — including the real defects found in this ecosystem.

```
node evals/run.mjs          # run every case
node evals/run.mjs --case <name>
```

See [evals](evals/README.md).

---

## References

- [Surfaces](references/surfaces.md) — every surface and its exact manifest fields.
- [Generative Home](references/generative-home.md) — owner Home, SSSS chunks, Decision and evidence.
- [Scaffold](references/scaffold.md) — the capability for another application, and distribution.
- [Anti-patterns](references/anti-patterns.md) — the failure catalogue, every entry observed in a real plugin.
