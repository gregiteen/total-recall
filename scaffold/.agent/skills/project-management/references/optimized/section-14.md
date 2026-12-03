### Archival rule

Completion and supersession are different transitions.

**Completion:** Review actual verification evidence, resolve every audit finding and finish all required acceptance before moving the whole folder to `completed/`. Record `Readiness Status: Verified` and durable evidence above the final Action Log. Unchecked or in-progress work prevents completion; do not create a deferred backlog without explicit user direction.

**Consolidation / supersession:** When work is merged into an existing project, first inventory every open task, unresolved finding, owner decision, requirement and evidence link. Map each into the surviving tracker with its original ID and truthful status. Preserve all historical documents and Action Log entries. Add `Archive Reason: Superseded by consolidation`, `Superseded By: <surviving tracker link>` and a timestamped transfer entry to the old tracker. Then move the entire old five-file folder to `docs/projects/archived/` in the same change. Repair active references and verify every moved document and successor link.

Superseded records may retain unfinished checkboxes as history: their work continues in the surviving tracker. Never mark those tasks complete merely to permit the move. Never leave duplicate folders in `in-progress/` after consolidation, and never call supersession verified completion. Keep one active execution queue for the user's existing project; workstreams belong there rather than in new projects. If the transfer cannot be verified, finish reconciling it before moving the folder or claiming consolidation complete.

