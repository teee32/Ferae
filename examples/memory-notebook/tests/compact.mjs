import { call,pass } from './harness.mjs'
export default async function compact(s){
  const {a,pid,providers:{chat},thread,records:{project:pin}}=s
  const result = await call(a,async ({c,m,ok,body},{pid,chat,id,pin})=>{
    const signal=AbortSignal.timeout(60000)
    const project=c.project(pid,signal)
    const snapshot=await project.thread(id)
    if (!snapshot.thread.provider_id) await body(c.api.PATCH('/api/v1/threads/{id}',{
      params:{path:{id}},body:{version:snapshot.thread.version,provider_id:chat.id}
    }))
    let row=await project.compactThread(id,{},crypto.randomUUID())
    while(row.status==='running') {
      await new Promise(resolve=>setTimeout(resolve,500))
      signal.throwIfAborted()
      row=(await project.thread(id)).messages.find(i=>i.id===row.id)
      ok(row,'compaction message')
    }
    ok(row.status==='succeeded','compaction '+row.status+' '+row.error_code)
    const snapshot2=await project.thread(id)
    const checkpoint=snapshot2.checkpoints.at(-1)
    ok(checkpoint?.id && checkpoint.summary,'checkpoint')
    const uses=await m.uses('checkpoint',checkpoint.id)
    ok(uses.items.some(i=>i.id===pin.id && i.relation==='inherited'),'checkpoint inherited')
    return checkpoint.through_sequence
  },{pid,chat,id:thread.id,pin})
  pass('checkpoint inherited receipt, compacted through sequence ' + result)
}
