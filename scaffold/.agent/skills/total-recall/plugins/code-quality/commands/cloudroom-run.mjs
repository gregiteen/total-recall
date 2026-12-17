/** Source-bound isolated gate execution on the self-hosted Cloudroom node. */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import snapshot, { resolveTarget } from './snapshot.mjs';
import { hostRoot } from '../core/host.mjs';
import { stateDir } from '../core/state.mjs';
import { normalizeTier } from '../core/tier.mjs';
import { trJson } from '../core/fleet-io.mjs';
import { currentCommit } from './commit-source.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const q = value => "'" + String(value).replaceAll("'", "'\\''") + "'";
const nodePattern = /^[a-zA-Z0-9][a-zA-Z0-9.-]{0,127}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const namePattern = /^cq-[a-f0-9-]{36}$/;
const configRel = '.agent/skills/code-quality/config.json';

export function parseCloudroomRun(args) {
  const result = { tier: 'fast', includePaths: [], excludePaths: [] };
  const flags = new Set();
  for (let i=0; i<args.length; i++) {
    const flag=args[i];
    if(flag==='--json') continue;
    if(flag==='--committed'){
      if(result.committed)throw new Error('Duplicate committed qualification option');
      result.committed=true;continue;
    }
    const keys = {'--tier':'tier','--repo':'repo','--backend':'backend','--node':'node','--image':'image',
      '--include-path':'includePaths','--exclude-path':'excludePaths'};
    const key = Object.hasOwn(keys, flag) ? keys[flag] : null;
    const value = args[++i];
    if(!key || !value || value.startsWith('--')) throw new Error('Invalid Cloudroom run option: '+flag);
    if(Array.isArray(result[key])) result[key].push(value);
    else { if(flags.has(flag)) throw new Error('Duplicate option '+flag); flags.add(flag); result[key]=value; }
  }
  result.tier=normalizeTier(result.tier);
  if(result.backend!=='cloudroom'||!result.tier||!nodePattern.test(result.node||'')||
    !/^sha256:[a-f0-9]{64}$/.test(result.image||'')||!result.includePaths.length)
    throw new Error('Cloudroom requires --node, exact --image sha256:<digest>, and explicit --include-path scope.');
  if(result.committed&&(result.tier!=='full'||result.excludePaths.length))
    throw new Error('Committed qualification requires full tier and no source exclusions');
  return result;
}

/** Resolve an explicit repository policy without implicit fallback or overrides. */
export function savedCloudroomArgs(args, { readConfig = root => {
  const file = path.join(stateDir(root), 'config.json');
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
} } = {}) {
  if (args.includes('--backend')) return null;
  const seen = new Set();
  let root = process.cwd();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === '--json' || flag === '--committed') continue;
    if (!['--repo','--tier'].includes(flag) || seen.has(flag) ||
        !args[i+1] || args[i+1].startsWith('--')) return null;
    seen.add(flag);
    const value = args[++i];
    if (flag === '--repo') root = path.resolve(value);
    if (flag === '--tier' && !normalizeTier(value)) return null;
  }
  const config = readConfig(root);
  if (!config || !Object.hasOwn(config, 'cloudroom')) return null;
  const policy = config.cloudroom;
  if (!policy || typeof policy !== 'object' || Array.isArray(policy) ||
      Object.keys(policy).some(k => !['node','image','includePaths','excludePaths'].includes(k)) ||
      typeof policy.node !== 'string' || typeof policy.image !== 'string' ||
      !Array.isArray(policy.includePaths) || !policy.includePaths.length ||
      (policy.excludePaths !== undefined && !Array.isArray(policy.excludePaths)) ||
      [...policy.includePaths, ...(policy.excludePaths || [])].some(p => typeof p !== 'string' || !p || p.startsWith('--')))
    throw new Error('Invalid saved Cloudroom policy; refusing local fallback');
  const resolved = [...args,'--backend','cloudroom','--node',policy.node,'--image',policy.image,
    ...policy.includePaths.flatMap(p=>['--include-path',p]),
    ...(policy.excludePaths || []).flatMap(p=>['--exclude-path',p])];
  parseCloudroomRun(resolved);
  return resolved;
}

/** Admission waits inside the existing isolated backend, not the local checker.
 * Release partial claims before waiting; preserve resource bounds and cleanup.
 * The wait fits the existing Mesh transport budget alongside the worker run.
 */
export function cloudroomAdmission(exclusive=false){
  return [
    'admitted=0',
    'admission_deadline=$((SECONDS + 45))',
    'while :; do',
    ...(exclusive?[
      '  exec 8>"$HOME/.cache/code-quality-cloudroom/slot-1.lock"',
      '  exec 9>"$HOME/.cache/code-quality-cloudroom/slot-2.lock"',
      '  if flock -n 8; then',
      '    if flock -n 9; then admitted=1; break; fi',
      '    flock -u 8',
      '  fi',
      '  exec 8>&- 9>&-'
    ]:[
      '  for slot in 1 2; do',
      '    exec 9>"$HOME/.cache/code-quality-cloudroom/slot-$slot.lock"',
      '    if flock -n 9; then admitted=1; break; fi',
      '    exec 9>&-',
      '  done',
      '  if [ "$admitted" = 1 ]; then break; fi'
    ]),
    '  if [ "$SECONDS" -ge "$admission_deadline" ]; then break; fi',
    '  sleep 1',
    'done',
    'if [ "$admitted" != 1 ]; then echo "Cloudroom capacity unavailable after admission wait" >&2; exit 3; fi'
  ];
}
/** The operator's Mesh host owns Docker, not the Cloudroom agent account. No host brain or Docker socket is mounted. */
export function remoteCommand({name,digest,image,tier,node,configDigest,dependencyInputs=null,commit=null}) {
  if(!namePattern.test(name)||!digestPattern.test(digest)||!digestPattern.test(configDigest)||
    !/^sha256:[a-f0-9]{64}$/.test(image)||!['fast','full'].includes(tier)||!nodePattern.test(node))
    throw new Error('Invalid isolated worker identity');
  if (dependencyInputs && ![dependencyInputs.lockDigest,dependencyInputs.packageDigest].every(v=>digestPattern.test(v||'')))
    throw new Error('Invalid prepared dependency identity');
  if(commit&&(!/^[a-f0-9]{40}$/.test(commit.revision)||!/^[a-f0-9]{40}$/.test(commit.tree)||tier!=='full'))
    throw new Error('Invalid committed worker identity');
  const memory=dependencyInputs?'1536m':'768m';
  const scratch=dependencyInputs?'1024m':'384m';
  const script = [
    'set -euo pipefail',
    'umask 077',
    'name='+q(name),
    'src="$HOME/tr-checks/$name"',
    'test -d "$src" && test ! -L "$src"',
    'cleanup() { rc=$?; trap - EXIT; docker rm -f "$name" >/dev/null 2>&1 || true; rm -rf -- "$src" || rc=2; if docker container inspect "$name" >/dev/null 2>&1 || [ -e "$src" ]; then rc=2; fi; exit "$rc"; }',
    'trap cleanup EXIT',
    'test "$(sha256sum "$src/source.sha256" | cut -d" " -f1)" = '+q(digest),
    '(cd "$src" && sha256sum -c --quiet source.sha256)',
    'test "$(sha256sum "$src/'+configRel+'" | cut -d" " -f1)" = '+q(configDigest),
    'mkdir -p "$HOME/.cache/code-quality-cloudroom"',
    ...cloudroomAdmission(Boolean(dependencyInputs)),
    'test "$(awk \'/MemAvailable:/ {print $2}\' /proc/meminfo)" -ge '+(dependencyInputs?'3145728':'1572864')+' || { echo "Cloudroom memory reserve unavailable" >&2; exit 3; }',
    'test "$(df -Pk "$HOME" | awk \'NR==2 {print $4}\')" -ge 4194304 || { echo "Cloudroom disk reserve unavailable" >&2; exit 3; }',
    'runtime="$(dirname "$(dirname "$(readlink -f "$(command -v total-recall)")")")"',
    'test -f "$runtime/package.json"',
    'runner="$runtime/scaffold/.agent/skills/total-recall/plugins/code-quality/core/check.mjs"',
    'test -f "$runner"',
    'runner_sha="$(sha256sum "$runner" | cut -d" " -f1)"',
    'runtime_version="$(node -p "require(\'$runtime/package.json\').version")"',
    'export CQ_RUNNER_SHA="$runner_sha"',
    'export CQ_RUNTIME_VERSION="$runtime_version"',
    'docker image inspect '+q(image)+' >/dev/null || { echo "Pinned Cloudroom image is unavailable" >&2; exit 2; }',
    ...(dependencyInputs ? [
      'test "$(docker image inspect '+q(image)+' --format \'{{index .Config.Labels "io.total-recall.cq.lock"}}\')" = '+q(dependencyInputs.lockDigest)+' || { echo "Prepared Cloudroom image lockfile digest mismatch; reprepare from current inputs" >&2; exit 2; }',
      'test "$(docker image inspect '+q(image)+' --format \'{{index .Config.Labels "io.total-recall.cq.package"}}\')" = '+q(dependencyInputs.packageDigest)+' || { echo "Prepared Cloudroom image manifest digest mismatch; reprepare from current inputs" >&2; exit 2; }'
    ] : []),
    'worker='+q([
      'set -eu',
      'mkdir /work/source /work/home /work/bin',
      ...(commit?[
        'mkdir /work/input',
        'cd /work/input',
        'tar -xf -',
        'test "$(sha256sum source.sha256 | cut -d" " -f1)" = '+q(digest),
        'sha256sum -c --quiet source.sha256',
        'export HOME=/work/home GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_NO_REPLACE_OBJECTS=1',
        'git init --quiet --object-format=sha1 /work/source',
        'cd /work/source',
        'git index-pack --stdin </work/input/commit.pack >&2',
        'printf "%s\\n" '+q(commit.revision)+' > .git/shallow',
        'git -c core.hooksPath=/dev/null -c core.autocrlf=false checkout --detach --quiet '+q(commit.revision),
        'test "$(git rev-parse HEAD)" = '+q(commit.revision),
        'test "$(git rev-parse HEAD^{tree})" = '+q(commit.tree),
        'git fsck --full --no-reflogs >&2',
        'test -z "$(git status --porcelain=v1 --untracked-files=all)"',
        'test "$(sha256sum '+configRel+' | cut -d" " -f1)" = '+q(configDigest)
      ]:[
        'cd /work/source',
        'tar -xf -',
        'test "$(sha256sum source.sha256 | cut -d" " -f1)" = '+q(digest),
        'sha256sum -c --quiet source.sha256'
      ]),
      ...(dependencyInputs ? [
        'test "$(sha256sum package-lock.json | cut -d" " -f1)" = '+q(dependencyInputs.lockDigest),
        'test "$(sha256sum package.json | cut -d" " -f1)" = '+q(dependencyInputs.packageDigest),
        'test "$(sha256sum /home/node/cq-deps/package-lock.json | cut -d" " -f1)" = '+q(dependencyInputs.lockDigest),
        'test "$(sha256sum /home/node/cq-deps/package.json | cut -d" " -f1)" = '+q(dependencyInputs.packageDigest),
        'test "$(du -sm /home/node/cq-deps/node_modules | cut -f1)" -le 650',
        'cp -a /home/node/cq-deps/node_modules ./node_modules',
        'export npm_config_offline=true'
      ] : ['test ! -f package-lock.json && test ! -f npm-shrinkwrap.json && test ! -f pnpm-lock.yaml && test ! -f yarn.lock && test ! -f bun.lock && test ! -f bun.lockb']),
      'ln -s /opt/tr/bin/total-recall.mjs /work/bin/total-recall',
      'export PATH=/work/bin:/opt/tr/node_modules/.bin:$PATH HOME=/work/home TR_PACKAGE_ROOT=/opt/tr',
      'export TR_CODE_QUALITY_STATE=/work/source/'+path.posix.dirname(configRel),
      'export TR_CODE_QUALITY_EXECUTION=cloudroom',
      "start=\"$(node -p 'Date.now()')\"",
      'set +e',
      'node /opt/tr/scaffold/.agent/skills/total-recall/plugins/code-quality/core/check.mjs --tier '+tier+' --repo /work/source >&2',
      'rc=$?',
      'set -e',
      "finish=\"$(node -p 'Date.now()')\"",
      ...(commit?[
        'unchanged=false; test "$(git rev-parse HEAD)" = '+q(commit.revision)+' && test "$(git rev-parse HEAD^{tree})" = '+q(commit.tree)+' && test -z "$(git status --porcelain=v1 --untracked-files=all)" && (cd /work/input && test "$(sha256sum source.sha256 | cut -d" " -f1)" = '+q(digest)+' && sha256sum -c --quiet source.sha256) && unchanged=true'
      ]:['unchanged=false; test "$(sha256sum source.sha256 | cut -d" " -f1)" = '+q(digest)+' && sha256sum -c --quiet source.sha256 >&2 && unchanged=true']),
      'node -e '+q("const fs=require('node:fs');const [rc,start,finish,unchanged]=process.argv.slice(1);let report=null,rawReport=null;try{report=JSON.parse(fs.readFileSync(process.env.TR_CODE_QUALITY_STATE+'/reports/latest.json'));const raw=fs.readFileSync(process.env.TR_CODE_QUALITY_STATE+'/reports/latest.txt','utf8');rawReport=raw.length>262144?raw.slice(0,131072)+'\\n[output middle omitted]\\n'+raw.slice(-131072):raw}catch{};console.log(JSON.stringify({exitCode:Number(rc),startedMs:Number(start),finishedMs:Number(finish),sourceUnchanged:unchanged==='true',runnerDigest:process.env.CQ_RUNNER_SHA,runtimeVersion:process.env.CQ_RUNTIME_VERSION,report,rawReport}));")+' "$rc" "$start" "$finish" "$unchanged"',
      'exit "$rc"'
    ].join('\n')),
    'tar -C "$src" -cf - . | timeout --kill-after=10 520 docker run -i --rm --name "$name" --hostname '+q(node)+' --pull never --network none --memory '+memory+' --memory-swap '+memory+' --cpus .75 --pids-limit 128 --cap-drop ALL --security-opt no-new-privileges --read-only --user 1000:1000 --tmpfs /work:rw,nosuid,nodev,size='+scratch+',uid=1000,gid=1000,mode=0700 --tmpfs /tmp:rw,exec,nosuid,nodev,size=128m,uid=1000,gid=1000,mode=1777 --env CQ_RUNNER_SHA --env CQ_RUNTIME_VERSION \\',
    ...['src','bin','scaffold','node_modules','package.json','metadata.plugin.schema.json','templates'].map(p=>'  --mount "type=bind,src=$runtime/'+p+',dst=/opt/tr/'+p+',readonly" \\'),
    '  '+q(image)+' sh -c "$worker"'
  ].join('\n');
  return 'bash -c '+q(script);
}

export function verifyWorker({receipt, exitCode, expectedChecks, configDigest,tier}) {
  const report=receipt?.report;
  const checks=report?.checks;
  const ran=report?.ranChecks;
  const fullCoverage=Array.isArray(ran)&&ran.length===expectedChecks.length&&new Set(ran).size===ran.length&&
    expectedChecks.every(id=>ran.includes(id))&&Array.isArray(checks)&&checks.length===expectedChecks.length&&
    expectedChecks.every(id=>checks.filter(c=>c.id===id).length===1);
  const valid=receipt?.exitCode===exitCode && Number.isInteger(exitCode)&&
    Number.isFinite(receipt.startedMs)&&Number.isFinite(receipt.finishedMs)&&receipt.finishedMs>=receipt.startedMs&&
    digestPattern.test(receipt.runnerDigest||'')&&typeof receipt.runtimeVersion==='string'&&
    report?.schema===3&&report.configDigest===configDigest&&report.tier===tier&&fullCoverage&&receipt.sourceUnchanged===true;
  const ok=valid&&exitCode===0&&report.infrastructureFailure===false&&checks.every(c=>c.ok===true&&c.exitCode===0);
  return {ok,valid,exitCode:ok?0:valid&&exitCode!==0?exitCode:2,fullCoverage};
}

export async function verifyCloudroomNode(node) {
  const access=resolveTarget(['--node',node]);
  const {loadPluginModule}=await import(pathToFileURL(path.join(hostRoot(),'src/core/plugin-runtime.mjs')).href);
  const {createHostClient}=await loadPluginModule('cloudroom','host-client',{activeRequired:true});
  const client=await createHostClient();
  if(new URL(client.baseUrl).hostname!==access.host) throw new Error('Selected Mesh node does not host the authenticated Cloudroom Core');
  const ready=await client.getReady();
  if(ready?.ready!==true) throw new Error('Cloudroom Core readiness not verified');
}

export function dependencyInputsFor(root,includePaths,excludePaths) {
  const supported=['package-lock.json','npm-shrinkwrap.json','pnpm-lock.yaml','yarn.lock','bun.lock','bun.lockb'];
  const present=supported.filter(p=>fs.existsSync(path.join(root,p)));
  if(!present.length)return null;
  if(present.length!==1||present[0]!=='package-lock.json')
    throw new Error('This isolated backend needs a separately qualified toolchain for the selected lockfile');
  for(const file of ['package.json','package-lock.json']){
    if(!includePaths.includes(file)||excludePaths.includes(file))
      throw new Error('Locked dependency inputs must be explicitly included: '+file);
  }
  return {packageDigest:hash(fs.readFileSync(path.join(root,'package.json'))),lockDigest:hash(fs.readFileSync(path.join(root,'package-lock.json')))};
}

export async function runCloudroom(args,{verifyNode=verifyCloudroomNode,transfer=snapshot,mesh=trJson}={}) {
  const options=parseCloudroomRun(args);
  const root=fs.realpathSync(options.repo||process.cwd());
  const state=stateDir(root);
  if(state!==path.join(root,path.dirname(configRel)))throw new Error('Cloudroom execution requires repository-owned gate state');
  const bytes=fs.readFileSync(path.join(state,'config.json'));
  const config=JSON.parse(bytes);
  const configDigest=hash(bytes);
  const dependencyInputs=dependencyInputsFor(root,options.includePaths,options.excludePaths);
  const revision=options.committed?currentCommit(root):null;
  const sanctioned=process.env.TR_CODE_QUALITY_NODE||config.remoteNode;
  if(sanctioned&&sanctioned!==options.node)throw new Error('Cloudroom node does not match sanctioned test node');
  const selected=(config.checks||[]).filter(c=>options.tier==='full'||normalizeTier(c.tier||'fast')==='fast');
  if(!selected.length||new Set(selected.map(c=>c.id)).size!==selected.length)throw new Error('Invalid or empty gate selection');
  await verifyNode(options.node);
  const name='cq-'+randomUUID();
  const includePaths=[...new Set([...options.includePaths,configRel])];
  const snapshotArgs=['--node',options.node,'--name',name,'--source-only','--omit-env',...(revision?['--committed']:[]),
    ...includePaths.flatMap(p=>['--include-path',p]),...options.excludePaths.flatMap(p=>['--exclude-path',p])];
  const preview=transfer([...snapshotArgs,'--dry-run'],{root});
  if(preview.bytes>200*1024*1024||preview.warnings?.length)throw new Error('Cloudroom source scope exceeds isolated worker capacity or has unresolved links');
  const source=transfer(snapshotArgs,{root});
  if(!source.verified||source.name!==name||!digestPattern.test(source.manifestSha256||''))throw new Error('Source transfer not verified');
  const commit=revision?{revision:source.revision,tree:source.tree}:null;
  if(commit&&(source.committed!==true||source.revision!==revision||source.tree!==preview.tree||
      source.configDigest!==configDigest||source.excludedScope!==0))throw new Error('Committed snapshot identity not verified');
  const response=await mesh(['mesh','exec',options.node,'--timeout','590','--json',remoteCommand({
    name,digest:source.manifestSha256,image:options.image,tier:options.tier,node:options.node,configDigest,dependencyInputs,commit
  })],{timeout:610000});
  const outer=response.data;
  let receipt=null;
  try{receipt=JSON.parse(outer?.stdout||'');}catch{}
  const verified=verifyWorker({receipt,exitCode:response.failure==='timeout'||response.failure==='unavailable'?null:outer?.exitCode,expectedChecks:selected.map(c=>c.id),configDigest,tier:options.tier});
  let releaseQualified=false;
  if(commit&&verified.ok){
    try{
      releaseQualified=receipt.report.gitHead===revision&&receipt.report.cleanSource===true&&
        Array.isArray(receipt.report.skippedChecks)&&receipt.report.skippedChecks.length===0&&
        currentCommit(root)===revision&&hash(fs.readFileSync(path.join(state,'config.json')))===configDigest;
    }catch{}
    if(!releaseQualified){verified.ok=false;verified.exitCode=2;}
  }
  const evidence={schema:1,runId:name,backend:'cloudroom-self-hosted-container',node:options.node,image:options.image,
    repoRoot:root,tier:options.tier,scope:includePaths,excludedScope:source.excludedScope,snapshotSha256:source.manifestSha256,
    configDigest,dependencyInputs,commit,sourceSnapshotOnly:!commit,releaseQualified,expectedChecks:selected.map(c=>c.id),
    ...verified,worker:receipt,transportExit:response.exitCode,diagnostics:String(outer?.stderr||response.failure||'').slice(-16000)};
  const reports=path.join(state,'reports');
  fs.mkdirSync(reports,{recursive:true});
  if (typeof receipt?.rawReport === 'string') {
    fs.writeFileSync(path.join(reports,name+'.txt'),receipt.rawReport,{flag:'wx',mode:0o600});
    delete receipt.rawReport;
  }
  fs.writeFileSync(path.join(reports,name+'.json'),JSON.stringify(evidence,null,2),{flag:'wx',mode:0o600});
  return evidence;
}
