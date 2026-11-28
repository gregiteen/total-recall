# Mesh

## Quick start

Mesh reads Headscale control membership and recorded login information, and provides operator-controlled SSH actions.

### First check

```sh
node --test --test-name-pattern '^(the capability imports|every lifecycle step)' test/capability.test.mjs
```

From this checkout, the two standalone checks use Node built-ins and an injected command runner. Expect two fixture checks to pass. Installed CLI discovery can require a configured, unlocked host.

### Next workflow

```sh
total-recall mesh view machines --json
```

On a configured host, inspect the Machines sources, check times, and any explicit errors. This is a read workflow against the configured mesh. An online membership row establishes control visibility. Execution still needs a separate probe.

Live inspection requires an enrolled host, Headscale and compatible Auth and transport. Enrollment, policy and grants are separate mutations. File transfer sends data to the selected node.

[Local quick-start evidence](docs/projects/in-progress/MESH_CARD/evidence/local-quick-start.md)

`total-recall mesh access verify --all-pairs --json` executes actual shell
identity probes in every direction between configured SSH machines. Offline
machines and devices without an account remain explicitly unverified. Existing
network restrictions continue to apply.

`total-recall mesh file put <node> <source> <destination> --mode 600` transfers
bounded files through the recorded SSH connection, with payload on stdin and
SHA-256 readback verification. It never copies vaults or provisions accounts.

> Headscale and Tailscale SSH control-server mesh administration and node discovery

## Sharing

Offer it to your other Total Recall nodes over the mesh:

```bash
npx total-recall plugin share mesh
```

Peers install it with `npx total-recall plugin install peer:<this-node>/mesh`.

## Features

- **Identifier**: `mesh`
- **SSSS Category**: `mesh-nodes`
- **CLI Command**: `npx total-recall mesh`
- **UI**: native Mesh Home, [owner design](DESIGN.md), and SSSS blocks under `ui/chunks/`.
- **API key**: paste it in the plugin UI (`save-token` event) or pipe it to `npx total-recall mesh token set --stdin`; stored as `HEADSCALE_API_KEY` in the secrets store

## Install and vendor

Install the full integration with `total-recall plugin install <git URL of this repository>`. The declared standalone artifact is the control and SSH helper capability under `capability/`. The manifest lists its exports and [the capability entry](capability/index.mjs) exposes them. A consumer integration guide and independent proof remain open. Mesh Home, host routes, and Auth and grant integration belong to the installed plugin.

The [Mesh project tracker](docs/projects/in-progress/MESH_CARD/MESH_CARD_PROJECT_TRACKER.md) separates runtime transport and authorization work from card checks.

## Mesh screens and integration declarations

Mesh Home defines Machines, Flows, Placement, Boundary, and Join. Machines separates control membership, path checks, recorded login, and actual execution. Hardware cells retain their measurement dates. Failed or untested runtime probes remain unknown. Select **Verify fleet execution** to run `doctor`. Placement filters confirmed capabilities and includes the integration matrix declared in `plugin.json.mesh`.

`total-recall mesh view <machines|flows|placement|boundary|join> --json` reads fixed owner commands. Each source carries its command, attempt time and either data or an explicit error. `mesh.provides` references declared operations/runtime modules; `mesh.integrations` identifies each owner and the meaning of its evidence; `mesh.endpoints` identifies served peer routes. These are declarations, not primitive grants or proof every provider action works. Read-only views never perform enrollment, policy changes, grant edits, deployments or secret transfers.

The dashboard supplies frozen `host.operations`. A read-only Home shows CLI handoffs for login administration and re-enrollment. A writable host can expose those declared actions with target-specific confirmation for re-enrollment. Enrollment key issuance stays in the interactive terminal. `mesh token-status --json` reports credential presence from Auth.

Auth's `host-secrets-store` runtime supplies the single host-store selector for control credentials and mesh-sync authentication. Project `AGENT_DIR`/`TR_BRAIN` cannot divert these reads. Native SSSS audit contention is serialized by the generic host; errors still fail closed. The corresponding source runtime must be installed; missing modules never select a fallback implementation.

## Using this from an agent

Send anything that reaches another machine here: running a command, copying a file, checking which machines are up, enrollment and access policy. Commands stop after about 30 seconds, so run long jobs in the background and check on them.

```bash
total-recall mesh nodes
total-recall mesh status
total-recall mesh leader --json
total-recall mesh leader-pin <mesh-ip> --port <port> --json
total-recall mesh exec <node> "<command>"
total-recall mesh file put <node> <source> <destination>
```

`leader` reads election state. Use the declared `leader-pin` write operation to change it. Issue enrollment keys with `mesh preauthkey` in an interactive terminal. Enrollment keys are unavailable through JSON or captured output.

Raw commands this plugin owns: `ssh`, `scp`, `tailscale status` and `tailscale ping`.
