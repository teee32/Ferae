import { call,pass } from './harness.mjs'

export default async function sharedModel(s){
  const {a,b,pid,providers:{chat},doc,shareable} = s
  const attach = async ids=>call(a,async ({m,ok},{id,ids})=>{
    const row = await m.get(id)
    const updated = await m.share(row,ids)
    ok(updated.share?.provider_revision_ids.length===ids.length,'share consent')
  },{id:shareable.id,ids})
  const withdraw = async ()=>call(a,async ({m},id)=>{ await m.withdraw(await m.get(id)) },shareable.id)
  const query={pid,chat,doc,shareable}
  await attach([])
  try {
    await call(b,async ({c,m,fails},{pid,chat,doc,shareable})=>{
      await fails(()=>c.project(pid).ask('What affects gas turbine efficiency?',{
        provider_id:chat.id,document_ids:[doc.document_id],retrieval_mode:'fulltext',memory:m.select([shareable])
      }),[403,404,409])
    },query)
  } finally { await withdraw() }
  await attach([chat.revision_id])
  let conversation
  try {
    conversation = await call(b,async ({c,m,ok},{pid,chat,doc,shareable})=>{
      const row = await m.get(shareable.id)
      ok(row.scope==='shared' && row.version===shareable.version,'shared current')
      const result=await c.project(pid).ask('What affects gas turbine efficiency?',{
        provider_id:chat.id,document_ids:[doc.document_id],retrieval_mode:'fulltext',memory:m.select([row])
      })
      const uses = await m.uses('conversation',result.id)
      ok(result.answer && uses.items.some(i=>i.id===shareable.id && i.version===shareable.version && i.relation==='direct'),'shared direct')
      return result.id
    },query)
  } finally { await withdraw() }
  await call(b,async ({m,c,ok,body,fails},{conversation,shareable,pid})=>{
    await fails(()=>m.get(shareable.id),[403,404])
    const history=await body(c.api.GET('/api/v1/conversations',{params:{query:{project_id:pid}}}))
    ok(!history.items.some(turn=>turn.id===conversation && turn.answer),'withdraw hides dependent answer')
    try { ok(!(await m.uses('conversation',conversation)).items.some(i=>i.id===shareable.id),'stale receipt') }
    catch(e) { if (![403,404].includes(e.status)) throw e }
  },{conversation,shareable,pid})
  pass('shared model blocked until both parties consent, withdrawal hides answer and receipt')
}
