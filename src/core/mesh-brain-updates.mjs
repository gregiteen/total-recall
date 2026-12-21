/** The daemon dispatches maintenance through the mesh owner; remote brains stay separate. */
// Mesh clients on these systems cannot run Total Recall, so they have nothing to update.
const NO_RUNTIME_OS=new Set(['ios','android','tvos']);
// Rows that are not machines this release can reach. They stay in the report and never count as failed.
const NOT_APPLICABLE=new Set(['not-enrolled','unsupported']);

export async function updateMeshBrainPackages({version,versions,listNodes,exec,startJob,now=Date.now}={}) {
  if(!/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(version || ''))throw new Error('A verified published TR version is required');
  if(!listNodes || !exec || !startJob){
    const mesh=await import('./mesh.mjs');
    listNodes ||= ()=>mesh.listEnrichedMeshNodes();
    exec ||= mesh.execMeshCommand;
    // Maintenance outlives one exec, so it runs as a mesh job. A mesh plugin without jobs
    // refuses here rather than falling back to a hand-made `nohup … &`, which exec refuses too.
    startJob ||= mesh.startMeshJob || (async()=>{throw new Error('The installed mesh plugin cannot start jobs; it needs mesh 0.3.6 or later');});
  }
  const results=[];
  const nodes=await listNodes();
  // A stored record with no live counterpart is a machine that left the mesh, but when every
  // row is stored the mesh itself did not answer, and that must not read as a clean run.
  const meshAnswered=nodes.some(node=>!node.vault_only);
  if(nodes.length>0 && !meshAnswered){
    return {failed:1,mesh_unavailable:true,results:[{node:'mesh',status:'failed',error:'Mesh control plane did not answer; skipping per-node offline claims'}]};
  }
  for(const node of nodes){
    if(node.self)continue;
    const name=node.ip || node.hostname || 'unidentified peer';
    if(node.vault_only && meshAnswered){results.push({node:name,status:'not-enrolled'});continue;}
    if(NO_RUNTIME_OS.has(String(node.os).toLowerCase())){results.push({node:name,status:'unsupported',os:node.os});continue;}
    const row={node:name,status:'pending'};results.push(row);
    if(!node.online){row.status='failed';row.error='Mesh node is offline; retry pending';continue;}
    if(!node.ip || !node.access?.ssh_user){row.status='failed';row.error='Mesh peer has no configured update transport; verification pending';continue;}
    try{
      // Read the durable report first, then launch only when stale or failed.
      const observed=await exec(node.ip,'cd "$HOME" && total-recall update --status --json',{timeoutMs:20000});
      let status,report,serving;try{status=JSON.parse(observed.stdout);report=status?.last;serving=status?.server;}catch{}
      const localFailed=report?(report.local_failed ?? Math.max(0,(report.failed || 0)-(report.mesh?.failed || 0))):null;
      const defaultGaps=Array.isArray(status?.default_plugin_gaps)?status.default_plugin_gaps:null;
      const current=observed.success && report && localFailed===0 && now()>=report.checkedAt && now()-report.checkedAt<2*60*60*1000 && report.versions?.['total-recall-brain']===version && (!versions?.['@gregiteen/ssss-cli'] || report.versions?.['@gregiteen/ssss-cli']===versions['@gregiteen/ssss-cli']) && defaultGaps?.length===0;
      // Maintenance could not fix this server, or it would have reported a local failure above and
      // been dispatched again, so this is reported. One that lags since the last run waits for that run's report to age.
      if(current && serving?.status==='stale'){row.status='failed';row.report=report;row.server=serving;row.error=serving.reason;continue;}
      if(current){row.status='verified';row.report=report;continue;}
      // Reuse a capable installed CLI; bootstrapping every release otherwise leaves a
      // full dependency install in the npm exec cache. Older/broken CLIs still bootstrap.
      const maintenance=observed.success && status?.capabilities?.automaticLocalUpdate===true
        ? 'total-recall update --automatic --local-only --json'
        : `npm exec --yes --package=total-recall-brain@${version} -- total-recall update --automatic --local-only --json`;
      // A mesh job, not `nohup … &`: it outlives this session and records its own log and exit status.
      const job=await startJob(node.ip,`cd "$HOME" && ${maintenance}`);
      row.status='dispatched';row.job=job.job;row.log=job.log;
      row.error=defaultGaps?.length?`Peer default plugins need repair: ${defaultGaps.map(gap=>gap.id).join(', ')}`
        :localFailed?`Peer reports ${localFailed} local maintenance failure(s); re-dispatched`
        :'Awaiting independently verified remote report';
    }catch(error){row.status='failed';row.error=error.message;}
  }
  // A dispatched process is not a verified update. Keep it visible for retries.
  return {failed:results.filter(row=>row.status!=='verified' && !NOT_APPLICABLE.has(row.status)).length,results};
}
