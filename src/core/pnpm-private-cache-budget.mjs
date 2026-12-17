// Do not credit existing sparse-image allocations: host COW can duplicate
// backing blocks. Budget the entire reduced virtual image plus overhead.
export const GiB=1024**3;
export function privateCacheCeiling({freeBytes,currentBytes,minimumBytes,reserveBytes=11*GiB,overheadBytes=GiB}){
  if(![freeBytes,currentBytes,minimumBytes,reserveBytes,overheadBytes].every(x=>Number.isSafeInteger(x)&&x>0)||minimumBytes>currentBytes||currentBytes>12*GiB)throw new Error('Unverified private cache capacity');
  const cap=Math.min(currentBytes,Math.floor((freeBytes-reserveBytes-overheadBytes)/GiB)*GiB);
  if(cap<minimumBytes||cap<6*GiB)throw new Error('Insufficient host reserve for bounded cache resume');
  return cap;
}
