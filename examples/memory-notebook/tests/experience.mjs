import { call,pass } from './harness.mjs'

export default async function experience(s){
  const result=await call(s.a,async ({c,m,ok,pin},{project_id})=>{
    try {
    const signal=AbortSignal.timeout(80000)
    const flow=c.project(project_id,signal).workflows
    const template=await flow.create({name:'涡轮测量复核',visual:{
      concurrency:1,nodes:[
        {id:'n1',x:0,y:0,op:{kind:'input'}},
        {id:'n2',x:220,y:0,op:{kind:'tool',tool:'square'}},
        {id:'n3',x:440,y:0,op:{kind:'report'}}
      ],edges:[{source:'n1',target:'n2'},{source:'n2',target:'n3'}]
    }})
    const ids=[]
    let item
    for (const value of [4,5]) {
      const job=await flow.start({template_id:template.id,version:template.version,
        bindings:[{node:'n1',kind:'input',value}]},crypto.randomUUID())
      const final=await c.waitForJob(job.id,{signal})
      ok(final.status==='succeeded' && typeof final.event_cursor==='string','workflow result '+final.status)
      const steps=await flow.steps(job.id)
      ok(steps.items.some(step=>step.pins.node==='n2' && step.output?.value===value*value),'verified square')
      ids.push(job.id)
      item=await m.experience({project_id,job_id:job.id,event_cursor:final.event_cursor})
      ok(item.status==='pending' && item.origin==='outcome' && item.source.kind==='outcome' &&
        item.source.job_ids.includes(job.id) && item.source.cursors.includes(final.event_cursor),'task outcome pending')
    }
    ok(ids.every(id=>item.source.job_ids.includes(id)) && item.occurrences>=2,'merge receipts')
    const approved=await m.confirm(item)
    const reflection=await m.reflect(item.id)
    ok(reflection.can_propose,'method proposal available')
    const proposed=await m.proposal(pin(approved))
    ok(proposed.skill_draft.checklist.length && proposed.item_id===item.id,'proposal checklist')
    return {count:item.occurrences,workflow:!!proposed.workflow}
    } catch(e) { if (e.status) throw new Error('API ' + e.status + ' ' + e.code); throw e }
  },{project_id:s.pid})
  pass('two independent workflow receipts, approval and skill proposal, workflow draft ' + result.workflow)
}
