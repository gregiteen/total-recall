/** Require recorded full Cloudroom evidence when the repository selects it. */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export function requireReleaseReceipt(root, { env = process.env, run = spawnSync } = {}) {
  const configPath = path.join(root, '.agent/skills/code-quality/config.json');
  const config = fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, 'utf8')) : {};
  const selected = Object.hasOwn(config, 'cloudroom') || Object.hasOwn(env, 'TR_CODE_QUALITY_RELEASE_RECEIPT');
  if (!selected) return null;
  const id = env.TR_CODE_QUALITY_RELEASE_RECEIPT;
  if (!/^cq-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id || ''))
    throw new Error('A named recorded Cloudroom release receipt is required (TR_CODE_QUALITY_RELEASE_RECEIPT).');
  const result = run(process.execPath, [path.join(root, 'bin/total-recall.mjs'), 'code-quality', 'report',
    '--release-receipt', id, '--json'], {cwd:root, env, encoding:'utf8', timeout:60000, maxBuffer:1024*1024});
  if (result.error || result.status !== 0) throw new Error('Code Quality refused the selected release receipt.');
  let receipt;
  try { receipt = JSON.parse(result.stdout); } catch { throw new Error('Invalid Code Quality receipt response.'); }
  if (receipt?.schema !== 1 || receipt.ok !== true || receipt.recorded !== true ||
      receipt.releaseQualified !== true || receipt.provenance !== 'local-cloudroom-receipt' ||
      receipt.receiptId !== id || !/^[a-f0-9]{40}$/.test(receipt.revision || '') ||
      !/^[a-f0-9]{40}$/.test(receipt.tree || '') || !/^[a-f0-9]{64}$/.test(receipt.receiptSha256 || ''))
    throw new Error('Code Quality did not verify the named recorded release receipt.');
  return receipt;
}
