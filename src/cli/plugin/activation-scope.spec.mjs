import {afterEach,describe,expect,it,vi} from 'vitest';
const {detect,activate}=vi.hoisted(()=>({detect:vi.fn(),activate:vi.fn()}));
vi.mock('../../core/brain-locate.mjs',async original=>({...await original(),detectProjectBrain:detect}));
vi.mock('../../core/plugin-activation.mjs',async original=>({...await original(),setPluginActive:activate}));
import {run} from './index.mjs';
afterEach(()=>{vi.restoreAllMocks();detect.mockReset();activate.mockReset();});
describe('explicit plugin activation scope',()=>{
  it('refuses repository changes outside an initialized brain, without calling the writer',async()=>{
    detect.mockReturnValue(null);
    for(const args of [['on','fixture'],['off','fixture'],['on-use','fixture'],['on','fixture','--clear']]){
      await expect(run(args)).rejects.toThrow(/Repository brain required/);
    }
    expect(activate).not.toHaveBeenCalled();
  });
  it('permits explicitly shared activation without creating a phantom repository',async()=>{
    detect.mockReturnValue(null);
    activate.mockResolvedValue({scope:'shared',activation:{state:'inactive'},compilation:{ok:true}});
    vi.spyOn(console,'log').mockImplementation(()=>{});
    await run(['off','fixture','--all-repos']);
    expect(activate).toHaveBeenCalledWith('fixture',false,{projectRoot:null,scope:'shared'});
  });
  it('retains exact repository scope when a registered brain is found',async()=>{
    detect.mockReturnValue({projectRoot:'/fixture/repo'});
    activate.mockResolvedValue({scope:'project',activation:{state:'active'},compilation:{ok:true}});
    vi.spyOn(console,'log').mockImplementation(()=>{});
    await run(['on','fixture']);
    expect(activate).toHaveBeenCalledWith('fixture',true,{projectRoot:'/fixture/repo',scope:'project'});
  });
});
