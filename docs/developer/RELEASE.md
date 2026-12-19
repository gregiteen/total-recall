# Total Recall version rollout

Every rollout covers **every registered node**. Keep the rollout open until the
target version is verified everywhere. Record each obstacle against its node.

1. Capture `total-recall mesh nodes`, current versions, service owners and the
   operator's preflight state before publishing. Compare with the roster again
   before closing. Include disconnected nodes in the record.
2. Check the exact commit, clean full gate, package contents, isolated boot,
   upgrade and rollback. Verify the upstream commit and npm artifact identity.
3. On each node use the managed global updater and release propagation for its
   registered consumers. Use the service's approved deploy adapter wherever a
   running deployment is protected. Preserve operator holds.
4. Check the actual executable, consumer package resolution and running service
   version independently on each node. Verify a fresh unrelated task receives
   the released skill and check the operator state after installation.
5. Record version, evidence, failures and retry results by node in the project
   tracker. For missing access, consult Mesh access import and sync. Never infer
   successful upgrades from registry availability, connectivity or another
   node's receipt. Resume outstanding upgrades as nodes become available.
