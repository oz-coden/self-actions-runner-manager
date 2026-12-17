import test from 'node:test'
import assert from 'node:assert/strict'
import {select, valid, mac, processJob, handle, notifyStart} from './service.mjs'
import {Readable} from 'node:stream'

const repo = {id:2, private:true, full_name:'owner/example',default_branch:'trunk'}
const run = {id:3,run_attempt:2,event:'workflow_dispatch',head_branch:'trunk',head_sha:'abc',
  head_repository:{id:2},path:'.github/workflows/runner-pilot.yml'}
const job = {id:4,run_id:3,status:'queued',labels:['sarm-3-2'],head_sha:'abc',name:'pilot'}
const event = {repository:repo,workflow_job:job,installation:{id:1},action:'queued'}
const t = select(event, repo.full_name)
test('signature requires exact bytes',()=>{
  assert(valid('a','data',mac('a','data')))
  assert(!valid('a','tampered',mac('a','data')))
  assert(!valid('a','data',undefined))
})
test('public endpoints reject unauthenticated calls',async()=>{
  for(const url of ['/github','/task']){
    const req=Object.assign(Readable.from([Buffer.from('{}')]),{url,method:'POST',headers:{}})
    assert.equal(await handle(req),401)
  }
})
test('ignore other repositories and workflow events',()=>{
  assert(t)
  assert(!select(event,'other/example'))
  assert(!select({...event,action:'waiting'},repo.full_name))
  assert(!select({...event,repository:{...repo,private:false}},repo.full_name))
})
async function trial({j=job,r=run,task=t,active=[],vm=null,on=true,limit=1,guard}={}) {
  const writes=[]
  const gh=async (p,method)=>{
    if(method==='POST') {writes.push('jit'); return {encoded_jit_config:'test'}}
    if(!p) return repo
    if(p.includes('/commits')) return {sha:'abc'}
    return p.includes('/runs') ? r : j
  }
  const gce=async(p,m,body)=>{
    if(m==='POST'||m==='DELETE') writes.push(body||m)
    return p.includes('?')?{items:active}:vm
  }
  await processJob(task,gh,gce,async()=>'script',on,async name=>writes.push(name),limit,guard)
  return writes
}
test('only a current trusted job can create a bounded VM',async()=>{
  const [jit,vm]=await trial()
  assert.equal(jit,'jit')
  assert.equal(vm.name,'sarm-auto-2-4')
  assert.deepEqual(vm.serviceAccounts,[])
  assert.equal(vm.scheduling.maxRunDuration.seconds,'1800')
  assert.equal(vm.scheduling.instanceTerminationAction,'DELETE')
  assert(vm.disks[0].autoDelete)
})
test('reject stale refs, PRs, wrong labels, cancelled jobs and disabled provisioning',async()=>{
  for(const opt of [{on:false},{j:{...job,status:'completed'}},{j:{...job,labels:['sarm-3-1']}},
    {r:{...run,event:'pull_request'}},{r:{...run,head_sha:'old'}},{r:{...run,path:'other.yml'}},
    {r:{...run,head_repository:{id:7}}},{r:{...run,head_branch:'other'}}])
    assert.deepEqual(await trial(opt),[])
})
test('deduplicate or defer when occupied',async()=>{
  assert.deepEqual(await trial({active:[{name:'sarm-auto-2-4'}]}),[])
  await assert.rejects(trial({active:[{name:'other'}]}),/busy/)
})
test('completed jobs clean only managed VMs, even when disabled',async()=>{
  const opt={on:false,task:{...t,action:'completed'},j:{...job,status:'completed'}}
  assert.deepEqual(await trial({...opt,vm:{labels:{purpose:'sarm-auto'}}}),['DELETE'])
  assert.deepEqual(await trial({...opt,vm:{labels:{purpose:'other'}}}),[])
  assert.deepEqual(await trial(opt),[])
})
test('only notify when the assigned runner starts, including delayed delivery',async()=>{
  const task={...t,action:'in_progress'}
  for(const status of ['in_progress','completed']){
    const j={...job,status,runner_name:'sarm-auto-2-4'}
    assert.deepEqual(await trial({task,j}),['sarm-auto-2-4'])
    assert.deepEqual(await trial({task,j:{...j,runner_name:'other'}}),[])
  }
})
test('Discord is optional and fails independently without sharing payloads',async()=>{
  const url='https://discord.com/api/webhooks/123/example'
  assert.equal(await notifyStart('test',''),'notifications-disabled')
  assert.equal(await notifyStart('test','https://example.org'),'notification-failed')
  assert.equal(await notifyStart('test',url,async()=>{throw Error('offline')}),'notification-failed')
  let body
  assert.equal(await notifyStart('test',url,async(_,opts)=>{
    body=JSON.parse(opts.body)
    return {ok:true}
  }),'notified')
  assert.deepEqual(body.allowed_mentions.parse,[])
  assert(!body.content.includes(url))
})
test('repository deliveries resolve installation later and retain scope checks',()=>{
  const payload={...event,installation:undefined}
  assert.equal(select(payload,repo.full_name).repoId,repo.id)
  assert.equal(select(payload,repo.full_name).install,undefined)
  assert.equal(select(payload,'someone/else'),null)
  assert.equal(select({...event,installation:{id:'invalid'}},repo.full_name),null)
})
test('allow distinct private targets and reject prefix or ID substitution',async()=>{
  const list='other/first;owner/example'
  assert.equal(select(event,list).target,repo.full_name)
  assert.equal(select(event,'owner/example-two'),null)
  assert.deepEqual(await trial({task:{...t,target:'other/first'}}),[])
  assert.deepEqual(await trial({task:{...t,repoId:999}}),[])
})
test('matrix jobs require matching version, run attempt, file and label',async()=>{
  const r={...run,path:'.github/workflows/runner-check.yml'}
  for(const version of [24,26]){
    const j={...job,name:'sarm-node-'+version,labels:['sarm-3-2-node-'+version]}
    assert(select({...event,workflow_job:j},repo.full_name))
    assert.equal((await trial({j,r}))[0],'jit')
    assert.deepEqual(await trial({j}),[])
    assert.deepEqual(await trial({j:{...j,labels:['sarm-3-2-node-22']},r}),[])
    assert.deepEqual(await trial({j,r:{...r,run_attempt:3}}),[])
  }
})
test('a second slot requires opt-in and a third is deferred',async()=>{
  const active=[{name:'other'}]
  assert.equal((await trial({active,limit:2}))[0],'jit')
  await assert.rejects(trial({active:[...active,...active],limit:2}),/busy/)
  await assert.rejects(trial({active,limit:3}),/busy/)
})

import {reserve} from './service.mjs'
test('JST month boundary, concurrent slot contention and failure closed',async()=>{
  const slots = new Set()
  const storage = async (url,token,method,body,extra)=>{
    const params = new URL(url).searchParams
    if (!method) return {items:[...slots].filter(n=>n.startsWith(params.get('prefix'))).map(name=>({name}))}
    assert.equal(params.get('ifGenerationMatch'),'0')
    assert.deepEqual(extra,[412])
    const name=params.get('name')
    if(slots.has(name)) return null
    slots.add(name)
    return {name}
  }
  const jan=Date.parse('2027-01-31T14:59:59Z')
  const attempt=ms=>reserve('token','test-bucket','2','vm',ms,storage)
  const results=await Promise.all([attempt(jan),attempt(jan),attempt(jan)])
  assert.equal(results.filter(Boolean).length,2)
  assert(!await attempt(jan))
  assert(await attempt(jan+1000))
  assert(slots.has('2027-02/1'))
  await assert.rejects(reserve('token','test-bucket','0','vm',jan,storage))
  await assert.rejects(reserve('token','test-bucket','2','vm',jan,async()=>{throw Error('denied')}))
})
test('recheck does not delete an active VM, but removes one after a missed completion',async()=>{
  const task={...t,action:'recheck'}
  const vm={labels:{purpose:'sarm-auto'}}
  assert.deepEqual(await trial({task,vm,on:false,j:{...job,status:'in_progress'}}),[])
  assert.deepEqual(await trial({task,vm,on:false,j:{...job,status:'completed'}}),['DELETE'])
})
test('no JIT registration or creation when denied; no reservation for duplicate jobs',async()=>{
  let calls=0
  const guard=async()=>{calls++;return false}
  assert.deepEqual(await trial({guard}),[])
  assert.deepEqual(await trial({guard,active:[{name:'sarm-auto-2-4'}]}),[])
  assert.equal(calls,1)
})
