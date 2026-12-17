import { collectInventory,owner } from './inventory.mjs';
import { collectMounts } from './mounts.mjs';
import { backupHealth,restoreDrill } from './backup.mjs';
import { cleanupPlan } from './cleanup.mjs';
import { driveBrowse, sharedDrives } from './drive.mjs';
import { driveScan } from './drive-scan.mjs';
import { collectPressure,parseTarget } from './pressure.mjs';
import { collectPlacement } from './placement.mjs';
import { sourceFilePlan } from './source-file.mjs';
import { directoryPlan } from './directory-plan.mjs';
import { observeSourceActivity } from './activity.mjs';
import { copyDrill } from './copy-drill.mjs';
import {crossPoolDrill} from './cross-pool-drill.mjs';
export async function run(argv = []) {
  const args = Array.isArray(argv) ? argv.slice(3) : [];
  const sub = args[0] || 'status';
  if (args.includes('--help') || args.includes('-h') || sub === 'help') {
    console.log('Usage: total-recall storage <status|inventory|mounts|backup-health|restore-drill|cleanup-plan|drive-browse|shared-drives|drive-scan|pressure|placement-plan|source-file-plan|directory-plan|copy-drill|cross-pool-drill> [--json]');
    return;
  }
  if (sub === 'status') {
    console.log(JSON.stringify({plugin:'storage',implemented:['inventory','mounts','backup-health','restore-drill','cleanup-plan','drive-browse','shared-drives','drive-scan','pressure','placement-plan','source-file-plan','directory-plan','copy-drill','cross-pool-drill'],coverage:'partial',backup:false,cleanup:false,restore:false}));
    return;
  }
  if (sub === 'inventory') {
    console.log(JSON.stringify(await collectInventory(),null,2));
    return;
  }
  if(sub==='mounts'){
    console.log(JSON.stringify(await collectMounts(owner),null,2));
    return;
  }
  if(sub==='backup-health'){
    console.log(JSON.stringify(await backupHealth(owner),null,2));
    return;
  }
  if(sub==='restore-drill'){
    console.log(JSON.stringify(await restoreDrill(),null,2));
    return;
  }
  if(sub==='pressure'){
    try {
      const flags=args.slice(1).filter(a=>a!=='--json');
      if(flags.length!==0&&(flags.length!==2||flags[0]!=='--target'))throw Error('Invalid flags');
      const targetBytes=parseTarget(flags[1]);
      console.log(JSON.stringify(await collectPressure(undefined,undefined,{targetBytes}),null,2));
    }catch{console.error('Usage: total-recall storage pressure [--target 40GB|40GiB] [--json]');process.exitCode=2;}
    return;
  }
  if(sub==='cross-pool-drill'){
    const flags=args.slice(1).filter(a=>a!=='--json');
    if(flags.length!==2||flags[0]!=='--destination'||flags[1].startsWith('--')){console.error('Usage: total-recall storage cross-pool-drill --destination /designated/fixture-parent [--json]');process.exitCode=2;return;}
    try{console.log(JSON.stringify(await crossPoolDrill(flags[1]),null,2));}
    catch(e){console.error('Cross-pool fixture drill failed: '+e.message);process.exitCode=1;}
    return;
  }
  if(sub==='copy-drill'){
    if(args.slice(1).some(a=>a!=='--json')){console.error('Usage: total-recall storage copy-drill [--json]');process.exitCode=2;return;}
    try{console.log(JSON.stringify(await copyDrill(),null,2));}
    catch{console.error('Isolated copy drill failed');process.exitCode=1;}
    return;
  }
  if(sub==='directory-plan'){
    try{
      const options={},seen=new Set();
      for(let i=1;i<args.length;i++){
        if(args[i]==='--json')continue;
        const key=({'--directory':'directory','--max-entries':'maxEntries','--reserve':'reserveBytes'})[args[i]];
        if(!key||seen.has(key)||i+1>=args.length||args[i+1].startsWith('--'))throw Error('Invalid flags');
        seen.add(key);const value=args[++i];
        options[key]=key==='directory'?value:key==='maxEntries'?(/^\d+$/.test(value)?Number(value):NaN):['0GB','0GiB'].includes(value)?0:parseTarget(value);
      }
      if(!seen.has('directory'))throw Error('Directory required');
      console.log(JSON.stringify(await directoryPlan(options,{activity:observeSourceActivity}),null,2));
    }catch{console.error('Usage: total-recall storage directory-plan --directory /absolute/path [--max-entries 2000] [--reserve 5GiB] [--json]');process.exitCode=2;}
    return;
  }
  if(sub==='source-file-plan'){
    try{
      const options={},seen=new Set();
      for(let i=1;i<args.length;i++){
        if(args[i]==='--json')continue;
        const key=({'--file':'file','--reserve':'reserveBytes'})[args[i]];
        if(!key||seen.has(key)||i+1>=args.length||args[i+1].startsWith('--'))throw Error('Invalid flags');
        seen.add(key);const value=args[++i];options[key]=key==='file'?value:['0GB','0GiB'].includes(value)?0:parseTarget(value);
      }
      if(!seen.has('file'))throw Error('File required');
      console.log(JSON.stringify(await sourceFilePlan(options,{activity:observeSourceActivity}),null,2));
    }catch{console.error('Usage: total-recall storage source-file-plan --file /absolute/path [--reserve 5GiB] [--json]');process.exitCode=2;}
    return;
  }
  if(sub==='placement-plan'){
    try {
      const options={reserveBytes:0},seen=new Set();
      for(let i=1;i<args.length;i++){
        if(args[i]==='--json')continue;
        const key=({'--size':'sizeBytes','--reserve':'reserveBytes','--source-mount':'sourceMount'})[args[i]];
        if(!key||seen.has(key)||i+1>=args.length||args[i+1].startsWith('--'))throw Error('Invalid flags');
        seen.add(key);const value=args[++i];
        options[key]=key==='sourceMount'?value:key==='reserveBytes'&&['0GB','0GiB'].includes(value)?0:parseTarget(value);
      }
      if(!seen.has('sizeBytes'))throw Error('Size required');
      console.log(JSON.stringify(await collectPlacement(options),null,2));
    }catch{console.error('Usage: total-recall storage placement-plan --size 10GB [--reserve 5GB] [--source-mount /] [--json]');process.exitCode=2;}
    return;
  }
  if(sub==='cleanup-plan'){
    console.log(JSON.stringify(await cleanupPlan(owner),null,2));
    return;
  }
  if(sub==='drive-browse'||sub==='shared-drives'||sub==='drive-scan'){
    try {
      const options={};
      for(let i=1;i<args.length;i++){
        if(args[i]==='--json')continue;
        const key=({'--account':'account',...(sub==='drive-scan'?{'--max-pages':'maxPages','--folder-id':'folderId','--drive-id':'driveId'}:{'--limit':'limit','--page-token':'pageToken',...(sub==='drive-browse'?{'--folder-id':'folderId','--drive-id':'driveId'}:{})})})[args[i]];
        if(!key||Object.hasOwn(options,key)||i+1>=args.length||args[i+1].startsWith('--'))throw Error('Invalid browse arguments');
        const value=args[++i];
        options[key]=['limit','maxPages'].includes(key)?(/^\d+$/.test(value)?Number(value):NaN):value;
      }
      console.log(JSON.stringify(await (sub==='drive-scan'?driveScan:sub==='drive-browse'?driveBrowse:sharedDrives)(options),null,2));
    } catch {console.error('Drive browse failed: check account, scope, limit and owner availability');process.exitCode=1;}
    return;
  }
  console.error('Storage: unknown subcommand');
  process.exitCode = 2;
}
export default run;
