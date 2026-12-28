import { call,check,pass,tap,scope,open } from './harness.mjs'
import { add } from './review.mjs'

export default async function sharing(s) {
  const {a,b,pid} = s
  await open(a)
  await scope(a,pid)
  await tap(a,'[data-id="' + s.source.id + '"] button')
  check(JSON.parse(await a.textContent('#source')).source_block_id === s.doc.source_block_id && !await a.isVisible('#share'),'read-only source UI')
  const id = await add(a,'项目审阅统一使用涡轮压力比图例。','project_legend')
  await tap(a,'#confirm')
  await scope(b,pid,'',true)
  check(await b.locator('#list .row').count() === 0,'shared list initially empty')
  await tap(a,'#share',{approve:true})
  const stale = await call(a,async ({m,ok},id)=>{
    const item=await m.get(id)
    ok(item.share && item.share.provider_revision_ids.length === 0,'read only')
    return {id,version:item.version,sharing_version:item.sharing_version}
  },id)
  await tap(b,'#filter button')
  await tap(b,'#list .row button')
  check((await b.textContent('#text')).includes('统一使用涡轮') && !await b.isVisible('#edit') && !await b.isVisible('#history'),'shared UI')
  await call(b,async ({m,ok,fails},{id,project_id})=>{
    const item=await m.get(id)
    ok(item.scope === 'shared' && !(await m.search({project_id})).items.some(i=>i.id===id),'shared specific scope')
    await fails(()=>m.versions(id),[403,404])
    await fails(()=>m.edit(id,{expected_version:item.version,content:'项目审阅增加示意图。'}),[403,404])
    ok(!(await m.ownership()).items.some(i=>i.id===id),'shared excluded from ownership')
  },{id,project_id:pid})
  pass('shared member reads current content only, cannot edit or see prior versions')
  await tap(a,'#withdraw')
  await tap(b,'#filter button')
  check(await b.locator('#list .row').count() === 0 && !(await b.textContent('#text')),'withdraw clears details')
  await call(b,async ({m,fails},id)=>{ await fails(()=>m.get(id),[403,404]) },id)
  s.shareable = await call(a,async ({m,fails,ok,pin},stale)=>{
    const current = await m.get(stale.id)
    ok(!current.share && current.sharing_version !== stale.sharing_version,'updated share version')
    await fails(()=>m.share(stale,[]),409,'memory_conflict')
    return pin(current)
  },stale)
  pass('withdrawal removes visibility and rejects old sharing version')
}
