import {describe,it,expect,vi} from 'vitest'
import {validatePaymentsProfile,runPaymentsProfile} from './payments-profile'
import {apiFetch} from './_base'
vi.mock('./_base',()=>({apiFetch:vi.fn(),getApiBase:()=>''}))
describe('Payments profile transport',()=>{
 it('validates bounded explicit operations and refuses writes in read-only frames',()=>{
  expect(validatePaymentsProfile({action:'entities'},true)).toEqual({action:'entities'})
  expect(validatePaymentsProfile({action:'list',entity:'fixture'},true)).toEqual({action:'list',entity:'fixture'})
  for(const v of [{action:'prepare',entity:'fixture',input:{}},{action:'list',entity:'../x'},{action:'entities',entity:'fixture'},{action:'list',entity:'fixture',authRef:'SECRET'},{action:['list'],entity:'fixture'}])expect(()=>validatePaymentsProfile(v,false)).toThrow()
  expect(()=>validatePaymentsProfile({action:'request',entity:'fixture',input:{}},true)).toThrow()
  expect(()=>validatePaymentsProfile({action:'cancel',entity:'fixture',input:{}},true)).toThrow()
  for(const action of ['quote','budget-set','receipt-review','sandbox-prepare','sandbox-approval','sandbox-sync','sandbox-cancel']){
   expect(()=>validatePaymentsProfile({action,entity:'fixture',input:{}},true)).toThrow()
   expect(validatePaymentsProfile({action,entity:'fixture',input:{}},false)).toEqual({action,entity:'fixture',input:{}})
  }
  expect(validatePaymentsProfile({action:'accounting-preview',entity:'fixture',input:{}},true)).toEqual({action:'accounting-preview',entity:'fixture',input:{}})
  expect(validatePaymentsProfile({action:'checkout-handoff',entity:'fixture',input:{}},true)).toEqual({action:'checkout-handoff',entity:'fixture',input:{}})
  expect(()=>validatePaymentsProfile({action:'request-approval',entity:'fixture',input:{}},false)).toThrow()

 })
 it('does not expose write permissions to a read-only frame',async()=>{
  vi.mocked(apiFetch).mockResolvedValueOnce({ok:true,json:async()=>({ok:true,entities:[{entity:'fixture',read:true,request:true,cancel:true}]})} as Response)
  const r=await runPaymentsProfile({action:'entities'},true,new AbortController().signal)
  expect(r.entities).toEqual([{entity:'fixture',read:true,request:false,cancel:false,quote:false,budget:false,'receipt-review':false,'sandbox-prepare':false,'sandbox-approval':false,'sandbox-sync':false,'sandbox-cancel':false}])
  expect(apiFetch).toHaveBeenCalledWith('/api/plugins/payments/profile-operation',expect.objectContaining({method:'POST',headers:{'Content-Type':'application/json','X-Payments-Profile':'v1'}}))
 })
})
