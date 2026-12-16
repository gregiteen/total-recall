#!/usr/bin/env python3
"""Read-only upload evidence check. Does not certify independent recovery."""
import argparse
import datetime
import json
import pathlib
import re
import subprocess
import sys

def command(*args):
    return subprocess.check_output(args, text=True, timeout=120)

def roots(inventory):
    if not isinstance(inventory,list) or not inventory or any(
        not b.get('exists') or not b.get('brain_path') for b in inventory
    ):
        raise ValueError('Invalid or incomplete registry')
    return {str(pathlib.Path(b['brain_path']).resolve(strict=True)) for b in inventory}

def evidence(receipt, current, captured, local, remote, max_age_hours, now):
    failures=[]
    if receipt.get('ok') is not True or receipt.get('local_verified') is not True:
        failures.append('No successful locally verified latest backup')
    if current != captured or receipt.get('unique_roots') != len(current):
        failures.append('Registry coverage mismatch')
    if receipt.get('coverage_current') is False:
        failures.append('Receipt reports registry drift')
    commit=receipt.get('github_commit','')
    if not re.fullmatch(r'[0-9a-f]{40}',commit) or remote.get('sha') != commit:
        failures.append('Remote commit mismatch')
    blobs={x['path']:x['sha'] for x in remote.get('tree',[]) if x['type']=='blob'}
    if remote.get('truncated') is not False or not local or blobs != local:
        failures.append('Remote object inventory mismatch')
    snapshot=receipt.get('snapshot','')
    if not re.fullmatch(r'[0-9a-f]{64}',snapshot) or 'snapshots/'+snapshot not in blobs:
        failures.append('Receipt snapshot not published')
    try:
        age=(now-datetime.datetime.fromisoformat(receipt['finished_at'])).total_seconds()/3600
        if not 0 <= age <= max_age_hours: failures.append('Backup receipt stale or future dated')
    except (ValueError,KeyError,TypeError):
        failures.append('Invalid backup timestamp')
    return {'upload_verified':not failures,'failures':failures,'roots':len(current),
            'remote_objects':len(blobs),'independent_restore_verified':False,
            'upgrade_ready':False}

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--base',required=True)
    parser.add_argument('--branch',required=True)
    parser.add_argument('--remote',required=True)
    parser.add_argument('--max-age-hours',type=float,default=24)
    a=parser.parse_args()
    try:
        if not re.fullmatch(r'[a-z0-9-]+',a.branch) or not re.fullmatch(r'[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+',a.remote):
            raise ValueError('Invalid branch or repository')
        if not 0<a.max_age_hours<=168: raise ValueError('Invalid freshness limit')
        base=pathlib.Path(a.base).resolve(strict=True)
        private=json.loads(command('gh','repo','view',a.remote,'--json','isPrivate,nameWithOwner'))
        if private.get('isPrivate') is not True or private.get('nameWithOwner','').lower()!=a.remote.lower():
            raise ValueError('Destination not verified private')
        receipt=json.loads((base/(a.branch+'-backup-status.json')).read_text())
        current=roots(json.loads(command('total-recall','brain','list','--json')))
        captured=roots(json.loads((base/(a.branch+'-brain-inventory.json')).read_text()))
        commit=receipt.get('github_commit','')
        if not re.fullmatch(r'[0-9a-f]{40}',commit):raise ValueError('Missing verified commit')
        rows=command('total-recall','git','-C',str(base/('github-'+a.branch+'-restic')),'ls-tree','-r',commit).splitlines()
        local={row.split('\t',1)[1]:row.split('\t',1)[0].split()[2] for row in rows}
        remote=json.loads(command('gh','api','repos/'+a.remote+'/git/trees/'+a.branch+'?recursive=1'))
        result=evidence(receipt,current,captured,local,remote,a.max_age_hours,datetime.datetime.now(datetime.timezone.utc))
    except (OSError,ValueError,KeyError,TypeError,subprocess.SubprocessError) as exc:
        result={'upload_verified':False,'failures':[type(exc).__name__],
                'independent_restore_verified':False,'upgrade_ready':False}
    print(json.dumps(result),flush=True)
    return 0 if result['upload_verified'] else 1

if __name__=='__main__':
    sys.exit(main())
