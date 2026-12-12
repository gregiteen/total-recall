---
name: mesh
description: "Control-server mesh administration, Tailscale SSH, and peer node discovery."
version: 0.3.10
repo_scoped: false
---

# Headscale

Control-server mesh administration, Tailscale SSH, and peer node discovery.

## When to Use

Use the `mesh` Total Recall plugin (`total-recall mesh`) instead of ad-hoc scripts or raw commands whenever working on headscale tasks.

## Commands

```bash
total-recall mesh --help
total-recall mesh file  # Transfer a file through authenticated mesh access and verify its destination hash
total-recall mesh status  # Inspect live mesh state
total-recall mesh view  # Read independent owner observations for mesh screens
total-recall mesh nodes  # Mesh nodes operation
total-recall mesh doctor  # Mesh doctor operation
total-recall mesh ssh <node> [cmd]  # Terminal session on a node, no time limit when run from a terminal
total-recall mesh exec <node> [--timeout <s>] <cmd>  # Scripted command: 60 s by default, up to 590 s
total-recall mesh access  # Mesh access operation
total-recall mesh access discover <node>  # Verify and record a working login for one enrolled node
total-recall mesh ping  # Mesh ping operation
total-recall mesh leader  # Read the elected leader and its server port
total-recall mesh leader-pin  # Change the pinned leader address and optional server port
total-recall mesh enroll  # Mesh enroll operation
```

## Access between machines

By default, an agent on any enrolled machine reaches every other enrolled machine through Total Recall auth and mesh. Access narrows only where the operator has set an explicit limit, and a limit must hold the same way through the CLI, the API and dispatch: never enforce it on one path and leave another open. `total-recall mesh access verify --all-pairs` proves execution from each configured machine to every other.

Mesh node records live in the machine's global brain by default, not in the brain of the repository a command runs in, so every repository on the machine reads the same record of how to reach a node. `--global` or `--project` selects a brain explicitly.

## Terminal sessions

`ssh` is declared `interactive`. Run from a terminal (stdin and stdout on a TTY), Total Recall attaches it to that terminal with no runner timeout: window resizes and Ctrl-C reach ssh. A command given from a terminal gets a remote terminal (`ssh -t`), so `total-recall mesh ssh <node> 'claude setup-token'` can prompt. Piped or scripted, `ssh` runs under the runner timeout like any other command; use `exec` for scripted work.

## Mesh records and the remote roster

`mesh nodes --json` reports `id` from the live mesh client. Remote in the Machines roster opens `/remote/` for that stable ID. Recorded-only entries and nodes missing an ID offer no Remote link. The link calls the dashboard's `host.navigate` handoff when the host provides one. In a sandboxed panel with no handoff, the click reports that Remote did not open and shows the address.

`mesh access discover <node>` records a login after SSH verifies it. A failed probe returns a nonzero exit status. An unanswered SSH connection leaves the login unverified.

The package ships `registry/extensions/mesh.json` and `registry/ssss-registry.lock.json`. The registry defines one type, `mesh:mesh_node`; stored documents carry `type: mesh_node`, which resolves to it. Every node document needs `type`, `title`, `description`, `timestamp` and `hostname`. Check a document with `total-recall ssss validate --file <doc> --extension registry/extensions/mesh.json`; `registry/examples/` holds valid and refused examples. Auth ships the `device:record` type; Mesh refuses it as unknown.

## Long remote commands

`exec` runs for its own budget: 60 s, or `--timeout <seconds>` (1–590) placed before the command, as in `total-recall mesh exec build-box --timeout 300 make release`. A `--timeout` after the command belongs to that command and is passed through. The runner allows `exec` 600 s, so the command's own timer always reports the timeout.

One argument is a shell command line and runs as written: `total-recall mesh exec build-box 'make && make test'`. Several arguments are the exact words of one command, so `total-recall mesh exec build-box sh -lc 'a; b'` runs `a; b`; a shell operator given as its own word (`&&`, `|`, `;`, `>`, `2>&1`) stays an operator. A standalone `--json` anywhere is `exec`'s own flag, so a remote command that takes `--json` goes in one quoted argument.

Work that may run longer is a job: `total-recall mesh exec build-box --detach make release` prints a job id, and `total-recall mesh job build-box <id> --wait 300` reports `running` or `done` with the job's own exit code and log tail (exit 75 while it runs; `--remove` deletes a finished job's files). `exec` refuses a command that backgrounds itself (`nohup`, `setsid`, `disown`, a background `&`, `screen -d`, `tmux … -d`): a job is the only way to detach, so every one has a log, an exit status and an id.

## Owned Raw Commands

This plugin owns: `ssh\s`, `scp\s`, `tailscale\s+(status|ping)\b`.
