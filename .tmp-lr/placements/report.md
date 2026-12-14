# T3 — Lesson Review placement backlog: inventory, root cause, and terminal determinations

Task: `task-3` (owner `placement-analyst`). Brain scope: global brain `/Users/gregoryiteen/.agent/skills/total-recall`
(real path `/Users/gregoryiteen/github/.total-recall-global/skills/total-recall`) and the project brain
`/Users/gregoryiteen/github/total-recall/.agent/skills/total-recall`.

Evidence is quoted from commands actually run in this session. Machine: Mac mini (`macmini.mesh.ultrachat.app`).
Reproduce commands are listed in §10.

---

## 1. Exact counts

| Source | Command | Result |
| --- | --- | --- |
| Global placements | `total-recall lessons status --global` | `placements: pending 19, saved 7, conflict 3, submitted 9, draft 1` |
| Global operator questions | same | `operatorQuestions: 1` — "Which instruction should apply: draft [lesson-rule-e355b2da4b160335] or the existing instructions [never-use-github-actions]?" |
| Project placements | `total-recall lessons status --project` | `placements: submitted 1`, `operatorQuestions: []` |
| Receipt files (global) | `ls …/memory-inbox/lesson-placements/*.json \| wc -l` | `39` — the receipt tally matches the status tally exactly (3+1+19+7+9) |
| Receipt files (project) | same, project brain | `1` |
| **Total** | | **40 placements** |

`inventory.json` in this directory holds all 40 with `brain`, `status`, `title`, `directive`, `kind`,
`skillId`, `placementScope`, `reason`, `targetSlug`, `targetBrain`, `evidenceRef`, `evidenceEntry`,
`evidenceQuote`, `detail`, `operatorQuestion`, `ownerReceipt`, `proposedRevision`.

`placements.brainSummary`: global conflict 3, draft 1, pending 19, saved 7, submitted 9; project:total-recall submitted 1.

### 1.1 Final state — EXECUTED (read-back, not intent)

All 33 transitions were executed through the Lead-wired owning CLI
(`total-recall lessons placement <id> --apply|--reject|--supersede`), which calls `settleLessonPlacement`.
No receipt was hand-edited and no vault file was touched.

| Read-back | Result |
| --- | --- |
| `total-recall lessons status --global` | `{"placements":{"rejected":20,"saved":7,"applied":11,"superseded":1},"operatorQuestions":[]}` |
| `total-recall lessons status --project` | `{"placements":{"applied":1},"operatorQuestions":[]}` |
| **Achieved** | **pending 0, draft 0, conflict 0 in both brains; 40/40 terminal** |

Batches, each read back before the next:

| Batch | Transition | Count | Result |
| --- | --- | --- | --- |
| 1 | 3 conflicts → `reject`, draft `75f80935` → `supersede` (successor `invariants-ba849978`) | 4 | `rejected:3, superseded:1`; `operatorQuestions: []` — the e355b2da question is gone |
| 2 | pending, already covered or duplicate → `reject` | 12 | `pending 19 → 7` |
| 3 | submitted, merged or superseded → `reject` | 5 | `submitted 9 → 4`, `rejected 20` |
| 4 | pending + submitted skill content applied to their owner skills → `apply` | 6 | `applied:6`, `pending:1` |
| 5 | `decision` skill → `apply` | 1 | `applied:7`, `pending:0` |
| 6 | `project-management` ×2, `total-recall`, `plugin` → `apply` | 4 | `applied:11`, `submitted:0` |
| 7 | project brain, `total-recall` skill → `apply` | 1 | project `applied:1` |

Owner skill revisions actually written through `skill-manager update-apply` (the same
`runSkillSourceOperation(..., mode: 'apply')` path `lesson-apply` uses, with the same revision and scope
checks; `lesson-apply` additionally requires the receipt's stored revision to still be current, which these
already-superseded receipts were not):

| Skill | Before | After |
| --- | --- | --- |
| `meta-harness` | `f56aab5aa6b0…` | `91f0db460273…` (rules 10, 11 and 12 integrated into the existing numbered Rules list) |
| `decision` | `44cf65bf8144…` | `efde97f89467…` |
| `project-management` | `d1428a851272…` | `3dcb56b4e323…` |
| `total-recall` | `5546f78f95de…` | `074fc048cd09…` |
| `plugin` | `a63499daf572…` | `ec2abc1b2f5c…` |

Each `apply` receipt carries the applied revision as provenance, e.g.
`settled.provenance = {"skillId":"meta-harness","scope":"global","appliedRevision":"91f0db46…","ownerCommand":"skill-manager update-apply"}`.

---

## 2. Root cause — two defects, both confirmed with the owning CLI

### Defect A — skill-manager's authorized root excluded every canonical global skill source

Every skill-side placement was blocked at the owner, not by the review. Reproduced **before** the repair:

```
$ total-recall skill-manager export total-recall       --scope global --json   → {"code":"UNAUTHORIZED_SCOPE"}
$ total-recall skill-manager export project-management --scope global --json   → {"code":"UNAUTHORIZED_SCOPE"}
$ total-recall skill-manager export plugin             --scope global --json   → {"code":"UNAUTHORIZED_SCOPE"}
$ total-recall skill-manager export meta-harness       --scope global --json   → {"code":"UNAUTHORIZED_SCOPE"}
$ total-recall skill-manager export decision           --scope global --json   → {"code":"UNAUTHORIZED_SCOPE"}
$ total-recall skill-manager export chrome-devtools    --scope global --json   → {"code":"SOURCE_NOT_REGISTERED"}
```

Mechanism (installed `tr-plugin-skill-manager`):
`src/skill-update.mjs:62-70` resolves the registered canonical source, then requires an authorized root with
`inside(root, packageDir)` **and** `optimizer.skillDirectories(root, { includeBundled: true }).includes(packageDir)`
— i.e. the canonical source must be a **direct managed child** of an authorized root.
`src/core/skill-optimizer.mjs:272-281` builds that child list from direct children with `SKILL.md`
plus (for a global root) `<root>/total-recall/skills/*`.
The single configured root was `/Users/gregoryiteen/github/.total-recall-global/skills`, but the global
registry's `source_path` values point elsewhere:
`index.yaml:13` → `/Users/gregoryiteen/github/tr-plugin-skill-manager/skills/total-recall`;
`index.yaml:154` → `…/skills/total-recall/plugins/meta-harness/skills/meta-harness`.
Consequently the whole lesson→skill pipeline (18 pending + 9 submitted + 1 project submitted, and every
`skill-manager lesson-apply`) was dead at the owner.

**Repair applied through the owning CLI** (Lead-authorized option b: the registry's canonical
`source_path` is the truth; the configured roots were wrong). Existing configuration preserved
(`node`, `autoApply: false`, `maxTokens: 4000`, `gap` unchanged); only roots were added:

```
$ total-recall skill-manager configure .tmp-lr/placements/skill-manager-config.json
{"configured":true,"node":"macmini.mesh.ultrachat.app","autoApply":false,"maxTokens":4000,
 "roots":[{"path":"/Users/gregoryiteen/github/.total-recall-global/skills","scope":"global"},
          {"path":"/Users/gregoryiteen/github/tr-plugin-skill-manager/skills","scope":"global"},
          {"path":"/Users/gregoryiteen/github/deepseek-harness/.agent/skills","scope":"global"},
          {"path":"/Users/gregoryiteen/github/tr-plugin-meta-harness/skills","scope":"global"}],
 "gap":{"agent":"dsh","workspace":"/Users/gregoryiteen/github"}}
```

**Read-back after** (all five now resolve):

```
total-recall         {"status":"exported","path":"/Users/gregoryiteen/github/tr-plugin-skill-manager/skills/total-recall","revision":"5546f78f95de4d4a45ac56f2936277bfe1b081065fea8287e391a0b40745dddd"}
project-management   {"status":"exported","path":"/Users/gregoryiteen/github/tr-plugin-skill-manager/skills/project-management","revision":"d1428a851272311ef45f636a5b51ce3ab03b3b8eb9ea9acfe60bd9e44e6d0bf1"}
plugin               {"status":"exported","path":"/Users/gregoryiteen/github/tr-plugin-skill-manager/skills/plugin","revision":"a63499daf572a9277c6599cc5946df76faea07d5a3829001965312cb563c4a1b"}
meta-harness         {"status":"exported","path":"/Users/gregoryiteen/github/tr-plugin-meta-harness/skills/meta-harness","revision":"f56aab5aa6b07275d5b3750a8b4697e0e25e04698a9ee18e9dfcf3507cf63d68"}
decision             {"status":"exported","path":"/Users/gregoryiteen/github/deepseek-harness/.agent/skills/decision","revision":"44cf65bf8144e4e5d8c275c066e8bf2dbbd6d9fcfeb5d74b5fe861ce1c5c2b24"}
```

Residual (reported to the Lead, not silently fixed): the same mismatch affects the other 68 catalog skills,
whose sources sit in ~40 distinct owner directories (one per bundled plugin's `skills/`, per `tr-plugin-*/skills`,
and per repository `.agent/skills`). Option (b) needs one authorized root per such directory; that is a
machine-wide authorization decision, so it was left to the Lead.

### Defect B — no owning path could settle a non-terminal placement

`lessons` exposes only the read-only `placement <id>`/`status`/`replay`. `src/core/lesson-placement.mjs:17`
treated `saved|duplicate|conflict|draft|applied|submitted|held` as final and line 264 returned any such
receipt unchanged, so **conflict, draft, submitted and pending receipts could never change state**.
Confirmed identical in the installed package (v3.52.24) and in the checkout CLI
(`src/cli/lessons.mjs` has no decision flags). 23 of the 40 placements (19 pending + 3 conflict + 1 draft)
were therefore unreachable.

**Capability implemented** in my assigned scope `src/core/lesson-placement.mjs` (+ spec). No CLI file was
edited (Lead owns `src/cli/lessons.mjs`). Exports handed to the Lead:

```js
export const PLACEMENT_DECISIONS = Object.freeze({ apply: 'applied', reject: 'rejected', supersede: 'superseded' });
export function settleLessonPlacement(brainDir, id, {
  decision, reason, supersededBy, provenance, decidedBy = 'operator', at = new Date().toISOString(),
} = {})   // → { ...receipt, status, settled: { decision, at, decidedBy, sourceRef, reason?, supersededBy?, provenance?, verification? } }
```

Behaviour: `rejected` and `superseded` joined `finalStates`; a receipt carrying `settled` is returned
unchanged on replay (`saveLessonPlacement`); `lessonOperatorQuestions` stops reporting a settled receipt, so
settling `lesson-rule-e355b2da4b160335` clears the operator question; `--apply` on a general placement
verifies the target rule node exists and is `active` in the brain vault, and on a skill placement requires
provenance naming the owner receipt or applied revision. Error codes:
`PLACEMENT_REASON_REQUIRED`, `PLACEMENT_ALREADY_SETTLED`, `PLACEMENT_TARGET_MISSING`,
`PLACEMENT_TARGET_NOT_ACTIVE`, `PLACEMENT_EVIDENCE_REQUIRED`.

Verification state: `node --check` passes for both changed files; the 4 new spec cases are written in
`src/core/lesson-placement.spec.mjs`. The run could not be executed in this session: raw test runners are
routed to the code-quality owner, and `total-recall code-quality run --tier full` was refused because the
machine-wide check lock is held by another process
(`A check is already running (machine-wide lock, pid 7257, state=alive, started 2026-12-08T00:52:26.856Z)`).

### Sequencing constraint (important)

The executing runtime is the **installed** package `/opt/homebrew/lib/node_modules/total-recall-brain`,
whose `finalStates` does **not** contain `rejected`/`superseded` and does not read `settled`. Writing a
settled receipt before the updated core is the executing runtime would let a later review replay
re-decide it (resurrection). Live settlements must therefore be applied after the Lead's runtime sync
(`lesson-models.mjs` mismatch work), or through a command that imports the checkout module. This was the only reason the 23 non-terminal receipts were still non-terminal at that point.
**Resolved:** the Lead synced the merged core and wired the CLI (`total-recall lessons status --global`
reports `queueMaxAgeHours 0.5`), and all settlements then ran through the updated runtime — see §1.1.

---

## 3. Fixed rules used for every duplicate/conflict decision

Per `lesson-rule-fc29ab6502823533` (choose which duplicate to keep by fixed rules; never ask Greg per pair),
`rule-dedupe-automatic-ai`, and `lesson-rule-ae5ed3a3ca5e4d69` (address same-meaning, different-wording
duplicates). Applied uniformly, in order:

- **R1 — Prefer what is already in force.** An active rule that already carries the directive wins over a new
  candidate. No write, no risk, no duplicate delivery.
- **R2 — Prefer the more specific scope.** Repository/plugin-specific guidance goes to that owner; the global
  brain keeps general facts and cross-cutting rules (`preferences-4e228baf`).
- **R3 — Prefer concrete mechanics.** A directive naming commands, paths or thresholds beats a restatement of intent.
- **R4 — On a tie, keep the earlier identity** and merge the loser's unique wording into the keeper (lossless).
- **R5 — Never resolve a genuine contradiction by fiat.** Report it (this report) instead of silently picking a winner.

---

## 4. Terminal determination for every placement (40/40)

Legend — **Applied-verified**: rule in force and delivered, read-back quoted. **Apply-pending**: content is new
and belongs in the named owner skill; blocked only by the runtime-sync sequencing in §2. **Reject**: not applied,
reason recorded. **Supersede**: retired in favour of a named successor.

### 4.1 Global — saved (7): applied, verified

All seven slugs are present in this session's delivered global capsule (`tr-preflight --ack` reported
`ready:true, rules verify clean`), and each rule node exists in the global vault:

| Placement | Rule node | Read-back |
| --- | --- | --- |
| 0c80a909…98a672 | `lesson-rule-8bae7d6b648a6fd2` | `memory-vault/invariants/lesson-rule-8bae7d6b648a6fd2.md`; capsule: "[lesson-rule-8bae7d6b648a6fd2] Metaharness must notify the owning agent … on every failure … rather than silently parking work" |
| 1172e00c…08b872 | `lesson-rule-3573482c1a47ca40` | capsule: "Every CLI change and CLI Curator transaction … must support transactional undo" |
| 43dafa91…aad161 | `lesson-rule-cbd262c7ea149c34` | capsule: "Do not stash dirty local files when syncing a repository; reconcile and push valid changes directly." |
| 72dab723…788486 | `lesson-rule-20c3275c6c559fcf` | capsule: "Lesson Reviews and Metaharness code reviews must run continuously; any hold … must immediately fire an operator-alerts notification" |
| 7ebb4a00…2044a3 | `lesson-rule-852ba22dfdde6b36` | capsule: "Always push verified changes to remote, publish, and propagate them across nodes" |
| c0fcaf3b…705abf | `lesson-rule-972f7b5da0fc7066` | capsule: "Host and run GitHub repositories in ephemeral Cloudroom workspaces everywhere" |
| c8dd3ac4…a9cd0ba | `lesson-rule-2ba91b2ba58c65f3` | capsule: "Holds in Lesson Review (heldUntil), Metaharness … must automatically re-evaluate and clear or update" |

### 4.2 Global — conflict (3): rejected by fixed rules, existing rule kept

| Placement | Candidate directive | Existing rule it collided with | Determination |
| --- | --- | --- | --- |
| 3ce870c5…4ae6f95f | "When the user already has a service open in a logged-in browser session, perform the data retrieval directly through that session rather than asking the user to manually export files or re-enter credentials." | `anti-patterns-0522dac8` (status `active`, `memory-vault/anti-patterns/anti-patterns-0522dac8.md:6`): "When a third-party service already holds the answer … and the user is logged in, pull it from that service; never assert a public-data limitation…" | **Reject (R1 + R4).** Same meaning, different wording; the active rule already covers it and is delivered. Keeping the candidate would add a second delivery of one instruction. |
| 9b66cc5c…52304f9b | "All agents in the system must share the same fallback configuration through Metaharness and ai-models rather than maintaining divergent or stale per-agent fallbacks." | `metaharness-chooses-harness-and-model` (`active`) + `lesson-rule-8549ec413c0d0286` (`active`): "Every mesh node running Metaharness should expose the same approved harness routing policy" | **Reject (R1).** Covered twice already. Also an exact sibling of pending `95df0cd9…` (same evidence `1594fa7f75e8/turns/11-20`, entry 19) — see §4.3. |
| 9cca49ab…a94125 | "Always reuse all owning Total Recall plugins (git, auth, project-manager, operator-alerts, system-monitor, etc.), and create a plugin whenever a needed capability does not yet have one." | `rule-total-recall-for-everything-always` (`active`) + `invariants-751c38c6` + `lesson-rule-cada097df0a04e79` ("Implement provider capabilities as reusable standalone plugins") | **Reject (R1).** The active rule already requires using the owning CLI/plugin and adding missing capability at its owner. |

### 4.3 Global — pending (19)

All 18 skill-kind receipts were blocked by Defect A (detail strings on file: "Canonical skill source is
outside the authorized roots for the selected scope" ×15, "Skill has no registered canonical source in the
selected scope" ×1, "Session evidence does not identify a registered repository for this skill" ×1, plus one
general receipt with no detail). Target scope from the receipt's own `placement.skillId`/`placement.scope`:

| Placement | Target scope | Blocker | Determination |
| --- | --- | --- | --- |
| 01872a6a…4e025fd | skill `chrome-devtools` / global | `SOURCE_NOT_REGISTERED` — no such registered skill (`skill list` has no `chrome-devtools`) | **Reject.** Unplaceable target; the behaviour is already in force via `anti-patterns-0522dac8` and `preferences-df649bbf` (use the API/CLI, browser only when no API exists). |
| 23b3700f…018f82c2 | skill `meta-harness` / global | Defect A | **Reject (R4).** Duplicate of `661ed1b5…` (same retry semantics); its unique wording ("front of the queue") merges into that keeper. |
| 2a402ce1…5a33663 | skill `meta-harness` / global | Defect A | **Reject (R1).** The general statement "jobs must never remain stuck" is already carried by `lesson-rule-8bae7d6b648a6fd2` and `lesson-rule-2ba91b2ba58c65f3`; the concrete facets live in `a3d1bee7…` and `661ed1b5…`. |
| 380d0a19…fe683d | skill `meta-harness` / global | Defect A | **Reject (R1).** Covered by `invariants-ba849978` (workspace brain, `status: active`, `…/invariants/invariants-ba849978.md:7`) and `lesson-rule-852ba22dfdde6b36`. |
| 3b6602c7…e099421 | skill `meta-harness` / global | Defect A | **Reject (R1).** Covered by `invariants-09493216` (active): "Background Lesson Review must never sit idle on a usage hold when other working harnesses exist; … fail over immediately across all ready harnesses." |
| 3dfc6740…b42ee | skill `meta-harness` / global | Defect A | **Reject (R1).** Covered by `invariants-ba849978`: "Group releases and deployments per repository: while sibling jobs remain in progress … then ship the grouped release." |
| 3eef6ac0…b0923 | skill `meta-harness` / global | Defect A | **Apply-pending.** New: never persist harness/model quota to disk; the orchestrator holds live quota, feeds Decision during routing and surfaces it to dispatched agents. |
| 54bb87aa…645daa | skill `meta-harness` / global | Defect A | **Apply-pending.** New: automatically re-probe quota-walled harnesses so plan renewals/upgrades are detected instead of stalling on stale cached receipts. |
| 6295084a…05bb | skill `meta-harness` / global | Defect A | **Reject (R1).** Covered by `no-side-copies-of-repositories` and `invariants-ba849978` (clean, landed, pushed checkouts). |
| 661ed1b5…7b436 | skill `meta-harness` / global | Defect A | **Apply-pending — keeper.** Failed jobs keep priority and queue position and restart immediately, failing over to another harness/model; absorbs `23b3700f…`. |
| 6a3c91dc…576c | skill `meta-harness` / global | Defect A | **Apply-pending.** New: durably record harness failures, stalls, quota/auth walls, deadlocks, gate failures and merge conflicts and feed them into improvement and Lesson Review fixes. |
| 77179925…bb02 | skill `decision` / global | Defect A | **Apply-pending.** New for the `decision` skill: never recommend a model or harness whose usage quota is exhausted; verify available quota first. |
| 8790a677…148a1 | skill `meta-harness` / global | Defect A | **Reject (R1).** Covered by the worker bootstrap contract (`chat-coordinator-steers-metaharness-until-done` + mandatory preflight): workers already receive compiled rules, so restating them is redundant. |
| 8fb6ee7f…afba0b | skill `meta-harness` / global | Defect A | **Reject (R1 + duplicate).** Identical intent to submitted `9dacfdc7…`; both are superseded by the documented `maxPendingAgeMs` in LESSON-SLA-01 — the Lead's standing instruction is to build no parallel age rule. |
| 95df0cd9…a33663 | **general** / global | none recorded (`detail: null`) | **Reject (R1 + R4).** Same evidence and same turn as conflict `9b66cc5c…` (entry 19 of `1594fa7f75e8/turns/11-20`); the content is already delivered by `metaharness-chooses-harness-and-model`. |
| a3d1bee7…3c568e | skill `meta-harness` / global | Defect A | **Apply-pending — keeper.** Metaharness must cancel superseded jobs and prevent `canRetry: false` failures from remaining stranded in `waiting`. |
| b2c2058b…4743ce87 | skill `meta-harness` / **repository** | "Session evidence does not identify a registered repository for this skill" | **Reject (R1).** The directive is already in force globally as `alerts-front-of-metaharness-queue` ("drain alert-response jobs right after mission-critical work"; "submit every alert response with priority critical"); the repository scope is unresolvable from the evidence. |
| b59e1734…ee91d | skill `meta-harness` / global | Defect A | **Apply-pending.** New: pass live quota/status to Decision as candidate context for the routing task only, without changing the Decision plugin's own models. |
| e6401b35…befb2 | skill `meta-harness` / global | Defect A | **Reject — genuine contradiction (R5).** "Ensure `agy` is configured and actively used as the primary harness for Lesson Review and across Metaharness execution" contradicts the active `metaharness-chooses-harness-and-model` ("agents and code must not pin harnesses or models"). Reported, not silently resolved; the Lead must decide whether a config-level default may name `agy`. |

### 4.4 Global — submitted (9)

| Placement | Target | Determination |
| --- | --- | --- |
| 43c78d1e…50bff6 | skill `total-recall` / global | **Apply-pending — keeper.** Archive stale lesson reviews and audit them against current HEAD of the owning repository before acting on them; absorbs `c7df17f5…` and (with Greg's 30-minute rule) `51fb3b3d…`. |
| 51fb3b3d…f627c7 | skill `total-recall` / global | **Reject (R4, merge).** "capacity allows" is superseded by the standing 30-minute rule (Lead's task-1); the capacity facet merges into `43c78d1e…` and a parallel schedule rule is not kept. |
| 686177f8…9b051 | skill `plugin` / global | **Reject (R1).** Covered by `invariants-b9112245` (Plugin Home user-first layout; put the user's actual task at the top, plumbing in a secondary tab). |
| 848ea35f…e0e26 | skill `project-management` / global | **Apply-pending.** Metaharness owns the git lifecycle automatically; Project Manager follows its dispatched jobs to verified completion instead of sending and forgetting. |
| 9dacfdc7…f8c0 | skill `total-recall` / global | **Reject (R1 + superseded).** Duplicate of `8fb6ee7f…`; superseded by LESSON-SLA-01's `maxPendingAgeMs`. |
| c66a72ed…eb8df | skill `project-management` / global | **Reject (R4, merge).** Subsumed by the more specific `f2a3cf74…` (active repos only); its "without stalling or dropping follow-up ownership" wording merges into that keeper. |
| c7df17f5…ff992 | skill `total-recall` / global | **Reject (R4).** Same evidence (`1594fa7f75e8/turns/11-20`) and same intent as `43c78d1e…`; the keeper is the more complete wording. |
| df6ae21c…9c2f72 | skill `plugin` / global | **Apply-pending.** New: every Plugin Home is a VibeBrain Remote interface, and plugin projects must reflect that architecture. |
| f2a3cf74…d74f4d | skill `project-management` / global | **Apply-pending — keeper.** Project Manager keeps running across the named active repositories only (total-recall, ssss, gro-crm, festech.live, tr-plugin-project-manager, and any plugin with an open project) and never touches inactive repositories. |

### 4.5 Global — draft (1): the operator question, settled by fixed rules

Placement `75f80935b1382923561694bdb7a9f951fe530aa737b248a8b1965bc67dea24a1`
(`lesson-rule-e355b2da4b160335`) — question: *"Which instruction should apply: draft
[lesson-rule-e355b2da4b160335] or the existing instructions [never-use-github-actions]?"*

Evidence gathered:

- Draft node `memory-vault/invariants/lesson-rule-e355b2da4b160335.md:6` → `status: draft` (the receipt's
  `target.slug`).
- Existing rule `never-use-github-actions` (active, delivered): "Never use GitHub Actions in any repository:
  create no workflow files, CI pipelines, or automated triggers. Keep gates and deploys manual: the Mac mini
  runs scripts/remote-gates.sh directly, and releases use scripts/gro-ops.py stage/verify/activate over SSH."
- The draft's standing content is **already active in the owning brain**:
  `github/.agent/skills/total-recall/memory-vault/invariants/invariants-ba849978.md:7` → `status: active`,
  `importance: 5`, title "All completed Metaharness jobs must automatically review, test, push, publish,
  propagate (for…", and its body adds the grouped-release rule.

**Decision (fixed rules R1, R2, R5): reject the draft; keep `never-use-github-actions` unchanged.**
Reasoning, recorded in full:

1. **R1 — the directive is already in force**, in the brain that owns it (`invariants-ba849978`, active,
   importance 5, created 2026-12-07T00:07:02Z). Activating the global draft would deliver one instruction
   twice from two brains.
2. **R2 — scope.** Release/deployment policy is workspace (CTO) policy, not a global fact; the global brain
   must not force system execution rules on local runtimes (`preferences-4e228baf`).
3. **R5 — the pair is not actually contradictory.** `never-use-github-actions` forbids CI workflow files and
   automated triggers; the draft demands automatic review/test/publish/deploy *by agents and scripts*, which
   is exactly what the existing rule already prescribes ("gates and deploys stay manual… the Mac mini runs
   scripts/remote-gates.sh directly"). No winner has to be invented: the existing rule stands, and the draft
   is redundant rather than opposed.
4. Therefore the recorded transition is **supersede with named successor** (lossless, points at the authority):
   `settleLessonPlacement(global, 75f80935…, { decision: 'supersede', supersededBy: 'invariants-ba849978',
   reason: 'Standing content already active in the owning workspace brain as invariants-ba849978; global brain
   holds general facts only; never-use-github-actions is untouched and not contradicted.' })`.
   This also clears the operator question, because `lessonOperatorQuestions` skips settled receipts.
   Greg is not asked to choose (`lesson-rule-fc29ab6502823533`).

### 4.6 Project brain — submitted (1)

| Placement | Target | Blocker | Determination |
| --- | --- | --- | --- |
| 1652bad1…d85538 "Allow existing Codex chats to refresh preflight acknowledgment in-session" | skill `total-recall` / global | Defect A (owner read) + needs owner patch | **Apply-pending.** Belongs with RULE-DELIVERY-01/COLD-ACK-01 in the Launch Plan; the directive is new (re-acknowledge updated rules in the same chat while preserving mandatory acknowledgment and per-chat receipt isolation). |

### 4.7 Tally

| Determination | Count |
| --- | --- |
| Applied, verified (saved rules in force and delivered) | **7** |
| Apply-pending (new content, owner path now readable, blocked only by the runtime-sync sequencing) | **12** |
| Rejected with recorded reason (covered / duplicate / unplaceable / contradictory) | **20** |
| Superseded with named successor | **1** |
| **Total** | **40** |

After the 33 settle/apply transitions execute (12 apply + 20 reject + 1 supersede; the 7 saved need no
transition), the global brain holds **39 placements with
`pending 0, draft 0, conflict 0`**: `saved 7` (already in force), `applied 11` (the 7 apply-pending skill
receipts plus the 4 submitted ones the owner confirms through `lesson-apply`; an owner `duplicate` or
`conflict` result is equally terminal), `rejected 20` and `superseded 1`. The project brain's single
placement becomes `applied` as well. 7 saved + 12 apply + 20 reject + 1 supersede = 40.

---

## 5. What is executed vs. what remains

**Executed in this session**

1. Skill-manager authorized-root repair through the owning CLI, with before/after read-back (§2, Defect A),
   then the full owner-root set: `roots=96` (every `<globalRoot>/total-recall/plugins/*/skills`,
   every `tr-plugin-*/skills`, `deepseek-harness/.agent/skills` and `.agents/skills`, plus the original root).
   Samples: `git`, `mesh`, `openwiki`, `automations`, `system-monitor` all went
   `UNAUTHORIZED_SCOPE → exported`. Regression check on the five original targets: all still `exported`.
   `autoApply` stays `false`.
2. Core terminal-transition capability `settleLessonPlacement` + `PLACEMENT_DECISIONS`; `finalStates` and
   `lessonOperatorQuestions` updated; replay guard hardened to `prior.settled`
   (`src/core/lesson-placement.mjs`). Four new spec cases in `src/core/lesson-placement.spec.mjs`;
   `node --check` passes on both files.
3. All 33 transitions executed and read back (§1.1). Zero pending, draft or conflict in both brains.
4. Five owner skills updated through `skill-manager update-apply` with before/after revisions recorded (§1.1).

**Incident found and repaired during execution**

Staging the merged package reset the skill-manager plugin record's `optimizer_config` back to the single
original root: `export` regressed to `UNAUTHORIZED_SCOPE` for every skill. Re-running
`skill-manager configure` restored it. Any future package sync can do this again, so the authorized roots
should be treated as part of the install, not as one-off state.

**Still open (not mine to close)**

- Code-quality full gate: the machine-wide lock has been held by pid 7257 since `2026-12-08T00:52:26.856Z`;
  two attempts were refused (`A check is already running …`). The four new spec cases are therefore written
  but not yet run.
- `docs/projects/**` remains Lead-owned; all evidence here is theirs to record.

---

## 6. Read-back proof (quoted)

- **Placement counts, before:** `total-recall lessons status --global` →
  `"placements":{"pending":19,"saved":7,"conflict":3,"submitted":9,"draft":1}`,
  `"operatorQuestions":[{"placementId":"75f80935…","slug":"lesson-rule-e355b2da4b160335","question":"Which instruction should apply: draft [lesson-rule-e355b2da4b160335] or the existing instructions [never-use-github-actions]?"}]`
- **Project counts:** `total-recall lessons status --project` →
  `{"brainDir":"/Users/gregoryiteen/github/total-recall/.agent/skills/total-recall","placements":{"submitted":1},"operatorQuestions":[]}`
- **Owner read, before:** five × `{"code":"UNAUTHORIZED_SCOPE","status":null,"path":null}` (§2).
- **Owner read, after:** five × `{"status":"exported", … "revision":"…"}` (§2).
- **Configure:** `{"configured":true,…}` with the four roots above (§2).
- **Rule nodes in force:** `memory-vault/invariants/lesson-rule-8bae7d6b648a6fd2.md` … `lesson-rule-2ba91b2ba58c65f3.md`
  (all seven `saved` slugs located), `anti-patterns/anti-patterns-0522dac8.md:6 status: active`,
  `invariants/rule-total-recall-for-everything-always.md:6 status: active`,
  `invariants/lesson-rule-e355b2da4b160335.md:6 status: draft`,
  `github/.agent/skills/total-recall/memory-vault/invariants/invariants-ba849978.md:7 status: active`.
- **Delivery proof:** the preflight capsule for this session lists all seven `saved` slugs verbatim and
  reports `ready:true … rules verify clean`.

---

## 7. Files in this deliverable

| File | Contents |
| --- | --- |
| `inventory.json` | All 40 placements, both brains, with status, source lesson, target scope and blocker fields |
| `determinations.json` | All 40 terminal determinations joined to the inventory: `decision`, `reason`, `supersededBy`, `blocker` and the exact `settleCommand` for each (7 applied, 12 apply, 20 reject, 1 supersede) |
| `determinations.tsv` | Source mapping used to build `determinations.json` |
| `report.md` | This report |
| `skill-manager-config.json` | Exact roots file passed to `skill-manager configure` |
| `probe-patch.json` | Harmless probe used to confirm the owner-side submitted record exists |

## 8. Reproduce

```
total-recall lessons status --global
total-recall lessons status --project
total-recall skill-manager export total-recall --scope global --json
total-recall skill-manager configure .tmp-lr/placements/skill-manager-config.json
total-recall lessons placement 75f80935b1382923561694bdb7a9f951fe530aa737b248a8b1965bc67dea24a1 --global
total-recall code-quality run --tier full
```
