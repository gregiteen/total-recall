import type { PluginInfo } from '../../api/plugins'
import type { DeviceClass } from '../../device'

const inlineJson = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c')

export function browserPluginOperations(plugin: PluginInfo) {
  const manifestCli = plugin.manifest?.cli as { subcommands?: NonNullable<PluginInfo['cli']>['subcommands'] } | undefined
  const blocked = (command: { sensitive_output?: boolean; terminal_only?: boolean }) => command.sensitive_output === true || command.terminal_only === true
  const excluded = new Set(manifestCli?.subcommands?.filter(blocked).map(command => command.name))
  return (plugin.cli?.subcommands || []).filter(command => !blocked(command) && !excluded.has(command.name))
}

/** Owner code runs in an opaque origin, with no dashboard DOM/storage or direct network. */
export function pluginFrameDocument(source: string, tag: string, channel: string, theme: Record<string, string> = {}, pluginId = '', commandTimeouts: Record<string, number> = {}, operations: readonly string[] = [], credentialPanel = false, authInventory = false, authChanges = false, device: DeviceClass = 'desktop', homeProfiles = false, paymentsProfile = false) {
  return `<!doctype html><html data-device="${device}"><head>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${channel}' blob:; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com data:; img-src data:${authChanges ? '' : ' https:'}; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'">
<meta name="referrer" content="no-referrer">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,600;12..96,800&family=Cabinet+Grotesk:wght@700;800&family=Chivo+Mono:wght@500;700&family=Cinzel:wght@600;700;900&family=Cormorant+Garamond:ital,wght@0,600;0,700;1,600;1,700&family=DM+Mono:wght@500&family=DM+Sans:wght@500;700&family=Fraunces:opsz,wght@9..144,600;9..144,800&family=Inter:wght@400;600;700&family=JetBrains+Mono:wght@500;700&family=Lexend:wght@600;800&family=Newsreader:ital,opsz,wght@0,6..72,600;1,6..72,600&family=Orbitron:wght@700;900&family=Outfit:wght@500;700;800&family=Plus+Jakarta+Sans:wght@600;700;800&family=Space+Grotesk:wght@600;700&family=Syne:wght@700;800&display=swap" rel="stylesheet">
<style>html,body{margin:0;padding:0;background:transparent;color:var(--text-primary)}body{container-type:inline-size}*{box-sizing:border-box}</style>
</head><body><script nonce="${channel}" type="module">
const channel=${inlineJson(channel)};
const pending=new Map();let sequence=0;
const baseStyle=document.createElement('style');
const designStyle=document.createElement('style');
baseStyle.textContent=':root{}';
document.head.append(baseStyle,designStyle);
const send=(type,extra={})=>parent.postMessage({channel,type,...extra},'*');
for(const [name,value] of Object.entries(${inlineJson(theme)}))baseStyle.sheet.cssRules[0].style.setProperty(name,value);
window.addEventListener('message',event=>{
 if(event.source!==parent||event.data?.channel!==channel)return;
 if(event.data.type==='design'&&typeof event.data.css==='string'){
  designStyle.textContent=event.data.css;
  if(['phone','tablet','desktop','display'].includes(event.data.device))document.documentElement.dataset.device=event.data.device;
  return;
 }
 if(event.data.type!=='result')return;
 const request=pending.get(event.data.requestId);if(!request)return;
 pending.delete(event.data.requestId);clearTimeout(request.timer);
 if(event.data.error)request.reject(new Error(event.data.error));else request.resolve(event.data.result);
});
function request(type, extra, timeout=30000){return new Promise((resolve,reject)=>{
 const requestId=String(++sequence);
 const timer=setTimeout(()=>{pending.delete(requestId);reject(new Error('Operation timed out'));},timeout+5000);
 pending.set(requestId,{resolve,reject,timer});send(type,{requestId,...extra});
});}
const host=Object.freeze({pluginId:${inlineJson(pluginId)},operations:Object.freeze(${inlineJson(operations)}),
 ...(${authInventory}?{readInventory:resource=>request('auth-inventory',{resource})}:{}),
 ...(${authChanges}?{changeCredential:change=>request('auth-credential-mutate',{change})}:{}),
 ...(${homeProfiles}?{layout:(action,input)=>request('home-profile',{action,input})}:{}),
 ...(${inlineJson(pluginId === 'accounting')}?{readAccountingReport:report=>request('accounting-report',{report})}:{}),
 ...(${paymentsProfile}?{paymentsProfile:operation=>request('payments-profile',{operation})}:{}),
 navigate(href){return request('navigate',{href});},
 run(subcommand,args=[],options={}){
 const declared=${inlineJson(commandTimeouts)}[subcommand];
 const timeout=Number.isInteger(declared)&&declared>=1&&declared<=600000?declared:30000;
 return request('run',{subcommand,args,...(options.stdin!==undefined?{stdin:options.stdin}:{})},timeout);
}});
try{
 const url=URL.createObjectURL(new Blob([${inlineJson(source)}],{type:'text/javascript'}));
 try{await import(url);}finally{URL.revokeObjectURL(url);}
 const tag=${inlineJson(tag)};
 if(!customElements.get(tag))throw new Error('The plugin did not register its declared interface');
 const element=document.createElement(tag);element.host=host;
 if(${credentialPanel}){
  const message=document.createElement('p');message.setAttribute('role','status');
  message.textContent='Checking saved credentials…';document.body.append(message);
  try{
   element.view=await request('credential-status',{});
   message.textContent='';
   element.addEventListener('save-token',async event=>{
    message.textContent='Checking the credential…';
    try{
     element.view=await request('credential-save',{key:event.detail?.key,value:event.detail?.token});
     message.textContent='Credential saved.';
    }catch(error){message.textContent=error.message;}
   });
   document.body.append(element);
  }catch(error){message.textContent=error.message;}
 }else document.body.append(element);
 if(typeof element.load==='function'&&!element.hasAttribute('data-loaded')){try{element.load();}catch(_){}}
 if(!${credentialPanel}&&('view' in element||tag==='domains-console'||tag==='stripe-panel')){
  host.run('view').then(v=>{element.view=v;}).catch(()=>{
   host.run('status').then(s=>{element.view=s;}).catch(()=>{});
  });
 }
 element.addEventListener('refresh',()=>{
  host.run('view').then(v=>{element.view=v;}).catch(()=>{
   host.run('status').then(s=>{element.view=s;}).catch(()=>{});
  });
 });
 element.addEventListener('select-domain',e=>{
  if(e.detail?.domain)host.run('view',['--domain',e.detail.domain]).then(v=>{element.view=v;}).catch(()=>{});
 });
 element.addEventListener('search',e=>{
  const names=(e.detail?.names||[]).join(',');
  if(names)host.run('view',['--search',names]).then(v=>{element.view=v;}).catch(()=>{});
 });
 element.addEventListener('set-record',e=>{
  const d=e.detail||{};
  const args=['--domain',d.domain,'--name',d.name,'--type',d.type,'--value',d.value,'--yes'];
  if(d.ttl)args.push('--ttl',String(d.ttl));
  if(d.mxPriority)args.push('--priority',String(d.mxPriority));
  host.run('set',args).then(()=>host.run('view',['--domain',d.domain])).then(v=>{element.view=v;}).catch(()=>{});
 });
 element.addEventListener('delete-record',e=>{
  const d=e.detail||{};
  host.run('record-rm',['--domain',d.domain,'--id',d.recordId,'--yes']).then(()=>host.run('view',['--domain',d.domain])).then(v=>{element.view=v;}).catch(()=>{});
 });
 new ResizeObserver(()=>send('height',{height:document.body.scrollHeight})).observe(document.body);
 send('ready');
}catch{send('error',{message:'Could not open the plugin interface'});}
</script></body></html>`
}

export function pluginCommandTimeouts(manifest: Record<string, unknown> | undefined): Record<string, number> {
  const cli = manifest?.cli as { subcommands?: Array<{ name: string; timeout_ms?: number }> } | undefined
  return Object.fromEntries((cli?.subcommands || []).filter(command => Number.isInteger(command.timeout_ms) && command.timeout_ms! >= 1 && command.timeout_ms! <= 600000).map(command => [command.name, command.timeout_ms!]))
}

export function allowedFrameNavigation(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048 || /[\r\n]/.test(value)) return false
  if (!value.startsWith('/remote/') && value !== '/remote') return false
  if (value.startsWith('//') || value.includes('\\')) return false
  try {
    const parsed = new URL(value, 'https://total-recall.local')
    return parsed.origin === 'https://total-recall.local' && (parsed.pathname === '/remote' || parsed.pathname.startsWith('/remote/'))
  } catch {
    return false
  }
}

export function allowedFrameCommand(value: unknown, allowed: Set<string>, secretCommands: Set<string> = new Set()): value is { requestId: string; subcommand: string; args: string[]; stdin?: string } {
  if (!value || typeof value !== 'object') return false
  const request = value as Record<string, unknown>
  return typeof request.requestId === 'string' && request.requestId.length <= 64 &&
    typeof request.subcommand === 'string' && allowed.has(request.subcommand) &&
    (request.stdin === undefined || (secretCommands.has(request.subcommand) && typeof request.stdin === 'string' && request.stdin.length > 0 && new TextEncoder().encode(request.stdin).length <= 65536)) &&
    Array.isArray(request.args) && request.args.length <= 64 &&
    request.args.every(arg => typeof arg === 'string' && arg.length <= 8192) &&
    request.args.reduce((sum, arg) => sum + arg.length, 0) <= 32768
}


/** Fixed owner route and exact schema; no URL, credential, path or arbitrary command from a frame. */
export function accountingReportRequest(value: unknown): value is { entity?: string; action: string; asOf?: string } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const r = value as Record<string, unknown>
  if (r.action === 'book-list') return Object.keys(r).length === 1
  if (Object.keys(r).some(key => !['entity', 'action', 'asOf'].includes(key))) return false
  if (typeof r.entity !== 'string' || r.entity.length > 63 || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(r.entity)) return false
  if (typeof r.action !== 'string') return false
  if (['ceo-summary', 'trial-balance', 'journal-history'].includes(r.action)) return typeof r.asOf === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.asOf)
  return ['payment-evidence-list', 'reconciliation-report'].includes(r.action) && r.asOf === undefined
}
