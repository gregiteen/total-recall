# Memory and instruction operations

`recall "query" --local` searches local metadata/body indexes; `--fast` retrieves an exact slug; `--semantic` explicitly uses provider-assisted retrieval. Read the CLI help for scope and output options. Recall reads the global brain and this directory's project brain. To read another repository's brain, name it: `recall "query" --brain <name|path>` (repeatable), `--all-brains`, or save a choice with `brain select <brain>…`; `brain list` shows every brain. Each result names its brain, and nothing is written to a brain you only read. To write to, change or delete from another repository's brain, name it on the call: `remember … --brain <name|path>`, `edit <slug> … --brain <name|path>`, `forget <slug> --brain <name|path>` (repeatable; `global` names the global brain). A saved `brain select` choice never redirects a write. `remember <category> "content" --project|--global` validates canonical writes. `edit` and `forget` preserve validated write semantics. Never edit canonical vault files manually.

Context, preflight and harness capsules deliver text for every applicable rule. They use a model rewrite after independent verification and the full original while a rewrite is pending or rejected. Capsule budgets report size pressure. Use `total-recall compact "task" --expand <slug>` for the original. Treat unknown applicability conservatively. `context:universal` is a curated permanent bootstrap, not an automatic property of every global rule. Do not infer local applicability from global descriptive facts.

Use `compile` to rebuild instruction surfaces and indexes after externally maintained skill/rule sources change. Do not delete embeddings databases to force work. Inspect proposals through proposal operations; memory node enumeration excludes proposal documents. Embedding coverage counts eligible memory documents. SSSS registry/envelope validation and event receipts define persistence; projections are derived.

Compilation verifies instruction output bytes and canonical file bindings before recording disposable `surface-artifacts.json`; incremental skips require intact outputs as well as unchanged inputs. Missing or edited managed instruction outputs trigger repair. Actual client consumption remains a separate verification step.

OKF conversion, import/export, metadata checks and explicit `okf project` index/log generation belong to the OKF plugin. Core `export --okf`, `ingest okf` and `lint --okf` delegate to its declared active adapter and fail if the owner is unavailable. Core compilation never generates OKF index.md or log.md.

Run `total-recall rules concise --status` for coverage or `total-recall rules concise --run` to process pending rules through the configured included-plan reasoning harness. Select a brain with `--global`, `--project` or `--brain NAME`. The daemon also processes new and changed rules.

Run `total-recall rules prune --review-near-duplicates` to queue a meaning-aware
review of rule pairs. Read decisions in `rules prune --json`. Each proposal names
the source revisions and includes suggested wording for review. Lesson review
can add citations or proposed wording to an existing rule while preserving the
active directive.

Before activating a rule, `remember` compares local recall results from the
target and global brains and the text of each routed skill. Use
`--routes-to-skills <ids>` to set the skill routes at creation. If the review finds
a contradiction, the command prints both texts and their slugs and exits
non-zero. Retry with `--supersedes <slug>` for each conflicting rule you intend
to replace. Total Recall archives those rules with `superseded_by` before the
replacement becomes active. Resolve a skill contradiction in the skill or
change the proposed rule. Changes to active rules through `edit` and
`rules sort` also run the review.

When included-plan review is unavailable, a rule with nearby rules or a skill
route stays a draft. For revised wording, the existing active rule stays in place.
Lesson conflicts produce drafts with `x_contradicts`. Read the operator question
in `lessons status` and its evidence in `lessons placement <id>`.

`rules prune --review-near-duplicates` also lists `awaiting_review`: pairs found
locally that no review has judged. Run `total-recall rules draft --propose --out
<file>` to queue an included-plan review of when each rule applies. The command
writes the reviewed entries as a policy file and reports how many rules a read
task loads now and with the proposal. It applies nothing. Review the file, then
use `rules apply <file> --dry-run` and `rules apply <file>`.

Run `total-recall lessons replay --global` to count recoverable cancelled review
ranges. Add `--apply` and optionally `--limit N` to reopen verified ranges. The
queue keeps cancellation provenance. Use `lessons hold-fixes <absolute path>`
and `lessons resume-fixes <absolute path>` to control automatic fix dispatch for
a workspace and its descendants.

Every rule has one place. A rule for every task carries `context:universal`; a rule for a kind of work carries `context:action:<action>`; a rule for one repository lives in that repository's brain; a rule about using a skill is written into that skill's own text. `total-recall rules sort <plan.tsv> [--wording F.json] [--apply]` applies a reviewed plan with one `slug<TAB>destination` per line (`core`, `act:<a,b>`, `skill:<id>`, `skill:<id>|kept`, `written:<skill>`, `repo:<brain>`, `fact`, `merge:<keeper>`, `merge:global:<keeper>`, `archive`). It checks the whole plan, writes only with `--apply`, archives a rule that leaves and names its successor. Take `snapshot create` first. `rules sort --status` counts rules per place.

Sending a rule to a skill means reading the skill and rewriting it: classify the rule against the skill's text as already covered, contradicting or new; rewrite the affected section so the skill reads as one document; then mark the rule `written:<skill>`. Never append rule text to a skill. Report a contradiction to the user and change neither side. Until that review is done the rule is held with `routes_to_skills` (`edit <slug> --routes-to-skills <ids>`): it leaves every task capsule, `total-recall context --skill <id>` prints it, and the gate denies `total-recall <id> …` commands, and working tools once that skill's `SKILL.md` was read, until the session has run that command. Help and `plugin library` stay open. `rules sort --status` lists every held rule still waiting for its skill rewrite.

`tr-preflight --ack` prints the rules for every new task. It prints one line instead only when the same task is acknowledged again within 15 minutes with unchanged rules and skills. It reports the capsule size at most once per change of rules, and only when the capsule is over its target.
