---
name: git
description: "The whole git CLI through Total Recall: sign-in from the auth store, guarded commits and pushes, undo, fleet state, and the intent behind every change."
version: 2.5.2
repo_scoped: false
---

# Git

The whole git CLI through Total Recall: sign-in from the auth store, guarded commits and pushes, undo, fleet state, and the intent behind every change.

## Repository visibility

Internal project records require live GitHub repository visibility from the shared Auth credential. The guard checks the actual push destination, rejects unknown providers or unavailable private visibility, and never relies on a local gh login.

## When to Use

Use the `git` Total Recall plugin (`total-recall git`) instead of ad-hoc scripts or raw commands whenever working on git tasks.

## Commands

```bash
total-recall git --help
total-recall git audit  # Summarise branch, worktree, upstream and stash state (--json for machine output)
total-recall git diff  # Read a stat or patch for unstaged, staged or base-relative changes
total-recall git commit  # Check identity, conflicts, HEAD, secrets and repository rules, then run git's own commit with your arguments
total-recall git push  # Check outgoing commits for secrets and rules, turn --force into --force-with-lease, then run git's own push
total-recall git credential-helper  # Git credential helper: give git the mapped auth-store credential (get); store and erase do nothing
total-recall git auth  # Sign-in: status (live check, no secret shown), map <host> <KEY>, setup (helper entries for this machine)
total-recall git cli  # Git CLI metadata (version, path, install source, upstream, release notes); --all-nodes for the mesh; cli update updates git through its installer
total-recall git undo  # Restore refs, index and files from the snapshot taken before a destructive git command; --list shows snapshots
total-recall git fleet  # Repository status and every linked worktree; --all-nodes for the mesh
total-recall git worktree-root --json  # Node-local worktree location
total-recall git worktree-create <name> --base <ref>  # Create under the node root
total-recall git worktree-relocate --json  # Preview safe moves; use --apply to move eligible checkouts
total-recall git worktree-sweep --json  # Fetch origin and preview cleanup. Pass --apply to remove eligible worktrees.
total-recall git unmerged  # Branches with commits not in the default branch, worktrees with uncommitted changes and detached worktrees holding commits on no branch; --registered for every registered repository
total-recall git where  # Machines and checkouts that contain a commit
total-recall git why  # Blame one line plus the session, tracker item, decision and rules recorded when it was committed
```

Every git command works here: anything not listed above runs git itself with
your arguments, git's hooks, output and exit status, signed in through the auth
store as git's credential helper. The plugin's id and namespace are `git`, with
no other name or alias, and its gate claims all raw git.

`git cli` records the Git CLI's own metadata on each mesh node: version, path,
install source, build options, latest upstream release, release notes and the
time of the last check. Git is kept current on every node by the daily
`cli update --scheduled` task, and drift is reported: `versions_behind` counts
the upstream releases a node lacks, and `--all-nodes` marks a node whose check
fails. On macOS, `git cli update` verifies Homebrew Git through its formula
prefix when Apple Git comes first on PATH. `git cli` reports the executable on
PATH.

`git fleet`, `git where`, and `git unmerged --registered` scan unique absolute
project paths and skip the global brain. A malformed row reports its row number
and the name or path when available. The scan still returns valid results and
exits 1. With `--json`, look in each fleet or where node's `errors` array or in
registered unmerged's `registryErrors`. Mesh scans retain usable partial peer
reports.

Set an absolute folder with `total-recall git config --global totalrecall.worktreeRoot <path>`.
The default is `~/.worktrees`. Managed checkouts use `<root>/<repository>/<name>`.
The plugin guards direct Git worktree additions against destinations outside the
root. Fleet and sweep report whether each linked checkout is inside it.

`git fleet` reports each linked worktree's branch, commits outside the locally
known default branch, changed-file count, last commit, process use, allocated
bytes and directory presence. Run `git worktree-sweep` for decisions based on
the live default branch on origin. The sweep keeps branches. A repository
whose origin fetch fails keeps all its worktrees. Use `--min-idle-hours` to
change the six-hour threshold.

Old, unused worktrees are eligible when all commits are reachable from the
fetched default branch and the checkout has no changes, protected ignored
paths or unresolved Git operations. The sweep reports possibly stale
operation markers and keeps the checkout. It leaves shared stashes in the
repository and reports those recorded for a removed branch. It prunes missing
records individually when safe. A merge through `total-recall git` removes a
clean, unused worktree whose branch just landed in the local default branch.

Ignored dependencies, build and cache directories, generated Total Recall
indexes and Code Quality reports are disposable. The sweep also accepts
regular ignored files that exactly match the same path in the primary checkout.
Other ignored paths, including unique project documents and vault records,
protect the checkout, and the report names up to five paths. To add a positive
path glob relative to the checkout root, use
`total-recall git config --add totalrecall.sweepDisposable 'tmp/generated-*/'`.
Add `--global` for all repositories or repeat the setting for more patterns.
A trailing slash matches directories only, and hidden components require an
explicit dot.

Automations applies the sweep at minute 23 of each hour on each node. The
apply report is saved at `<global brain>/logs/git-worktree-sweep.json`. The
scheduled run alerts when a worktree older than seven days still holds
unmerged commits or uncommitted files.

## Owned Raw Commands

This plugin owns: `(^|[;&|(]\s*)git(\s+-C\s+\S+)?\s+[a-z]`.
