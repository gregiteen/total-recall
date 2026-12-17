import {describe,it,expect} from 'vitest';
import {GiB,privateCacheCeiling} from './pnpm-private-cache-budget.mjs';
describe('private cache capacity admission',()=>{
  it('reduces the real ceiling, not the reserve or credited sparse bytes',()=>{
    expect(privateCacheCeiling({freeBytes:22941437952,currentBytes:12*GiB,minimumBytes:4*GiB})).toBe(9*GiB);
  });
  it('does not grow the image when more free space is available',()=>{
    expect(privateCacheCeiling({freeBytes:40*GiB,currentBytes:9*GiB,minimumBytes:4*GiB})).toBe(9*GiB);
  });
  it('rejects insufficient space, invalid metadata and unsupported image limits',()=>{
    for(const x of [{freeBytes:17*GiB},{minimumBytes:10*GiB},{currentBytes:13*GiB},{minimumBytes:NaN}]){
      expect(()=>privateCacheCeiling({freeBytes:21*GiB,currentBytes:12*GiB,minimumBytes:4*GiB,...x})).toThrow();
    }
  });
});
