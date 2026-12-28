import { call,pass,open,login,logout } from './harness.mjs'

export default async function threads(s){
  const {a,b,providers:{chat},pid,doc} = s
  const projectPin = s.records.project
  s.thread = await call(a,async ({c,m,ok},{pid,chat,doc,projectPin})=>{
    const signal = AbortSignal.timeout(90000)
    const project = c.project(pid,signal)
    const thread = await project.newThread('证据与格式')
    const base = {provider_id:chat.id,document_ids:[doc.document_id],retrieval_mode:'fulltext',
      question:'What affects gas turbine efficiency?',query_mode:'question'}
    const settle = async row=>{
      while (row.status === 'running') {
        await new Promise(resolve=>setTimeout(resolve,600))
        signal.throwIfAborted()
        row=(await project.thread(thread.id)).messages.find(i=>i.id===row.id)
        ok(row,'message visibility')
      }
      ok(row.status==='succeeded' && row.content && row.provider_revision_id===chat.revision_id,'message '+row.status+' '+row.error_code)
      return row
    }
    const send = async memory=>{
      const key=crypto.randomUUID()
      const body={...base,memory}
      const row=await settle(await project.sendMessage(thread.id,body,key))
      ok(row.citations.some(i=>i.document_id===doc.document_id && i.revision_id===doc.revision_id),'thread citations')
      const uses=await m.uses('message',row.id)
      return {id:row.id,uses:uses.items}
    }
    const first = await send(m.select([projectPin]))
    ok(first.uses.some(i=>i.id===projectPin.id && i.relation==='direct'),'thread direct')
    const follow = await send(undefined)
    ok(follow.uses.some(i=>i.id===projectPin.id && i.relation==='inherited'),'thread inherited')
    const off = await send({mode:'off'})
    ok(!off.uses.length,'temporary thread')
    return {id:thread.id,first:first.id,follow:follow.id,off:off.id}
  },{pid,chat,doc,projectPin})
  pass('message direct, inherited and off on the same thread')
  await call(b,async ({c,m,fails,ok},{pid,thread})=>{
    await fails(()=>c.project(pid).thread(thread.id),[403,404])
    try { ok(!(await m.uses('message',thread.first)).items.length,'other account receipt') }
    catch(e) { if (![403,404].includes(e.status)) throw e }
  },{pid,thread:s.thread})
  await logout(a)
  await login(a,'读者甲')
  await open(a)
  await call(a,async ({c,m,ok},{pid,thread,prefA})=>{
    const session=await c.project(pid).thread(thread.id)
    const matches=session.messages.filter(i=>[thread.first,thread.follow,thread.off].includes(i.id))
    ok(matches.length===3 && matches.every(i=>i.status==='succeeded'),'thread restoration')
    ok((await m.uses('message',thread.first)).items.some(i=>i.id===prefA.id && i.version===prefA.version),'restored receipt')
    ok((await m.get(prefA.id)).version===prefA.version,'restored identity memory')
  },{pid,thread:s.thread,prefA:projectPin})
  pass('thread private, reload and re-login preserve receipt')
}
