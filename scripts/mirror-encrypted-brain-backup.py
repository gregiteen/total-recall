#!/usr/bin/env python3
"""Mirror only authenticated restic repository objects to a verified private GitHub branch.
Never includes recovery passwords, never forces or deletes history, never runs on live brains.
Run only after a successful restic backup and check with no concurrent repository writers.
"""
import argparse,fcntl,json,os,pathlib,re,stat,subprocess,sys

def run(args,cwd=None):
    p=subprocess.run(args,cwd=cwd,check=True,capture_output=True,text=True,timeout=600)
    return p.stdout.strip()

MAX_BATCH_BYTES=24*1024*1024

def acquire_lock(lock_path, inherited_fd=None):
    owned=inherited_fd is None
    fd=os.open(lock_path,os.O_CREAT|os.O_RDWR|os.O_NOFOLLOW,0o600) if owned else inherited_fd
    try:
        opened=os.fstat(fd)
        named=os.stat(lock_path,follow_symlinks=False)
        if not stat.S_ISREG(opened.st_mode) or (opened.st_dev,opened.st_ino)!=(named.st_dev,named.st_ino):
            raise RuntimeError('Backup lock identity mismatch')
        fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
        return fd
    except BaseException:
        if owned:os.close(fd)
        raise

def mirror(repo,branch,slug,max_batches=None,lock_fd=None):
    if max_batches is not None and max_batches < 1:raise ValueError('Batch limit must be positive')
    root=pathlib.Path(repo).resolve(strict=True)
    if not re.fullmatch(r'[a-z0-9-]+',branch) or not re.fullmatch(r'[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+',slug):raise ValueError('Invalid branch or repo')
    fd=acquire_lock(root.parent/(branch+'-backup.lock'),lock_fd)
    try:return mirror_locked(root,branch,slug,max_batches)
    finally:
        if lock_fd is None:os.close(fd)

def mirror_locked(root,branch,slug,max_batches=None):
    info=json.loads(run(['gh','repo','view',slug,'--json','nameWithOwner,isPrivate']))
    if not info['isPrivate'] or info['nameWithOwner'].lower()!=slug.lower():raise ValueError('Destination is not verified private')
    if not (root/'config').is_file() or not (root/'snapshots').is_dir() or not any((root/'snapshots').iterdir()):raise ValueError('No completed encrypted repository snapshot')
    if (root/'locks').exists() and any((root/'locks').iterdir()):raise ValueError('Active repository lock')
    remote='https://github.com/'+slug+'.git'
    def git(*args):return run(['total-recall','git','-C',str(root),*args])
    if not (root/'.git').exists():git('init','-b',branch);git('remote','add','origin',remote)
    if git('remote','get-url','origin')!=remote or git('branch','--show-current')!=branch:raise ValueError('Backup Git identity mismatch')
    remote_head=git('ls-remote','origin','refs/heads/'+branch)
    try:head=git('rev-parse','HEAD')
    except subprocess.CalledProcessError:head=None
    previous=remote_head.split()[0] if remote_head else None
    if previous and not head:raise ValueError('Remote exists but local backup history is missing')
    if previous and previous!=head:
        # Resume an interrupted non-force push only if the remote is an ancestor.
        git('merge-base','--is-ancestor',previous,head)
    # Restic content-addressed objects and encrypted configuration only. Pack and
    # index files are immutable; refuse symlinks and unrelated files.
    allowed=[]
    for rel in ['config','keys','data','index','snapshots']:
        p=root/rel
        if p.is_symlink() or not p.exists():raise ValueError('Missing or unsafe restic component: '+rel)
        if p.is_file():allowed.append(p)
        else:
            for directory,dirs,files in os.walk(p,followlinks=False):
                if any((pathlib.Path(directory)/d).is_symlink() for d in dirs):raise ValueError('Unsafe directory link')
                for name in files:
                    f=pathlib.Path(directory)/name
                    if f.is_symlink() or not f.is_file() or not re.fullmatch('[0-9a-f]{64}',name):raise ValueError('Unexpected repository object')
                    allowed.append(f)
    paths={str(f.relative_to(root)) for f in allowed}
    tracked=set(git('ls-files').splitlines())
    if not tracked.issubset(paths):raise ValueError('Previously tracked unexpected or removed objects; do not delete history')
    changed=set(git('diff','--name-only').splitlines())
    if changed:raise ValueError('Existing encrypted objects changed; investigate before push')
    # The prior run may have staged a batch then failed to commit. Only resume
    # additions of allowlisted repository objects with unchanged worktree bytes.
    staged=git('diff','--cached','--name-status').splitlines()
    if staged:
        entries=[line.split('\t') for line in staged]
        if any(len(e)!=2 or e[0]!='A' or e[1] not in paths for e in entries):raise ValueError('Unexpected staged backup changes')
        if sum((root/e[1]).stat().st_size for e in entries)>MAX_BATCH_BYTES:
            # Unstage only verified new encrypted objects; never touch their bytes.
            git('rm','--cached','--',*[e[1] for e in entries])
            tracked=set(git('ls-files').splitlines())
        else:
            git('commit','-m','Preserve encrypted brain backup objects')
            head=git('rev-parse','HEAD')
    if head and head!=previous:
        git('push','origin','HEAD:refs/heads/'+branch)
        if git('ls-remote','origin','refs/heads/'+branch).split()[0]!=head:raise ValueError('Remote recovery push not verified')
    # Stay below the Git secret firewall's 64 MiB diff buffer, including binary
    # patch expansion. Every batch still passes the normal secret scan. Snapshots are last:
    # remote snapshot refs never point to pack files not yet committed.
    pending=sorted((f for f in allowed if str(f.relative_to(root)) not in tracked),key=lambda f:(f.relative_to(root).parts[0]=='snapshots',str(f)))
    batch=[];size=0;completed_batches=0
    def flush():
        nonlocal batch,size,completed_batches
        if not batch:return
        git('add','--',*[str(f.relative_to(root)) for f in batch])
        git('commit','-m','Preserve encrypted brain backup objects')
        git('push','origin','HEAD:refs/heads/'+branch)
        commit=git('rev-parse','HEAD');observed=git('ls-remote','origin','refs/heads/'+branch).split()[0]
        if commit!=observed:raise ValueError('Remote HEAD verification failed')
        print(json.dumps({'branch':branch,'pushed_objects':len(batch),'bytes':size,'commit':commit}),flush=True)
        batch=[];size=0;completed_batches+=1
    for f in pending:
        n=f.stat().st_size
        if n>MAX_BATCH_BYTES:raise ValueError('Object exceeds guarded Git batch size')
        if batch and (size+n>MAX_BATCH_BYTES or len(batch)>=500):
            flush()
            if max_batches is not None and completed_batches>=max_batches:
                remaining=len(paths-set(git('ls-files').splitlines()))
                print(json.dumps({'ok':False,'partial':True,'branch':branch,'remaining':remaining,'remote_commit':git('rev-parse','HEAD')}),flush=True)
                return 75
        batch.append(f);size+=n
    flush()
    head=git('rev-parse','HEAD');remote_head=git('ls-remote','origin','refs/heads/'+branch).split()[0]
    if head!=remote_head or set(git('ls-files').splitlines())!=paths:raise ValueError('Incomplete remote inventory')
    print(json.dumps({'ok':True,'branch':branch,'objects':len(paths),'remote_commit':head}),flush=True)
if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('repo');parser.add_argument('branch');parser.add_argument('slug')
    parser.add_argument('--max-batches',type=int,help='Stop only at a verified remote checkpoint; partial result exits 75')
    parser.add_argument('--lock-fd',type=int,help=argparse.SUPPRESS)
    args=parser.parse_args()
    raise SystemExit(mirror(args.repo,args.branch,args.slug,args.max_batches,args.lock_fd))
