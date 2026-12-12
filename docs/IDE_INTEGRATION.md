# Total Recall — IDE & Agent Integration Guide

## Codex web skill discovery (verified 2026-10-08)

Enabled skills appear in the web composer's slash list. Creating files in a
remote checkout does not install or enable a web plugin. Standalone local
skills are documented for desktop, CLI and IDE; web distribution uses plugins.
For an existing cloud brain, package instruction routers without exporting
its vault or credentials:

```sh
total-recall scaffold codex-plugin repo-workflows --repo /path/to/repo --output /path/to/new-package
```

The package requires its owning repository at the original path. It preserves
relative resource resolution by loading each original skill. Install and enable
it through the host's supported plugin source. Packaging is not installation,
and a local marketplace does not prove web availability. Do not modify an
unrelated Total Recall plugin schema to make an OpenAI package.

For local Codex, repository discovery scans `.agents/skills` from CWD upward,
not child repositories. User skills use `~/.agents/skills`. Symlinks are supported.
`/skills` and `$name` are documented CLI/IDE selectors; the web slash list must
be checked separately. A `command` frontmatter field alone is not registration.

Sources: [slash commands](https://learn.chatgpt.com/docs/reference/slash-commands),
[build skills](https://learn.chatgpt.com/docs/build-skills),
[plugin packaging](https://developers.openai.com/plugins/build/plugins).

Total Recall serves as the core memory kernel. **Claude Code**, **Cursor**, **Codex CLI**, **Antigravity CLI**, **Aider**, and **VS Code Copilot** act as specialized interfaces on top of it. This guide details how to seamlessly wire each client to the brain.

---

## ⚡ The Integration Workflow

Every IDE and agent reads specific memory instruction files at startup. Total Recall automates this lifecycle:

1. **Watch**: The background relay daemon (`relay.mjs`) automatically watches and captures conversation session traces written by IDE editors.
2. **Ingest**: Pushes changes to the brain REST API, executing SHA-256 content-hash deduplication.
3. **Process**: dispatches background post-mortems headlessly to the prioritized **CLI Agents Registry** (e.g. Antigravity CLI, Claude Code) to extract rules, facts, and decisions.
4. **Compile**: The Dream Cycle compiles your vaults, writing a highly-optimized **5-line progressive disclosure pointer shim** into `INSTRUCTIONS.md`.
5. **Inject**: Symlinks or projects the compiled memory surface directly into each tool's expected rule file location, ensuring they absorb custom preferences.

---

## 📂 Coexistence & Compatibility Matrix

| Client Editor | Read Target File | Total Recall Action | Relay watched Folder |
| :--- | :--- | :--- | :--- |
| **Claude Code** | `CLAUDE.md` | Symlinks `CLAUDE.md` → `INSTRUCTIONS.md` | `~/.claude/projects/*.jsonl` |
| **Codex CLI** | `AGENTS.md` | Symlinks `AGENTS.md` → `INSTRUCTIONS.md` | `~/.codex/sessions/*.jsonl` |
| **Antigravity** | `AGENTS.md` | Symlinks `AGENTS.md` → `INSTRUCTIONS.md` | `~/.gemini/antigravity/brain/` |
| **Cursor** | `.cursor/rules/*.mdc` | Writes `.cursor/rules/total-recall.mdc` | `~/.cursor/projects/*.jsonl` |
| **Aider** | `.aider.rules.md` | Writes `.aider.rules.md` | Git repo logs |
| **VS Copilot** | `.github/copilot-instructions.md` | Writes `.github/copilot-instructions.md` | `workspaceStorage/*/chatSessions/` |

---

## 🛠️ Client Configuration Recipes

### 1. Claude Code
- **Connection Command**:
  ```bash
  npx total-recall connect claude-code
  ```
- **Coexistence Strategy**: Full compatibility. Claude Code's auto-memories are saved in `~/.claude/memories/` (completely separate). Keep auto-memories enabled; they provide raw context. Total Recall maps `CLAUDE.md` to `INSTRUCTIONS.md`, ensuring all SSSS absolute invariants govern every session.

---

### 2. Antigravity (Google DeepMind SDK)
- **Connection Command**:
  ```bash
  npx total-recall connect antigravity
  ```
- **Coexistence Strategy**: Highly complementary. Antigravity reads `AGENTS.md` in your project root, which we symlink to `INSTRUCTIONS.md`. Antigravity's local Knowledge Items (KIs) feed the session watcher logs, which the background daemon digests and promotes into SSSS invariants, updating the pointer shim automatically.

---

### 3. Cursor
- **Connection Command**:
  ```bash
  npx total-recall connect cursor
  ```
- **Coexistence Strategy**: Since Cursor has no built-in auto-memory, Total Recall bridges the gap. Connecting writes a modular rule `.cursor/rules/total-recall.mdc` pointing to the rule shim, and the relay daemon captures and digests all your Cursor session logs seamlessly.

---

### 4. VS Code Copilot
- **Connection Command**:
  ```bash
  npx total-recall connect vscode
  ```
- **Coexistence Strategy**: Integrates directly. Total Recall projects the compiled rules into `.github/copilot-instructions.md` at the repository root. Scoped local user storage logs are continuously tracked by the relay daemon.

---

### 5. OpenAI Codex

Total Recall installs the Codex preflight hooks during `total-recall init`.
On an existing installation, run `total-recall preflight install --harness codex`
to install the native acknowledgment hooks. This also migrates the scoped
Total Recall pilot hooks to the installed CLI. Use `/hooks` in Codex to review
and trust the updated entries before using them.

Read each part of the acknowledgment before continuing. Use
`total-recall tr-preflight --ack --continue` when the output requests another part.
The gate waits for Codex to confirm the final part. Unchanged rules can carry
forward in the same session. After compaction or after a rule is revised or
removed, run `total-recall tr-preflight --ack` again in the same session. Read
the entire acknowledgment. Its current rules supersede earlier copies in that
session. A receipt from another session cannot grant access.
- **Connection Command**:
  ```bash
  npx total-recall connect codex
  ```
- **Coexistence Strategy**: Codex reads `AGENTS.md` in the project root, symlinked to our pointer rules. Keep Codex memories enabled; their session traces are picked up by the relay to enrich SSSS.

---

### 6. Dot manual Markdown handoff

Dot is a ChatGPT personal assistant. Total Recall exposes a manual file handoff alongside its IDE integrations. Choose one authored Markdown file in the project, such as a regular `AGENTS.md` or a reviewed brief, and copy it to a new local file.

```sh
total-recall connect dot --from AGENTS.md --out for-dot.md --json
```

Review `for-dot.md` and share only the copy you choose through your normal Dot interface. If you save and review a reply as `reviewed-reply.md` in the project, use the same command to bring it into your workflow.

```sh
total-recall connect dot --from reviewed-reply.md --out from-dot.md
```

The command copies one file inside the current directory, refuses symlinks, runtime paths and existing destinations, and reports only output metadata. It does not register a MetaHarness agent, connect an account, send messages, or import conversations. Use `connect dot --help` to inspect the local path without writing a file.

---

## 🔄 The Self-Improving Feedback Loop

```
IDE Conversation Sessions (any tool)
         │
         ▼ Local Relay Daemon (every 60s)
Inbound Ingestion API (/api/sessions/ingest)
         │
         ▼ SHA-256 Deduplication
Headless subagent dispatches (Post-Mortem engine)
         │
         ▼ In-box pending/ (Quarantine Checks)
Conflict Steering auto-resolution (Jaccard + SPO)
         │
         ▼ memory-vault/ Category Folder
Background Dream Cycle (Light → REM → Deep sleep)
         │
         ▼ compile & rebuild (surface.mjs)
INSTRUCTIONS.md Compiled Surface Shims Rebuilt
```

The system is completely **self-improving**: the scheduler automatically creates `skill-engineering` tasks to write new `SKILL.md` rules, `memory-maintenance` tasks to prune disused cards, and `proactive-research` tasks to crawl cited facts in the background.

---

## 🧹 Coexistence Verification

Total Recall never overrides your custom configs. All rules are injected inside the clearly demarcated comment blocks:
```markdown
<!-- BEGIN INJECTED MEMORY: do not edit by hand; rebuilt by total-recall surface -->
...
<!-- END INJECTED MEMORY -->
```
This guarantees that you can safely connect multiple IDEs, Obsidian vaults, and Relays concurrently without risking code loss or compilation lockouts.
