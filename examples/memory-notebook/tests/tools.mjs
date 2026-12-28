import { call,pass } from './harness.mjs'

export default async function tools(s) {
  const {a,pid,agentA}=s
  await call(a,async ({m,ok,pin,fails},{project_id,agent_id})=>{
    const scope={agent_id,project_id}
    const retained=await m.tool({...scope,tool:'retain',category:'method',content:'对照实验先计算温度计量偏差。'})
    ok(retained.status==='pending','tool candidate')
    let row=await m.get(retained.item.id)
    ok(row.origin==='agent' && row.status==='pending','review tool origin')
    row=await m.confirm(row)
    const reflection=await m.tool({...scope,tool:'reflect',item:pin(row)})
    ok(reflection.item.id===row.id && typeof reflection.related==='number' && !('content' in reflection),'tool reflect')
    const matching=await m.tool({...scope,tool:'recall',q:'涡轮'})
    ok(matching.items.every(i=>!('content' in i)),'tool recall limited')
    const change={...scope,tool:'update_memory',item:pin(row),content:'对照实验先校准温度计。'}
    const proposal=await m.tool(change)
    ok(proposal.approval_required && (await m.get(row.id)).version===row.version,'preview no write')
    const declined=await m.approveTool(change,()=>false)
    ok(declined===null && (await m.get(row.id)).version===row.version,'decline')
    const approved=await m.approveTool(change,({current,request})=>current.id===row.id && current.version===row.version &&
      current.content===row.content && request.content===change.content && request.agent_id===agent_id && request.project_id===project_id)
    ok(approved?.item.version>row.version,'approved edit')
    row=await m.get(row.id)
    ok(row.content===change.content,'tool applied')
    if(row.status==='pending') row=await m.confirm(row)
    const forget={...scope,tool:'forget',item:pin(row)}
    const removal=await m.approveTool(forget,({current,request})=>request.tool==='forget' && current.id===row.id &&
      current.version===row.version && current.content===change.content)
    ok(removal?.status==='forgotten','tool forgotten')
    await fails(()=>m.get(row.id),404)
  },{project_id:pid,agent_id:agentA})
  pass('host review, retain, reflect, redacted recall, decline, approve edit and forget')
  await call(a,async ({m,ok,pin,fails},{project_id,agent_id})=>{
    const first=(await m.agents()).items.find(item=>item.id===agent_id)
    const copy=await m.createAgent({name:'归档校勘',copy_from:pin(first)})
    ok(copy.id!==agent_id && copy.template_key===first.template_key && copy.role===first.role &&
      !(await m.search({agent_id:copy.id})).items.length,'copy metadata only')
    const revised=await m.updateAgent(copy.id,{expected_version:copy.version,name:'复核校勘',template_version:'v2'})
    ok(revised.id===copy.id && revised.version>copy.version,'rename')
    const exported=await m.export({agent_id})
    ok(exported.bundle.items.length===1 && exported.bundle.format==='ferae.memory.v1' &&
      !Object.hasOwn(exported.bundle,'provider_revision_ids') && !Object.hasOwn(exported.bundle.items[0],'id'),'portable fields')
    const input={agent_id:revised.id,bundle:exported.bundle}
    const imported=await m.import(input)
    ok(imported.created.length===1 && imported.duplicates===0,'import counts')
    const row=await m.get(imported.created[0].id)
    ok(row.agent_id===revised.id && row.origin==='import' && row.policy==='selected' && row.status==='pending','import constraints')
    const replay=await m.import(input)
    ok(!replay.created.length && replay.duplicates===1,'duplicate counts')
    const filtered=await m.export({project_id})
    ok(filtered.bundle.items.every(i=>i.slot!=='notes' && i.content!== '压力比与涡轮入口温度影响气体涡轮效率。'),'exclude source and local')
    const removed=await m.deleteAgent(revised)
    ok(removed.forgotten===1 && !(await m.agents()).items.some(i=>i.id===revised.id),'forget copied identity')
    await fails(()=>m.get(row.id),404)
  },{project_id:pid,agent_id:agentA})
  pass('copy and rename identity, private export and import, deduplication and identity deletion')
}
