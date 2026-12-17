// Explicit, user-requested capture only. No observer, polling or network I/O.
(function(root){
  'use strict';
  function canonical(url) {
    try {
      const u=new URL(url);
      if(u.protocol!=='https:'||u.hostname!=='chatgpt.com'||u.port||u.username||u.password) return null;
      const match=/^\/c\/([A-Za-z0-9_-]{1,128})\/?$/.exec(u.pathname);
      return match?'https://chatgpt.com/c/'+match[1]:null;
    }catch{return null;}
  }
  function extract(doc,url){
    const target=canonical(url);
    if(!target||doc.querySelector('[data-testid="stop-button"], [data-message-streaming="true"], button[aria-label="Stop streaming"]'))return null;
    const nodes=Array.from(doc.querySelectorAll('[data-message-author-role]'));
    const turns=[];
    for(const node of nodes){
      if(node.closest('[hidden], [aria-hidden="true"], [inert]')||node.parentElement?.closest('[data-message-author-role]'))continue;
      const role=node.getAttribute('data-message-author-role');
      if(!['user','assistant'].includes(role)||!node.getClientRects().length)continue;
      const text=String(node.innerText||'').trim();
      if(text)turns.push({role,text});
    }
    if(!turns.length)return null;
    if(new TextEncoder().encode(JSON.stringify(turns)).length>48000)throw Error('Visible conversation exceeds capture limit; use the local export importer.');
    return {url:target,title:String(doc.title||'ChatGPT conversation').trim().slice(0,160),turns};
  }
  function verifiedPayload(tab, current, reply, config, latest, blocked){
    const url=canonical(tab?.url);
    if(!url||tab.incognito||current?.id!==tab.id||current?.incognito||canonical(current.url)!==url||reply?.url!==url)throw Error('Conversation tab changed or is unavailable.');
    if(blocked||!config?.pat||!config.activeBrainId||config.activeBrainId!==latest?.activeBrainId||config.brainUrl!==latest?.brainUrl||config.pat!==latest?.pat)throw Error('Capture destination or permission changed.');
    if(!Array.isArray(reply.turns)||!reply.turns.length)throw Error('No visible conversation turns.');
    const host=new URL(config.brainUrl);
    if(host.username||host.password||!(host.protocol==='https:'||(host.protocol==='http:'&&['localhost','127.0.0.1'].includes(host.hostname))))throw Error('Capture requires HTTPS or loopback.');
    return {brainId:config.activeBrainId,url,title:reply.title,turns:reply.turns};
  }
  root.TRChatGptThread={canonical,extract,verifiedPayload};
})(typeof self!=='undefined'?self:globalThis);
