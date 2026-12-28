import { call,pass } from './harness.mjs'
export default async function nodes(s) {
  const {a,pid,providers:{chat},agentA,prefA}=s
  const count = await call(a,async ({c,m,ok},{pid,chat,agentA,prefA})=>{
    const signal=AbortSignal.timeout(90000)
    const agents=c.project(pid,signal).agents
    const options=await agents.options()
    ok(options.models.some(model=>model.id===chat.id && model.revision_id===chat.revision_id),'agent model')
    const goal='What affects gas turbine efficiency?'
    const task={goal,kind:'model',provider_id:chat.id,expected_provider_revision_id:chat.revision_id}
    const tasks=[{...task,key:'selected',memory:m.select([prefA],agentA)},
      {...task,key:'temporary',depends_on:['selected'],memory:{mode:'off'}}]
    const group = await agents.start({goal,tasks,max_concurrency:1},crypto.randomUUID())
    let latest = await agents.show(group.id)
    if (latest.status==='running') {
      for await (const event of agents.watch(group.id,latest.event_cursor,signal)) {
        if (event.kind==='group') {
          latest=await agents.show(group.id)
          if (latest.status!=='running') break
        }
      }
    }
    latest=await agents.show(group.id)
    ok(latest.status==='succeeded','agent status '+latest.status)
    for (const node of latest.tasks) {
      ok(node.status==='succeeded' && node.run_id && node.result?.text,'node result')
      const {items}=await m.uses('agent_job',node.run_id)
      if(node.key==='selected') ok(items.length===1 && items[0].relation==='direct' && items[0].id===prefA.id,'node selected')
      if(node.key==='temporary') ok(!items.length,'node off')
    }
    return latest.tasks.length
  },{pid,chat,agentA,prefA})
  pass('Agent static graph, per-node controls and agent_job receipts for ' + count + ' nodes')
}
