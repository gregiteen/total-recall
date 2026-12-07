# Git

The whole git CLI through Total Recall. Every git command works: anything that is not a plugin
operation runs git itself, with your arguments, git's hooks, output and exit status. On top of git,
the plugin signs git in from the auth store, checks commits and pushes, takes a snapshot before
destructive commands, and records the intent behind each change.

```bash
total-recall git status
total-recall git pull --rebase
total-recall git help rebase        # git's own help for a command
total-recall git --help             # the plugin's operations
total-recall git commit --help      # one plugin operation's help (-h is git's usage)
```

The native Home opens with an audit and registered worktrees. It reads diff statistics on request and confirms the worktree name or removal path before a change. Its [design](DESIGN.md) and SSSS blocks under `ui/chunks/` ship with the plugin.

## Quick start

Run these commands with the installed Total Recall CLI. Review worktree and staged changes before a commit.

### First workflow

```sh
total-recall git diff --cached --json
```

Check `cached: true` and `diffStat` for the local staged diff. An empty `diffStat` means no staged changes were reported.

[Local CLI screenshot](docs/projects/in-progress/GIT_PLUGIN_QUICKSTART/quickstart.png) · [Project tracker](docs/projects/in-progress/GIT_PLUGIN_QUICKSTART/GIT_PLUGIN_QUICKSTART_PROJECT_TRACKER.md)

### Practical workflow

Run `total-recall git audit --json` in the repository you intend to review, then `total-recall git diff --cached --json --patch` if you need staged patch text. Review the returned branch and worktree state and patch locally before authorizing a commit or push.

The diff requires a local Git checkout and Git executable. Patch output can contain source or sensitive content. Commit, push, undo, and worktree changes have distinct effects and were outside this walkthrough.

## Install

```bash
npx total-recall plugin install git
```

## Commit and push

- `commit [git commit arguments]` refuses a missing or machine-derived identity, unresolved
  conflicts and a detached HEAD, then runs git's own `commit` with your arguments unchanged.
- Before `commit` and `push`, guards run:
  - **Secret firewall:** the staged content and outgoing commits are compared with fingerprints of
    every value in the auth store. A match refuses the command and names the key, never the value.
  - **Rules:** workflow files (`.github/workflows`), internal project records in public
    repositories, and machine-derived identities are refused.
  - **Force-push guard:** `--force` becomes `--force-with-lease`. Deleting a remote branch needs
    `--reason <text>`, which is recorded.

## Undo

Before a destructive command (`reset --hard`, `checkout -- <paths>`, `restore`, `clean`,
`branch -D`, `stash drop|clear`, `rebase`, `filter-branch`, `update-ref -d`) the plugin records a
snapshot of refs, the index and files.

```bash
total-recall git undo --list
total-recall git undo <event>
```

## Sign-in

```bash
total-recall git auth status          # live check against the remote; no secret is shown
total-recall git auth map <host> <KEY>
total-recall git auth setup           # helper entries for this machine
```

git asks the auth store through `credential-helper`; the credential goes only to git.

## The git CLI on every node

```bash
total-recall git cli --json           # version, path, install source, upstream, release notes
total-recall git cli --all-nodes
total-recall git cli update           # update git through its installer
```

The task `cli update --scheduled` runs daily on every node.

## Across the mesh

```bash
total-recall git fleet --all-nodes    # repository status and every linked worktree
total-recall git where <commit>       # machines and checkouts that contain a commit
```

## Worktree location

```sh
total-recall git config --global totalrecall.worktreeRoot /absolute/path/to/.worktrees
total-recall git worktree-root --json
total-recall git worktree-create release-check --base main
total-recall git worktree-relocate --json
total-recall git worktree-relocate --apply --json
```

The Git plugin stores one root per node in global Git configuration. Without a
setting it uses `~/.worktrees`. Named checkouts live under the root in
`<repository>/<name>`. Raw `total-recall git worktree add` accepts only
destinations inside the root. Fleet and sweep report placement for each linked
worktree.

Relocation defaults to preview. It uses Git's non-forced worktree move and
preserves local edits, checkout branches and detached commits. It leaves
worktrees with live processes, Git operations, or unverifiable safety in place.
Use `worktree-remove <path> --if-landed` for conditional cleanup of a clean,
idle checkout whose tip is reachable from the local default branch.

Codex has a **Worktree root** preference in **Settings > Worktrees**. Claude
Code supports a user-level `WorktreeCreate` hook for custom placement.
In Claude Code's user settings, use `total-recall git worktree-claude-hook create`
as the command for `WorktreeCreate` and `total-recall git worktree-claude-hook remove`
for `WorktreeRemove`. Claude Code skips its own ignored-file copying for custom
worktree hooks. Its subagent worktrees remain eligible for the Git sweep.

## Automatic worktree cleanup

```bash
total-recall git worktree-sweep --json
total-recall git worktree-sweep --apply --json
```

The sweep fetches the default branch advertised by each repository's origin.
It removes a linked worktree when all of its commits are reachable from that
branch, its files and commit are at least six hours old, and the checkout has
no changes, protected ignored files, Git operation markers or running processes.
Use `--min-idle-hours` to set a different threshold. A failed fetch prevents
any removal in that repository. The sweep keeps branch refs and individually
prunes eligible missing-folder records. The JSON report names each kept
worktree and its reasons, commits and changed paths. It lists shared stashes
recorded for each removed branch so the stash can be retrieved by object ID.

Ignored build and cache directories, Total Recall derived indexes and Code
Quality reports are disposable. An ignored regular file also qualifies if it
has identical bytes at the same path in the primary checkout. For other
rebuildable paths, repeat `total-recall git config --add totalrecall.sweepDisposable
'tmp/generated-*/'` with positive path globs relative to the checkout root. A
trailing slash applies to directories only. Use `--global` to apply the
setting across repositories. The report names up to five protected paths and
identifies possibly stale Git operation markers.

A merge through the Git plugin also removes a clean, unused linked checkout
when its branch lands in the local default branch. Automations runs the sweep
at minute 23 of each hour on each node. The apply report is
`<global brain>/logs/git-worktree-sweep.json`. The scheduled run sends an
operator notice when a worktree older than seven days still holds work.

## Unmerged work

```bash
total-recall git unmerged [--json]    # this repository
total-recall git unmerged --registered   # every registered repository
```

Lists local branches with commits the default branch lacks, linked worktrees with uncommitted
changes, and detached worktrees holding commits that no branch contains (removing such a worktree
loses them). A commit counts as landed when the default branch, local or origin, reaches it or holds
an equivalent patch, so rebased and cherry-picked work is not listed; a squash merge is a different
patch, so delete the branch once it has landed. Stale worktree records and branches kept on purpose
(`git config --add totalrecall.keepBranch <name>`) are shown but not counted. Registered brains
that are not git repositories are skipped.

The plugin declares this report as its `startup_check`, so `total-recall startup check` and
`brief` show the outstanding count and where it is whenever a session starts.

## Intent

```bash
total-recall git why <file>:<line>    # blame plus the session, tracker item and rules recorded at commit time
total-recall git message              # draft a commit message from the diff, tracker and action log
total-recall git group [--apply]      # split a dirty tree into commits by agent session
total-recall git resolve [--apply]    # propose conflict resolutions from both sides' intent
total-recall git bisect-agent <good> <bad>   # first bad commit, with the quality gate as the test
total-recall git handoff <branch> [--out <file>]   # branch, tracker and memory as one SSSS bundle
```

Successful commits are recorded with their session and tracker items. A commit message that names
a decision is saved to memory.

## Repository state

```bash
total-recall git audit [--json]       # branch, worktree, upstream and stash state
total-recall git identity [--json]    # commit identity and the identities history publishes
total-recall git diff --json [--patch] [--cached] [--base <ref>]
```

An unknown upstream is never reported as zero unpushed commits.

## Using this from an agent

Send every git command here: `total-recall git <git command and arguments>` runs git itself, with
the same output and exit status, plus sign-in from the auth store and the guards above. Push your
finished, tested work yourself; never push unfinished work.

```bash
total-recall git status --short
total-recall git add -A
total-recall git commit -m "<message>"
total-recall git push
total-recall git fleet --json
total-recall git unmerged
total-recall git undo --list
```

Finish what you start: land a branch or worktree once its work is done, then remove it. `unmerged`
shows what is still outside the default branch.

A refused commit or push names the rule or the auth key that matched; fix the cause, never bypass
the guard. Raw commands this plugin owns: `git <command>`.
