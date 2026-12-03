import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRulesBlock } from './surface.mjs';
import { conciseSourceHash } from './context-policy.mjs';

const bin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../bin/total-recall.mjs');

describe('CLI quick reference', () => {
  it('leads the bootstrap block, before any rule', async () => {
    const rule = { slug: 'short', category: 'invariants', status: 'active', body: 'Historical detail '.repeat(400) };
    rule.tags = ['context:universal'];
    rule.x_context_concise = { source_hash: conciseSourceHash(rule), verdict: 'verified', directive: 'Preserve data.' };
    const block = await buildRulesBlock(null, [rule], { bootstrap: true });
    const ref = block.indexOf('TOTAL RECALL CLI — USE IT FOR EVERYTHING');
    const first = block.indexOf('Preserve data.');
    expect(ref).toBeGreaterThan(-1);
    expect(first).toBeGreaterThan(-1);
    expect(ref).toBeLessThan(first);
  });

  it('links to the live command inventories', async () => {
    const help = execFileSync('node', [bin, '--help'], { encoding: 'utf8' });
    expect(help).toContain('Complete built-in command list:');
    const block = await buildRulesBlock(null, [], { bootstrap: true });
    expect(block).toContain('`total-recall --help`');
    expect(block).toContain('`total-recall plugin library`');
    expect(block).not.toContain('`remember` · `forget`');
  });

  it('places command discovery before startup instructions', async () => {
    const block = await buildRulesBlock(null, [], { bootstrap: true, total: 20000 });
    expect(block.indexOf('Built-in commands:')).toBeLessThan(block.indexOf('MANDATORY FIRST STEP'));
  });
});
