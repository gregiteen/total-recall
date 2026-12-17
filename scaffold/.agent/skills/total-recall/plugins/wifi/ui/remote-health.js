// Remote owns device/workspace selection and authorization. This panel only reads passive health.
const LABELS = Object.freeze({"link-observed":"Wireless link observed",blocked:"Wireless link blocked",unknown:"Wireless link unknown"});
const SIGNALS = ["strong","moderate","weak","unknown"];
function valid(row, now=Date.now()) {
  const age=now-Date.parse(row?.observedAt);
  return row?.ok===true && row.schema==="wifi.health.v1" && row.scope==="passive" &&
    row.freshness==="fresh" && Number.isFinite(age) && age>=-5000 && age<=60000 &&
    Object.hasOwn(LABELS,row.state) && SIGNALS.includes(row.signal) &&
    row.reachabilityVerified===false && row.presenceInferred===false && row.mutationAuthorized===false;
}
class WifiRemoteHealth extends HTMLElement {
  constructor(){super();this.attachShadow({mode:"open"});this.generation=0;this.message="Waiting for selected device";this.row=null;}
  set host(value){this.stop();this._host=value;if(this.isConnected)this.start();}
  get host(){return this._host;}
  connectedCallback(){this.start();}
  disconnectedCallback(){this.stop();}
  stop(){this.generation++;this.unsubscribe?.();this.unsubscribe=null;clearInterval(this.timer);this.timer=null;clearTimeout(this.expiry);this.expiry=null;this.row=null;}
  start(){
    this.stop();
    this.unsubscribe=this.host?.onScopeChange?.(()=>void this.refresh());
    this.timer=setInterval(()=>void this.refresh(),30000);
    void this.refresh();
  }
  async refresh(){
    const generation=++this.generation;
    clearTimeout(this.expiry);this.expiry=null;
    const host=this.host,key=host?.scope?.key;
    this.row=null;this.message="Waiting for selected device";this.paint();
    if(host?.scope?.status!=="ready" || !key || typeof host.run!=="function")return;
    this.message="Reading passive Wi-Fi health";this.paint();
    try {
      const row=await host.run("health",[]);
      if(generation!==this.generation||!this.isConnected||host!==this.host||host.scope?.key!==key||host.scope?.status!=="ready")return;
      if(!valid(row))throw Error("Unverified receipt");
      this.row={state:row.state,signal:row.signal,observedAt:row.observedAt};this.message="";
      this.expiry=setTimeout(()=>{if(generation===this.generation){this.row=null;this.message="Wi-Fi health is stale";this.paint();}},Math.max(0,60001-(Date.now()-Date.parse(row.observedAt))));
    } catch {
      if(generation!==this.generation||!this.isConnected||host!==this.host)return;
      this.message="Wi-Fi health unavailable or not authorized";
    }
    this.paint();
  }
  paint(){
    this.shadowRoot.innerHTML='<style>:host{display:block;color:inherit;font:inherit}section{padding:16px;display:grid;gap:12px;border:1px solid var(--border-color,#8885);border-radius:16px}h2,p{margin:0}button{font:inherit;color:inherit;background:transparent;border:1px solid currentColor;border-radius:8px;min-height:44px;padding:8px 12px;cursor:pointer}button:disabled{opacity:.5;cursor:default}small{opacity:.75}</style><section aria-label="Wi-Fi health"><h2>Wi-Fi health</h2><p role="status" id="state"></p><p id="signal"></p><small>Passive evidence only. Internet and Mesh reachability are untested.</small><button type="button" id="refresh">Refresh health</button></section>';
    const row=this.row,age=Date.now()-Date.parse(row?.observedAt);
    const fresh=row&&Number.isFinite(age)&&age>=-5000&&age<=60000;
    this.shadowRoot.getElementById("state").textContent=fresh?LABELS[row.state]:this.message||"Wi-Fi health is stale";
    this.shadowRoot.getElementById("signal").textContent=fresh?"Signal: "+row.signal:"";
    const button=this.shadowRoot.getElementById("refresh");
    button.disabled=this.host?.scope?.status!=="ready";
    button.addEventListener("click",()=>void this.refresh());
  }
}
if(!customElements.get("tr-wifi-remote-health"))customElements.define("tr-wifi-remote-health",WifiRemoteHealth);
