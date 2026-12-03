import { createSnapshot, listSnapshots, rollbackVault } from '../core/snapshot.mjs';
import { resolveAgentDir, resolveBrainDir, parseLayerFlag, resolveSurfaceDir } from './agent-dir.mjs';
import { compileSurface } from '../core/surface.mjs';
import path from 'path';

/**
 * total-recall snapshot [command]
 *
 * Commands:
 *   create [reason]    Create a new point-in-time snapshot of the vault
 *   list               List all available snapshots
 *   rollback <id>      Restore the vault to a specific snapshot
 */

function printHelp() {
  console.log(`
  total-recall snapshot — VFS Point-in-Time Recovery

  Usage: total-recall snapshot <command> [options]

  Commands:
    create [reason]    Create a fast local snapshot of the memory-vault
    list               List all available snapshots
    rollback <id>      Restore the vault to a specific snapshot ID

  Options:
    --global / --project  Target brain layer (default: auto — project if present)
    --help, -h            Show this help
`);
}

export default async function snapshotCli(args) {
  const { layer, remainingArgs } = parseLayerFlag(args);
  if (remainingArgs.length === 0 || remainingArgs.includes('--help') || remainingArgs.includes('-h')) {
    printHelp();
    return;
  }

  const command = remainingArgs[0];

  if (command === 'create') {
    const reason = remainingArgs.slice(1).join(' ') || 'manual';
    console.log('📸 Creating snapshot...');
    // The layer chosen on the command line is the vault that gets saved; it used to be the global one whatever was asked.
    const result = createSnapshot(reason, path.join(resolveBrainDir(layer), 'memory-vault'));
    if (result.success) {
      console.log(`✅ Snapshot created successfully!`);
      console.log(`   ID:     ${result.snapshot_id}`);
      console.log(`   Path:   ${result.path}`);
      console.log(`   Reason: ${reason}`);
    } else {
      console.error(`❌ Failed to create snapshot: ${result.error}`);
      process.exit(1);
    }
  } 
  
  else if (command === 'list') {
    const snaps = listSnapshots();
    if (snaps.length === 0) {
      console.log('No snapshots found.');
      return;
    }
    console.log('📸 Available Snapshots:');
    console.log('------------------------------------------------------------');
    for (const snap of snaps) {
      const date = new Date(snap.created_at).toLocaleString();
      console.log(`ID:      ${snap.snapshot_id}`);
      console.log(`Date:    ${date}`);
      console.log(`Reason:  ${snap.reason}`);
      console.log('------------------------------------------------------------');
    }
  }

  else if (command === 'rollback') {
    const id = remainingArgs[1];
    if (!id) {
      console.error('❌ You must provide a snapshot ID to rollback to.');
      console.error('Usage: total-recall snapshot rollback <id>');
      process.exit(1);
    }

    console.log(`⚠️  Rolling back memory-vault to snapshot: ${id}`);
    console.log(`   (A pre-rollback safety snapshot will be created automatically)`);
    
    const result = rollbackVault(id);
    if (result.success) {
      console.log(`✅ Rollback successful.`);
      console.log(`🔄 Recompiling derived indexes from restored vault...`);
      
      const agentDir = resolveAgentDir(layer);
      const brainDir = resolveBrainDir(layer);
      await compileSurface({
        vaultDir: path.join(brainDir, 'memory-vault'),
        skillsDir: path.join(agentDir, 'skills'),
        derivedDir: path.join(brainDir, 'memory-derived'),
        instructionsFile: path.join(resolveSurfaceDir(layer), 'INSTRUCTIONS.md')
      });
      
      console.log(`✅ Vault restoration and projection rebuild complete.`);
    } else {
      console.error(`❌ Rollback failed: ${result.error}`);
      process.exit(1);
    }
  }

  else {
    console.error(`❌ Unknown snapshot command: ${command}`);
    printHelp();
    process.exit(1);
  }
}
