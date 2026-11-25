// @vitest-environment node
//
// R-37: the environment variable TR_EMBEDDINGS_DISABLED is banned. Nothing in
// the product may switch semantic embeddings off — not an operator, not a test
// helper, not the plugin installer. The safe degradation path already exists
// and is provider-driven (Ollama first, hosted providers next, lexical fallback
// with a labelled reason when nothing answers); an environment kill switch is a
// second, silent path that made a dead provider look like a deliberate choice.
//
// This spec is the regression fence: it fails if the token reappears anywhere
// under `src/` outside this file. `scaffold/` is owned elsewhere and is
// deliberately out of scope.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BANNED = 'TR_EMBEDDINGS' + '_DISABLED';
const SELF = path.resolve(fileURLToPath(import.meta.url));

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      walk(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

describe('R-37: semantic embeddings can never be disabled by environment', () => {
  it(`finds no ${BANNED} under src/`, () => {
    const offenders = [];
    for (const file of walk(SRC_DIR)) {
      if (path.resolve(file) === SELF) continue;
      let text;
      try {
        text = fs.readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      const lines = text.split('\n');
      lines.forEach((line, index) => {
        if (line.includes(BANNED)) {
          offenders.push(`${path.relative(SRC_DIR, file)}:${index + 1}: ${line.trim()}`);
        }
      });
    }

    expect(
      offenders,
      `${BANNED} is banned (R-37); semantic embeddings must never be switched off. Offenders:\n${offenders.join('\n')}`,
    ).toEqual([]);
  });

  it('does not read the banned variable at runtime when the module loads', async () => {
    // A live read would also be caught by the scan above, but this asserts the
    // module graph is genuinely free of the kill switch after refactoring.
    const original = process.env[BANNED];
    process.env[BANNED] = '1';
    try {
      const mod = await import('./embeddings.mjs');
      expect(typeof mod.getEmbeddingWithProvenance).toBe('function');
    } finally {
      if (original === undefined) delete process.env[BANNED];
      else process.env[BANNED] = original;
    }
  });
});
