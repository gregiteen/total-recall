# Creative Search quick start

Search through an operator-selected SearXNG instance and optionally save results through Total Recall memory.

[Plugin overview](../README.md)

## Prerequisites and limits

The installed CLI namespace is `csearch`. There is no default public instance. A real query sends its text to the configured instance, which may contact its search engines.

## First workflow

```sh
total-recall csearch --help
```

See query, category, health and remember commands without reading configured settings or making a request.

## Next workflow

```sh
total-recall csearch query --categories science "public example query" --json
```

After approving the configured SearXNG instance, use a non-sensitive query. The response distinguishes successful, empty and degraded results from a failed request. `remember` additionally writes through the memory CLI, so use it only when explicitly saving is intended.

## Local verification

Executed `node node_modules/vitest/vitest.mjs run config.spec.mjs` on the Mac. Seven tests passed using an injected fetch adapter (exit 0).

The owner test injects fetch and fake search responses. No live query or provider readiness was checked.

The image shows captured CLI or test output in a local viewer. Temporary paths may be abbreviated.

![Actual Creative Search command output](evidence/quickstart-cli.png)
