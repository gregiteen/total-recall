# Prompt 3 — Scaffold, then stop generating

## The prompt

```
total-recall plugin create <id> --name "<the plugin's name>" --description "<one concrete sentence>"
```

`plugin create` scaffolds the manifest and the file skeleton: a CLI handler, a test and the first version of the skill. That is the whole of what a script writes for a plugin.

**No UI is generated, deliberately.** A Home and its SSSS blocks are a design act: they require knowing the users, their tasks and the domain's vocabulary, which is Prompt 1's work. Generated stubs are precisely what produced an ecosystem of identical interfaces, so the scaffold refuses to write one. Author every Home and every block by hand for this plugin, and never generate or bulk-edit them with a script.

**The scaffold is not yet a valid plugin.** It has no Home, and `plugin info` will say so. Do not treat a successful scaffold as finished work, and do not declare a Home or a block you have not designed.

## Correct means

- The repository exists at `tr-plugin-<id>` with a manifest carrying identity only.
- Its tests run.
- You know the Home and its blocks are outstanding, and that Prompts 4–6 are how they get written.

## Then

Set the surfaces you chose in Prompt 2: add `cli.subcommands`, `secrets`, `configuration`, `status`, `branding`, and finally `ui.home` and `ui.elements` when the Home exists.

## Check

```
node <skill>/scripts/record.mjs . --manifest
```

Reports the surfaces present and the surfaces outstanding. A plugin with no `ui.elements` fails — correctly — until Prompt 6 is done.
