# The preflight gate

The gate is a hook that runs before each tool call in your agent harness. It takes about 0.1s per call.

## What it requires

An agent must read the current rules before it starts work. It reads the context capsule, then runs:

```bash
total-recall tr-preflight --ack --task "<task>" --action read,edit,test
```

Without this receipt, working tools are denied. There is no setting to turn this off, and the commands that satisfy it are always allowed, so the gate cannot lock out its own repair.

For an `edit` or `test` action, acknowledgement also restores missing or stale dependencies at the resolved project root. It checks on every acknowledgement, including an unchanged capsule. It skips a repository without a supported lockfile. Read-only actions do not install. Text output reports the dependency status. JSON output includes a `dependencies` result, or `null` when no check ran. An install failure exits nonzero. The instruction receipt remains available so the agent can repair the install.

### Shared installer for plugins

The host supplies `TR_PACKAGE_ROOT` to plugin CLI handlers and runtime modules. Plugins resolve the shared installer from that host:

```js
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const { ensureDependencies } = await import(pathToFileURL(
  path.join(process.env.TR_PACKAGE_ROOT, 'src/core/ensure-dependencies.mjs')
).href);
const result = await ensureDependencies(projectRoot, { reason: 'test-gate' });
if (!result.ok) throw new Error(result.error);
```

The package also exports `total-recall-brain/src/core/ensure-dependencies.mjs` for consumers with an explicit host package dependency. Pass an absolute repository root. The function does not search parent directories. Metaharness and code-quality can use this same function; their migrations are separate from this core change.

`ensureDependencies(root, { reason, timeoutMs })` returns a promise. It does not print. The default timeout is 300,000 ms; accepted values are 1 through 600,000 ms. It returns `ok`, `status`, `root`, `reason`, `manager`, `lockfile`, `command`, and `durationMs`. Status is `installed`, `current`, `skipped`, or `failed`. A skip includes `trigger: 'no-lockfile'`. An install includes a `missing` or `stale` trigger. Failure includes `error` and, when available, the exit code, signal, timeout flag and bounded child output. Callers must inspect `ok` before starting a gate.

Supported lockfiles are `npm-shrinkwrap.json`, `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, and `bun.lockb`. The installer uses the matching manager. If several managers have lockfiles, `package.json` must declare `packageManager`. npm shrinkwrap takes priority over package-lock. A Yarn declaration or lockfile metadata selects modern Yarn. Frozen commands follow the official [npm](https://docs.npmjs.com/cli/v11/commands/npm-ci/), [pnpm](https://pnpm.io/cli/install), [Yarn](https://yarnpkg.com/cli/install), [Yarn Classic](https://classic.yarnpkg.com/lang/en/docs/cli/install/) and [Bun](https://bun.sh/docs/pm/cli/install) references.

The install marker is `node_modules/.total-recall-install.json`. Modern Yarn PnP uses `.yarn/.total-recall-install.json` while `.pnp.cjs` exists. The marker records the lockfile name, SHA-256 hash and modification time. An absent or invalid marker requires an install. A changed hash or modification time requires an install. A failed install clears the old marker. A successful install gets a marker only if the lockfile did not change while it ran. Concurrent callers in one host process share the same install. The installer runs without a shell and kills its process group on timeout on POSIX hosts.

Each session has to do this for itself. Where the harness sends a session id, another agent's receipt in the same repository does not count. Subagents and runs started by Metaharness are treated as delegated and are not stopped. In a harness that gives a subagent its own unlinked session, a new session counts as delegated for one receipt window after an acknowledged session starts a subagent, so an unrelated agent starting in that repository during the window also passes.

## What an acknowledgement covers

An acknowledgement is for the work it named, in the session that made it. Three things end it early. Each denial names the one command that clears it.

| What happened | What the gate does | What clears it |
| --- | --- | --- |
| The user sent a new instruction | Denies every tool call from that session. The prompt hook says so and never blocks the user. | A new acknowledgement that names the new task. Routing is then due again. |
| The session started working under another project brain | Denies working tools there. Reading, searching, the web, starting a subagent and plain Total Recall commands stay open. | `cd <brain> && total-recall context "<task>" --action read,edit,test`, or an acknowledgement there. A capsule counts for 2 hours. |
| The harness compacted or cleared the session | Voids that session's acknowledgement, because it no longer has the rules it read. | A new acknowledgement, which prints the full capsule. |

Subagents and runs started by Metaharness are delegated and are not stopped by any of these. A harness that sends no session id keeps the directory rule. A harness with no prompt hook or session hook cannot report those events, so only the receipt's age ends its acknowledgement.

## Registered skill writes

Before accepting an Edit or Write on a registered skill, the hook asks the
Skill Manager runtime to compare the package on disk with its registry entry.
The denial includes the scoped export, update and reconcile commands. Use
`skill-manager update` and `update-apply` with the exported revision, including
for frontmatter and new supporting files. Review existing drift with
`skill-manager reconcile` and apply the reviewed package revision explicitly.

## Exact repository search

After preflight, consult Total Recall or OpenWiki. If you need exact source matches and the harness has no native search tool, run this standalone command from the repository:

```bash
total-recall git -c grep.fallbackToNoIndex=false grep --no-color --no-textconv --no-recurse-submodules -n -i -I -F -e 'search text' -- docs
```

The Git plugin searches tracked text files and reports paths and line numbers. Omit `docs` to search all tracked text files and keep the `--` separator. Quote the pattern and any pathspec with shell metacharacters. Exit status 1 with no output means there were no matches. A diagnostic or another nonzero status warrants checking the command or repository.

## When work goes around a plugin

Two more checks steer work toward the plugin that owns it:

- **Owned commands.** A plugin can declare raw commands it owns. For example, `git-sentinel` owns `git status`.
- **Routing.** A plugin can declare itself the router for tasks. Metaharness does.

Each one has a mode:

| Mode | What happens |
| --- | --- |
| `off` | Nothing. |
| `warn` | The call runs, and the agent is told which command to use. This is the default. |
| `enforce` | The call is blocked, as long as the plugin works. |

If a plugin fails its health check, `enforce` falls back to a warning, so a broken plugin cannot trap an agent. Routing warns once per receipt. Owned commands warn each time. Native subagents are never gated.

```bash
total-recall preflight mode
```

```bash
total-recall preflight mode enforce --plugin git-sentinel
```

```bash
total-recall preflight mode off --router --repo
```

`--repo` applies to the current repository and takes priority over the machine setting. `clear` in place of a mode removes a setting. Settings are stored in `config/gate.json` in each brain. A file that cannot be read counts as unset. Anyone who can edit that file can change the mode, so treat `enforce` as a guard rail for agents, not a security boundary.

## Installing

`total-recall init` and `total-recall update --all-brains --apply` set up every harness present on the machine, so there is nothing to configure by hand. Installing never changes or removes an existing memory file. The release check `npm run check:harness-install` proves both from a packed install: it runs `init` on an empty home, confirms each hook is in place and answers, then repeats every install path and compares each vault file byte for byte.

## Harness support

`total-recall init` and `total-recall update --all-brains --apply` install the hook for each harness present on the machine, and Metaharness maintenance keeps it installed. `total-recall preflight mode` shows whether a warning can reach the agent:

| Harness | Hook location | Warning reaches the agent through |
| --- | --- | --- |
| Claude Code | `~/.claude/settings.json` | `additionalContext` |
| Codex | `~/.codex/hooks.json` | `additionalContext` |
| Antigravity | `~/.gemini/config/hooks.json` | `reason` |
| Pi | `~/.pi/agent/extensions/total-recall-preflight.ts` | `pi.sendMessage` |
| Cursor | `~/.cursor/hooks.json` | `agent_message`, unconfirmed on an allowed call |
| DSH | `hooks/hooks.json` in `~/.dsh` or `$DSH_HOME`, mounted by that folder's `cordis.patch.yml` | `additionalContext`, after the tool runs |
| OpenClaw | The `total-recall-gate` plugin in `~/.openclaw/total-recall-gate`, registered through `openclaw plugins install` | Tool-result middleware, appended to that tool's output |
| Hermes | `~/.hermes/config.yaml` | None documented |
| Devin | `~/.config/devin/config.json` | None documented |
| Grok Build | `~/.grok/hooks/total-recall-preflight.json` | None documented |

Where no warning field is documented, a warned call still runs and is recorded in `total-recall preflight report`, but the agent is not told.

Cline is not wired: it runs hooks only from plugin code, and no plugin has been built.

OpenClaw blocks a call when a hook throws or times out, so its plugin holds the gate's repair rule itself. If the gate cannot run, work stays denied, while reading, plain Total Recall commands and changes inside Total Recall's package stay open. `openclaw plugins disable total-recall-gate` is always available to an operator, because it belongs to OpenClaw. The next install or update turns the gate back on.

`total-recall uninstall` takes the gate out of every harness, so no hook outlives Total Recall. Nothing else removes it.

Some harnesses ask you to approve a new hook once. In Codex, open `/hooks`. Hermes asks on first use, unless `hooks_auto_accept` is set.

When rules change, run `total-recall tr-preflight --ack` again in the same Codex session. The current acknowledgment supersedes earlier copies of the rules. If the acknowledgment has several parts, read each part with `total-recall tr-preflight --ack --continue`. The installed Codex hooks confirm delivery before the gate accepts the new receipt. Another session's receipt cannot grant access.
