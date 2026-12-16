#!/usr/bin/env python3
"""Scheduled registry-wide encrypted backup; no live source writes or restores."""
import argparse,datetime,fcntl,json,os,pathlib,re,stat,subprocess,sys,tempfile

def now():return datetime.datetime.now(datetime.timezone.utc).isoformat()
def output(args):return subprocess.run(args,check=True,text=True,capture_output=True,timeout=120).stdout

def registry_roots(inventory):
    if not isinstance(inventory,list) or not inventory:raise RuntimeError('Empty registry refused')
    roots=set()
    for b in inventory:
        if not b.get('exists'):raise RuntimeError('Registered brain missing: '+str(b.get('name')))
        p=pathlib.Path(b['brain_path']).resolve(strict=True)
        if not p.is_dir():raise RuntimeError('Invalid brain root')
        if (p/'memory-vault').is_symlink():raise RuntimeError('Canonical vault link requires explicit resolution')
        roots.add(str(p))
    return roots

def coverage_delta(captured,current):
    return {'added_roots':len(current-captured),'removed_roots':len(captured-current),'coverage_current':captured==current}

def record_atomic(destination,data):
    fd,tmp=tempfile.mkstemp(dir=destination.parent,prefix='.backup-status-')
    try:
        os.fchmod(fd,0o600)
        with os.fdopen(fd,'w') as f:
            json.dump(data,f);f.flush();os.fsync(f.fileno())
        os.replace(tmp,destination)
        directory=os.open(destination.parent,os.O_RDONLY)
        try:os.fsync(directory)
        finally:os.close(directory)
    finally:
        pathlib.Path(tmp).unlink(missing_ok=True)

def record_receipt(state,last_success,data):
    # An attempted or failed run must not destroy evidence of a good backup.
    if data.get('ok') is True:
        record_atomic(last_success,data)
    record_atomic(state,data)

def main():
    parser=argparse.ArgumentParser();parser.add_argument('--base',required=True);parser.add_argument('--branch',required=True);parser.add_argument('--remote',required=True);parser.add_argument('--require-mount');parser.add_argument('--verify-data',action='store_true');a=parser.parse_args()
    if not re.fullmatch(r'[a-z0-9-]+',a.branch):raise ValueError('Invalid backup branch')
    base=pathlib.Path(a.base).resolve(strict=True)
    if a.require_mount and not os.path.ismount(a.require_mount):raise RuntimeError('Required backup volume not mounted')
    repo=base/('github-'+a.branch+'-restic');key=base/'recovery-keys'/(a.branch+'-restic.pass')
    if not key.is_file() or key.is_symlink() or key.stat().st_mode&0o077:raise RuntimeError('Recovery credential unavailable or unsafe permissions')
    state=base/(a.branch+'-backup-status.json')
    last_success=base/(a.branch+'-last-success.json')
    lock_path=base/(a.branch+'-backup.lock')
    lock=os.fdopen(os.open(lock_path,os.O_CREAT|os.O_RDWR|os.O_NOFOLLOW,0o600),'r+')
    opened=os.fstat(lock.fileno());named=os.stat(lock_path,follow_symlinks=False)
    if not stat.S_ISREG(opened.st_mode) or (opened.st_dev,opened.st_ino)!=(named.st_dev,named.st_ino):
        raise RuntimeError('Backup lock identity mismatch')
    try:fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
    except BlockingIOError:raise RuntimeError('Backup already active')
    def record(data):
        record_receipt(state,last_success,data)
    # Preserve a prior successful legacy receipt before the first new attempt.
    if state.is_file() and not last_success.exists():
        previous=json.loads(state.read_text())
        if previous.get('ok') is True:record_atomic(last_success,previous)
    result={'ok':False,'branch':a.branch,'started_at':now()};record(result)
    try:
        info=json.loads(output(['gh','repo','view',a.remote,'--json','nameWithOwner,isPrivate']))
        if info['isPrivate'] is not True or info['nameWithOwner'].lower()!=a.remote.lower():raise RuntimeError('Backup destination is not verified private')
        inventory=json.loads(output(['total-recall','brain','list','--json']))
        roots=registry_roots(inventory)
        result.update(brains=len(inventory),unique_roots=len(roots));record(result)
        manifest=base/(a.branch+'-brain-inventory.json');manifest.write_text(json.dumps(inventory,indent=2));manifest.chmod(0o600)
        paths=base/(a.branch+'-brain-paths.txt');paths.write_text('\n'.join(sorted(roots)+[str(manifest)])+'\n');paths.chmod(0o600)
        restic=['restic','-r',str(repo),'--password-file',str(key)]
        if not (repo/'config').exists():
            repo.mkdir(mode=0o700,exist_ok=True);subprocess.run(restic+['init'],check=True)
        if (repo/'locks').exists() and any((repo/'locks').iterdir()):raise RuntimeError('Restic repository already locked; no overlapping backup')
        exclude=['.git','node_modules','browser-profile','memory-derived','derived','.cache','.snapshots','.backups','logs','.platform-refresh','plugin-releases']
        args=restic+['--pack-size','8','backup','--files-from-verbatim',str(paths),'--tag','total-recall-brains','--tag',a.branch,'--json']
        for name in exclude:args+=['--exclude',name]
        log=base/(a.branch+'-backup-last.jsonl')
        with open(log,'w') as f:subprocess.run(args,stdout=f,check=True)
        summaries=[d for line in log.read_text().splitlines() if (d:=json.loads(line)).get('message_type')=='summary']
        if len(summaries)!=1 or not summaries[0].get('snapshot_id'):raise RuntimeError('No completed snapshot')
        snap=summaries[0]['snapshot_id'];snaps=json.loads(output(restic+['snapshots',snap,'--json']))
        if len(snaps)!=1 or set(snaps[0]['paths'])!=roots|{str(manifest)}:raise RuntimeError('Snapshot registry coverage mismatch')
        subprocess.run(restic+['check']+(['--read-data'] if a.verify_data else []),check=True)
        result.update(snapshot=snap,local_verified=True);record(result)
        subprocess.run([sys.executable,str(pathlib.Path(__file__).with_name('mirror-encrypted-brain-backup.py')),str(repo),a.branch,a.remote,'--lock-fd',str(lock.fileno())],check=True,pass_fds=(lock.fileno(),))
        commit=output(['total-recall','git','-C',str(repo),'rev-parse','HEAD']).strip()
        result.update(github_commit=commit,remote_verified=True);record(result)
        current=registry_roots(json.loads(output(['total-recall','brain','list','--json'])))
        result.update(coverage_delta(roots,current))
        result.update(current_unique_roots=len(current));record(result)
        if not result['coverage_current']:raise RuntimeError('Registry changed during backup; incremental backup required')
        result.update(ok=True,finished_at=now());record(result);print(json.dumps(result),flush=True)
    except Exception as e:
        result.update(ok=False,error=str(e),finished_at=now());record(result);raise
if __name__=='__main__':main()
