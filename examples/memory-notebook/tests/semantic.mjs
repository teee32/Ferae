import { call,pass } from './harness.mjs'
export default async function semantic(s){
  const {a,pid,providers:{embedding},records:{project},shareable} = s
  const result = await call(a,async ({m,ok,fails},{project_id,embedding,project,shareable})=>{
    const provider_revision_id = embedding.revision_id
    const query={project_id,provider_revision_id,q:(await m.get(project.id)).content}
    await fails(()=>m.recall({...query,mode:'semantic'}),409,'memory_index_missing')
    const hybrid=await m.recall({...query,mode:'hybrid'})
    ok(hybrid.mode==='fulltext','no index fallback ' + hybrid.mode)
    const one=await m.index(project,provider_revision_id)
    ok(one.dimensions>0 && one.id===project.id && one.version===project.version,'single index')
    const task=await m.schedule({kind:'index',provider_revision_id,grant_id:embedding.grant_id,items:[shareable]},{key:crypto.randomUUID()})
    const result=await m.waitForJob(task.id,{signal:AbortSignal.timeout(45000)})
    ok(result.status==='succeeded' && result.progress.indexed===1,'batch index ' + result.status + ' ' + result.error_code)
    const semantic=await m.recall({...query,mode:'semantic'})
    ok(semantic.mode==='semantic' && semantic.items.some(i=>i.item.id===project.id && i.reason==='semantic'),'semantic result')
    const keyword=await m.recall({...query,q:'涡轮',mode:'semantic'})
    ok(keyword.mode==='semantic' && keyword.items.length && keyword.items.every(i=>i.reason==='semantic'),'semantic keyword regression')
    const blended=await m.recall({...query,mode:'hybrid'})
    ok(blended.mode==='hybrid' && blended.items.length,'hybrid result')
    ok((await m.stats({project_id})).indexed>=2,'index stats')
    return {dimensions:one.dimensions,count:semantic.items.length,reason:semantic.items[0].reason}
  },{project_id:pid,embedding,project,shareable})
  s.dimensions=result.dimensions
  pass('explicit index permission, hybrid fallback and batch index, fixture vectors ' + result.dimensions + ' dimensions, item reason ' + result.reason)
}
