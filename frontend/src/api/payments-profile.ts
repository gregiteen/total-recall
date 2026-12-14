import { apiFetch, getApiBase } from './_base'

export function validatePaymentsProfile(value: unknown, readOnly: boolean) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid Payments operation')
  const v = value as Record<string, unknown>
  if (Object.keys(v).some(k => !['action','entity','input'].includes(k))) throw new Error('Invalid Payments operation')
  if (v.action === 'entities' && v.entity === undefined && v.input === undefined) return { action: 'entities' }
  if (typeof v.entity !== 'string' || v.entity.length > 63 || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(v.entity)) throw new Error('Select an authorized legal entity')
  if (typeof v.action==='string' && ['list','budget-list'].includes(v.action) && v.input === undefined) return {action:v.action,entity:v.entity}
  if (typeof v.action!=='string' || !(readOnly?['accounting-preview','checkout-handoff']:['checkout-handoff','request','cancel','quote','budget-set','receipt-review','accounting-preview','sandbox-prepare','sandbox-approval','sandbox-sync','sandbox-cancel']).includes(v.action) || !v.input || typeof v.input !== 'object' || Array.isArray(v.input) || JSON.stringify(v.input).length > 8192) throw new Error('Payments operation is unavailable')
  return { action:v.action, entity:v.entity, input:v.input }
}

export async function runPaymentsProfile(value: unknown, readOnly: boolean, signal: AbortSignal) {
  const body=validatePaymentsProfile(value,readOnly)
  const res=await apiFetch(getApiBase()+'/api/plugins/payments/profile-operation',{method:'POST',cache:'no-store',signal,headers:{'Content-Type':'application/json','X-Payments-Profile':'v1'},body:JSON.stringify(body)})
  if(!res.ok)throw new Error(res.status===403?'An exact Payments profile grant is required.':'Payments operation returned HTTP '+res.status)
  const data=await res.json()
  if(data?.ok!==true)throw new Error('Payments did not confirm the operation')
  if (readOnly && body.action==='entities' && Array.isArray(data.entities)) return {...data,entities:data.entities.map((e: Record<string,unknown>)=>({...e,request:false,cancel:false,quote:false,budget:false,'receipt-review':false,'sandbox-prepare':false,'sandbox-approval':false,'sandbox-sync':false,'sandbox-cancel':false}))}
  return data
}
