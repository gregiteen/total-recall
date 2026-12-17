import { describe, it, expect, vi } from 'vitest';

vi.mock('./logger.mjs', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock('./config.mjs', () => ({
  googleApiKey: 'auth-fixture-key', openAiApiKey: undefined, openRouterApiKey: undefined,
}));
vi.mock('./ollama-embeddings.mjs', () => ({
  resolveOllamaEndpoint: async () => null, selectEmbeddingModel: vi.fn(), getOllamaEmbedding: vi.fn(),
}));
vi.mock('./throttled-fetch.mjs', () => ({ throttledFetch: vi.fn() }));

import fs from 'fs';
import path from 'path';
import os from 'os';
import { getEmbeddingWithProvenance, buildEmbeddingsIndex, loadEmbeddingsIndex } from './embeddings.mjs';
import { throttledFetch } from './throttled-fetch.mjs';

/**
 * Regression guards for the silent vector-index wipe.
 *
 * A project brain sat at 520 nodes / 0 embeddings for an unknown length of time
 * while `total-recall compile` printed "Rebuilt …", "Post-build verification
 * passed: 0 drift", "Rebuild completed successfully" and exited 0. Two causes:
 *   1. `rebuild` did `fs.rmSync(derivedDir)` — deleting embeddings.db outright.
 *   2. `compileSurface` rebuilt embeddings fire-and-forget with a bare
 *      `.catch(() => {})`, so the CLI exited before a single vector was written,
 *      and `semanticResult` was a hardcoded literal no code path could update.
 */

const read = (p) => fs.readFileSync(path.join(process.cwd(), p), 'utf8');

describe('a forced vector rebuild', () => {
  it('keeps every old vector until its replacement exists, and drops removed nodes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-vectors-'));
    const nodes = ['keep1', 'keep2', 'gone'].map(slug => ({ slug, title: slug, body: `Body of ${slug}` }));
    throttledFetch.mockResolvedValue({ ok: true, text: async () => '', json: async () => ({ embedding: { values: new Array(768).fill(0.1) }, models: [{ name: 'models/gemini-embedding-2' }] }) });
    expect((await buildEmbeddingsIndex(nodes, dir, { force: true })).built).toBe(3);
    throttledFetch.mockReset();
    throttledFetch.mockRejectedValue(new Error('provider down'));
    expect(await buildEmbeddingsIndex(nodes.slice(0, 2), dir, { force: true })).toMatchObject({ built: 0, failed: 2 });
    expect(Object.keys(loadEmbeddingsIndex(dir)).sort()).toEqual(['keep1', 'keep2']);
    throttledFetch.mockReset();
  });
});

describe('compileSurface embedding build', () => {
  const src = () => read('src/core/surface.mjs');

  it('awaits the build instead of detaching it', () => {
    // Detached, the CLI process exits first and nothing is ever written.
    // The builder is selected once (real module or an injected test seam) and
    // must still be awaited with `force` forwarded.
    expect(src()).toMatch(/const built = await build\(nodes, derivedDir, \{ force: rebuildVectors \}\)/);
  });

  it('forwards force so an explicit rebuild actually rebuilds', () => {
    // The builder is content-hash incremental: it skips a node whose text is
    // unchanged. Dropping `force` here meant `compile --force` reported success
    // while rebuilding nothing, leaving rows on an outdated model label.
    expect(src()).toMatch(/rebuildVectors = force,/);
  });

  // Plugin mutation options are exercised through the actual exported function in
  // plugin-compilation-status.spec.mjs; automatic saves are covered in auto-compile.spec.mjs.
  it('defaults surface and semantic refresh to independent projection hashes', () => {
    expect(src()).toMatch(/force = false, semantic = true/);
    expect(src()).toMatch(/const vaultCurrent = !force && stored\(hashFile\) === currentHash/);
    expect(src()).toMatch(/const cliCurrent = !force && stored\(cliHashFile\) === catalog\.fingerprint/);
  });

  it('still defaults to the real embeddings builder when no seam is injected', () => {
    // R-37: the injection seam is for tests/offline hosts, never a way to turn
    // embeddings off. Without an injected builder, compileSurface must resolve
    // the real module.
    expect(src()).toMatch(/const build = buildEmbeddings \|\| \(await import\('\.\/embeddings\.mjs'\)\)\.buildEmbeddingsIndex/);
  });

  it('does not swallow embedding errors', () => {
    expect(src()).not.toMatch(/buildEmbeddingsIndex\([^)]*\)\.catch\(\(\) => \{\}\)/);
    expect(src()).toMatch(/Embedding index build FAILED/);
  });

  it('reports the real result rather than a hardcoded literal', () => {
    // `semanticIndexed` must come from the build, not from the initial value.
    expect(src()).toMatch(/indexed: built\.built/);
    expect(src()).toMatch(/semanticFailed: semanticResult\.failed/);
  });
});

describe('rebuild derived-index discard', () => {
  const src = () => read('src/cli/rebuild.mjs');

  it('never deletes the whole derived directory', () => {
    expect(src()).not.toMatch(/fs\.rmSync\(derivedDir, \{ recursive: true, force: true \}\)/);
  });

  it('preserves embeddings.db across a rebuild', () => {
    // Each vector costs a provider call; the index is content-hash incremental
    // and self-prunes, so discarding it is pure loss.
    expect(src()).toMatch(/entry\.startsWith\('embeddings\.db'\)/);
  });

  it('prints vector coverage so an empty index cannot read as success', () => {
    expect(src()).toMatch(/Vector search is OFF/);
    expect(src()).toMatch(/Embeddings: \$\{stats\.semanticIndexed\}/);
  });
});

describe('embedding provenance', () => {
  const src = () => read('src/core/embeddings.mjs');

  it('exposes the serving provider and model, not just the vector', () => {
    expect(src()).toMatch(/export async function getEmbeddingWithProvenance/);
    expect(src()).toMatch(/return \{ embedding, provider, model: servedBy \}/);
  });

  it('keeps getEmbedding returning a bare vector for existing callers', () => {
    expect(src()).toMatch(/const \{ embedding \} = await getEmbeddingWithProvenance\(text, model\);\n\s+return embedding;/);
  });

  it('stamps rows with the model that served them, never the requested default', () => {
    // Ollama answers first and reports a model discovered from the server, so a
    // row labelled with the hosted default made provenance — and whether the text
    // ever left the machine — unreadable.
    const s = src();
    expect(s).not.toMatch(/\.run\(node\.slug, model, now, contentHash, embeddingJson\)/);
    expect(s).toMatch(/\.run\(node\.slug, servedModel \|\| model, now, contentHash, embeddingJson\)/);
    expect(s).not.toMatch(/snippet, model, new Date\(\)\.toISOString\(\), JSON\.stringify\(embedding\)\)/);
    expect(s).toMatch(/snippet, servedModel \|\| model, new Date\(\)\.toISOString\(\), JSON\.stringify\(embedding\)\)/);
  });

  it('reports the model used by each provider', async () => {
    const s = src();
    expect(s).toMatch(/provider = 'ollama'; servedBy = ollamaModel;/);
    expect(s).toMatch(/provider = 'openrouter'; servedBy = 'openai\/text-embedding-3-small';/);
    expect(s).toMatch(/provider = 'openai'; servedBy = 'text-embedding-3-small';/);
    const model = 'gemini-embedding-001';
    const resource = `models/${model}`;
    const embedding = new Array(768).fill(0.1);
    const response = data => ({ ok: true, json: async () => data });
    throttledFetch.mockResolvedValueOnce(response({ models: [{ name: resource }] }));
    throttledFetch.mockResolvedValueOnce(response({ embedding: { values: embedding } }));
    await expect(getEmbeddingWithProvenance('provenance fixture', 'default')).resolves.toEqual({
      embedding, provider: 'google', model,
    });
    expect(throttledFetch).toHaveBeenCalledTimes(2);
    const [destination, request] = throttledFetch.mock.calls[1];
    expect(new URL(destination).pathname).toBe(`/v1beta/${resource}:embedContent`);
    expect(JSON.parse(request.body).model).toBe(resource);
  });
});
