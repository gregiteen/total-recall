/** Build an offline dependency image from a reviewed public npm lockfile. */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import snapshot from './snapshot.mjs';
import { verifyCloudroomNode, cloudroomAdmission } from './cloudroom-run.mjs';
import { trJson } from '../core/fleet-io.mjs';

const hash = data => createHash('sha256').update(data).digest('hex');
const digest = /^[a-f0-9]{64}$/;
const imageId = /^sha256:[a-f0-9]{64}$/;
const nodeId = /^[A-Za-z0-9][A-Za-z0-9.-]{0,127}$/;
const q = value => "'" + String(value).replaceAll("'", "'\\''") + "'";

export function reviewNpmLock(packageBytes, lockBytes) {
  const pkg=JSON.parse(packageBytes), lock=JSON.parse(lockBytes);
  if (pkg.workspaces || ![2,3].includes(lock.lockfileVersion) ||
      !lock.packages || !lock.packages[''] ||
      (pkg.packageManager && !/^npm@\d+\.\d+\.\d+$/.test(pkg.packageManager)))
    throw new Error('Only standalone public npm lockfiles are supported');
  for (const [name,entry] of Object.entries(lock.packages)) {
    if (!name) continue;
    if (!name.startsWith('node_modules/') || entry.link ||
        typeof entry.resolved !== 'string' ||
        !/^https:\/\/registry\.npmjs\.org\/[A-Za-z0-9@%._/+~-]+\.tgz$/.test(entry.resolved) ||
        !/^sha(?:256|384|512)-[A-Za-z0-9+/=]+$/.test(entry.integrity || ''))
      throw new Error('Nonpublic, linked or unverified npm dependency: '+name);
  }
  return {packageDigest:hash(packageBytes),lockDigest:hash(lockBytes),count:Object.keys(lock.packages).length-1};
}

export function prepCommand({name,baseImage,snapshotDigest,packageDigest,lockDigest,count}) {
  if (!/^cq-prep-[a-f0-9-]{36}$/.test(name) || !imageId.test(baseImage) ||
      ![snapshotDigest,packageDigest,lockDigest].every(v=>digest.test(v))||!Number.isSafeInteger(count)||count<0)
    throw new Error('Invalid dependency preparation identity');
  const install = [
    'set -eu',
    'mkdir -p /home/node/cq-deps',
    'cd /home/node/cq-deps',
    'tar -xf -',
    'test "$(sha256sum package.json | cut -d" " -f1)" = '+q(packageDigest),
    'test "$(sha256sum package-lock.json | cut -d" " -f1)" = '+q(lockDigest),
    'npm ci --ignore-scripts --no-audit --no-fund --include=dev --registry=https://registry.npmjs.org/ >&2',
    'test "$(sha256sum package-lock.json | cut -d" " -f1)" = '+q(lockDigest),
    'test "$(sha256sum package.json | cut -d" " -f1)" = '+q(packageDigest),
    'npm cache clean --force >&2',
    'rm -rf /home/node/.npm/_logs',
    // npm legitimately creates no tree for an exact zero-entry lock. The
    // worker copy contract still requires an empty directory in this case.
    ...(count===0?['mkdir -p node_modules']:[]),
    'test -d node_modules && test ! -L node_modules',
    'du -sm node_modules | cut -f1 > size-mib'
  ].join('\n');
  const script=[
    'set -euo pipefail','umask 077','name='+q(name),'src="$HOME/tr-checks/$name"',
    'test -d "$src" && test ! -L "$src"',
    'cleanup() { docker rm -f "$name" >/dev/null 2>&1 || true; rm -rf -- "$src"; }',
    'trap cleanup EXIT',
    'test "$(sha256sum "$src/source.sha256" | cut -d" " -f1)" = '+q(snapshotDigest),
    '(cd "$src" && sha256sum -c --quiet source.sha256)',
    'mkdir -p "$HOME/.cache/code-quality-cloudroom"',
    ...cloudroomAdmission(true),
    'test "$(awk \'/MemAvailable:/ {print $2}\' /proc/meminfo)" -ge 2621440',
    'test "$(df -Pk "$HOME" | awk \'NR==2 {print $4}\')" -ge 8388608',
    'docker image inspect '+q(baseImage)+' >/dev/null',
    'tar -C "$src" -cf - package.json package-lock.json | timeout --kill-after=10 480 docker run -i --name "$name" --pull never --network bridge --memory 1024m --memory-swap 1024m --cpus 1 --pids-limit 128 --cap-drop ALL --security-opt no-new-privileges --user 1000:1000 -e HOME=/home/node -e NPM_CONFIG_USERCONFIG=/home/node/cq-user.npmrc -e NPM_CONFIG_GLOBALCONFIG=/home/node/cq-global.npmrc '+q(baseImage)+' sh -c '+q(install)+' >&2',
    'image=$(docker commit --change '+q('LABEL io.total-recall.cq.lock='+lockDigest+' io.total-recall.cq.package='+packageDigest+' io.total-recall.cq.base='+baseImage)+' "$name" '+q('tr-code-quality/prepared:'+packageDigest.slice(0,16)+'-'+lockDigest.slice(0,16)+'-'+baseImage.slice(7,23))+')',
    'test "$(docker image inspect "$image" --format "{{.Id}}")" = "$image"',
    'printf \'{"image":"%s","lockDigest":"%s","packageDigest":"%s"}\\n\' "$image" '+q(lockDigest)+' '+q(packageDigest)
  ].join('\n');
  return 'bash -c '+q(script);
}

export async function prepareCloudroom(args,{verifyNode=verifyCloudroomNode,transfer=snapshot,mesh=trJson}={}) {
  const options={};
  for(let i=0;i<args.length;i++){
    const flag=args[i];
    if(flag==='--json')continue;
    if(!['--node','--image','--repo'].includes(flag)||Object.hasOwn(options,flag)||!args[i+1]||args[i+1].startsWith('--'))
      throw new Error('Use cloudroom-prepare --node <mesh-node> --image sha256:<base-image> [--repo <path>] [--json]');
    options[flag]=args[++i];
  }
  const node=options['--node'], baseImage=options['--image'];
  if(!nodeId.test(node||'')||!imageId.test(baseImage||''))throw new Error('Explicit node and pinned base image required');
  const root=fs.realpathSync(options['--repo']||process.cwd());
  if(fs.existsSync(path.join(root,'npm-shrinkwrap.json')))throw new Error('Use reviewed package-lock.json only');
  const reviewed=reviewNpmLock(fs.readFileSync(path.join(root,'package.json')),fs.readFileSync(path.join(root,'package-lock.json')));
  await verifyNode(node);
  const name='cq-prep-'+randomUUID();
  const source=transfer(['--node',node,'--name',name,'--source-only','--omit-env','--include-path','package.json','--include-path','package-lock.json'],{root});
  if(!source.verified||source.name!==name||!digest.test(source.manifestSha256||''))throw new Error('Dependency input transfer not verified');
  const result=await mesh(['mesh','exec',node,'--timeout','550','--json',prepCommand({name,baseImage,snapshotDigest:source.manifestSha256,...reviewed})],{timeout:570000});
  let output=null;
  try{output=JSON.parse(result.data?.stdout||'')}catch{}
  const ok=result.exitCode===0&&result.data?.exitCode===0&&imageId.test(output?.image||'')&&output?.lockDigest===reviewed.lockDigest&&output?.packageDigest===reviewed.packageDigest;
  return {ok,node,baseImage,...reviewed,image:ok?output.image:null,sourceDigest:source.manifestSha256,diagnostics:String(result.data?.stderr||'').slice(-16000)};
}
