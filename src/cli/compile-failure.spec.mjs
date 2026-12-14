import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const mocks = vi.hoisted(() => ({ compile: vi.fn(), imported: vi.fn(), apply: vi.fn(), revert: vi.fn() }));
vi.mock('../core/auto-compile.mjs', () => ({ autoCompileSurfaces: mocks.compile }));
vi.mock('../core/import-rules.mjs', () => ({ detectAndImport: mocks.imported }));
vi.mock('../core/proposal-applier.mjs', () => ({ listProposals: vi.fn(), getProposal: vi.fn(), applyProposal: mocks.apply, setProposalStatus: vi.fn(), revertProposal: mocks.revert, hasHandler: vi.fn(), AUTO_APPLICABLE_TOPICS: new Set() }));
import { run as importRules } from './import-rules.mjs';
import proposals from './proposals.mjs';
import skill from './skill.mjs';

describe('mutation commands report incomplete compilation', () => {
  let root, priorExit;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-compile-cli-'));
    vi.stubEnv('AGENT_DIR', root);
    priorExit = process.exitCode;
    process.exitCode = undefined;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.compile.mockReset().mockResolvedValue(false);
    mocks.imported.mockReset().mockResolvedValue({ detected: [{ filename:'AGENTS.md', label:'fixture', absolutePath:path.join(root,'AGENTS.md'), size:1, preview:'x' }], imported:[{slug:'fixture',size:1}], skipped:[], failed:[], toImport:[{}] });
    mocks.apply.mockReset().mockResolvedValue({ok:true,canonical:'fixture',merged:[]});
    mocks.revert.mockReset().mockResolvedValue({reverted:1,deleted:0});
  });
  afterEach(() => { process.exitCode = priorExit; vi.restoreAllMocks(); vi.unstubAllEnvs(); fs.rmSync(root, {recursive:true,force:true}); });
  it.each(['import','apply','revert','skill remove'])('%s propagates a failed compile to the exit status', async op => {
    if (op === 'import') await importRules(['node','tr','import','--project']);
    else if (op === 'skill remove') { fs.mkdirSync(path.join(root,'skills','fixture'),{recursive:true}); await skill(['remove','fixture','--project']); }
    else await proposals([op,'fixture','--project']);
    expect(mocks.compile).toHaveBeenCalledOnce();
    expect(process.exitCode).toBe(1);
  });
  it('does not compile on an import dry run', async () => {
    await importRules(['node','tr','import','--dry-run','--project']);
    expect(mocks.compile).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });
  it('does not turn a successful mutation and compile into a failure', async () => {
    mocks.compile.mockResolvedValue(true);
    await proposals(['apply','fixture','--project']);
    expect(process.exitCode).toBeUndefined();
  });
});
