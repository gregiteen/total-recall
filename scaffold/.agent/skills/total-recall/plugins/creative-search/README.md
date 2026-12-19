# Creative Search

[Quick start and local verification](docs/QUICKSTART.md)

Source Desk runs focused searches, category lookups and deeper research through the existing CLI. It exposes observed engine evidence and read-only settings. Its [design](DESIGN.md) and [SSSS blocks](ui/chunks) are owner-editable.

SearXNG metasearch plugin. Its manifest registers query, categories, deep, remember, health, engines and stats under `csearch`, a context generator, a half-hour health task and two UI sources. Registration is distinct from functional installed-host verification.

## Configuration and commands

Set `total-recall csearch config set searxngUrl <instance-url>` or override with
`SEARXNG_URL`. With no explicit URL, the plugin reads the shared Auth
`SEARXNG_URL` record. The settings read reports the source and keeps the Auth
value private. Settings validate and persist in the owning SSSS plugin record.
Compilation does not probe external engines. `TR_CLI` may override the host CLI.

```bash
npx total-recall plugin install creative-search
npx total-recall csearch query "search terms"
npx total-recall csearch categories general "climate science"
npx total-recall csearch deep "research topic"
npx total-recall csearch remember "topic"
npx total-recall csearch health
npx total-recall csearch engines
npx total-recall csearch stats
# universal free-source search
npx total-recall csearch sources                    # list free sources
npx total-recall csearch source arxiv "transformers"
npx total-recall csearch search "topic" --sources arxiv,hackernews,github,wikipedia
# instance extras and page reading
npx total-recall csearch answers "what is a transformer"
npx total-recall csearch suggest "transform"
npx total-recall csearch fetch https://example.com/article
npx total-recall csearch news "topic"; npx total-recall csearch images "topic"; npx total-recall csearch videos "topic"
```

## Universal free sources

`csearch sources` lists every source the plugin can reach (20 sources, 12 categories). Free no-key API adapters: arXiv, OpenAlex, Semantic Scholar (`SEMANTIC_SCHOLAR_API_KEY` optional; 429 reported honestly), Hacker News, GitHub, Wikipedia, PubMed, Open Library, Crossref, Stack Exchange, Europe PMC, npm, PyPI. Sources without a free JSON API run through the configured SearXNG instance's engine bangs (Google Scholar `!gos`, PyPI `!pypi`, npm `!npm`, crates.io `!crates`, Docker Hub `!dh`, Goodreads `!good`, Reddit `!reddit`) — the instance already carries 261 engines across 33 categories. `csearch search` fans out across chosen sources, keeps each source's outcome, merges duplicate URLs with their source list, and reports honest degraded/error states. No paid API is required; paid providers are optional overlays whose keys live in Auth.

`csearch config show|set <key> <value>|apply <JSON>|reset` manages native settings. The settings scene loads and saves through the host CLI and reports failed commands. `config engines` reads the configured instance's real engine list; selected engines are validated before query execution. There are no browser-storage writes or legacy settings imports. Installed-host UI mount and live-instance proof remain required.

## Current verified limitations

On November 8 the authenticated installed query returned 15 structured results through the shared endpoint. The health and query reads both reported degraded responses from some upstream engines. Memory receipt and selected-node task acceptance are tracked in the [owner project](docs/projects/in-progress/CREATIVE_SEARCH_CARD/CREATIVE_SEARCH_CARD_PROJECT_TRACKER.md).

## Installation boundary

Install as a Total Recall plugin and run `total-recall csearch`. Settings and memory use the Total Recall host. This repository does not declare a standalone brick.

## Using this from an agent

Send web searches here when you want your own metasearch instance rather than a vendor's search tool. It needs a configured instance URL and has no default host.

```bash
total-recall csearch health
total-recall csearch query "<terms>"
total-recall csearch deep "<topic>"
total-recall csearch remember "<topic>"
```

This plugin owns no raw commands.
