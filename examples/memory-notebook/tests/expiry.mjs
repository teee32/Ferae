import { call,pass,check,open,scope,tap,logout,login } from './harness.mjs'

export default async function expiry(s) {
  const {a,b,pid,member,doc,agentB,prefB} = s
  const expiredId = await call(a,async ({m,ok,pin,fails})=>{
    const ends = Date.now()+2600
    const expires_at = new Date(ends).toISOString()
    const row = await m.create({content:'短期测量采用蓝色标记。',category:'preference',slot:'color',expires_at,confirmed:true})
    ok(!row.expired && row.status==='confirmed','live before expiry')
    await new Promise(resolve=>setTimeout(resolve,Math.max(0,ends-Date.now()+250)))
    const expired = await m.get(row.id)
    ok(expired.expired && (await m.stats({expired:true})).expired>0,'expiry filters')
    ok(!(await m.recall({q:'蓝色'})).items.some(i=>i.item.id===row.id),'expired automatic')
    await fails(()=>m.recall({q:'蓝色',items:[pin(row)]}),[404,409])
    return expired.id
  })
  await open(a)
  await tap(a,'[data-id="'+expiredId+'"] button')
  check(await a.isDisabled('#correction') && await a.isDisabled('#saveEdit') && await a.isEnabled('#forget') &&
    (await a.textContent('#facts')).includes('已过期'), 'expired entries cannot be edited in place')
  await tap(a,'#forget',{approve:true})
  pass('expiration excludes automatic and pinned recall')
  const paging = await call(a,async ({m,pin})=>{
    const identity = await m.createAgent({name:'翻页验收'})
    for (let i=1;i<=9;i++) {
      await m.create({agent_id:identity.id,content:'蓝色记录第'+i+'项',category:'observation',confirmed:true})
    }
    return pin(identity)
  })
  await open(a)
  await scope(a,'',paging.id)
  const pins = a.locator('#list [data-pin]')
  check(await pins.count() === 8, 'eight selectable entries fit on a page')
  await pins.first().check()
  await pins.last().check()
  await tap(a,'#next')
  check(await pins.count() === 1 && !await pins.first().isChecked(), 'next page excludes previous pins')
  await tap(a,'#prev')
  check(await pins.count() === 8 && !await a.locator('#list [data-pin]:checked').count(), 'returning requires new selection')
  await call(a,async ({m,ok},identity)=>ok((await m.deleteAgent(identity)).forgotten === 9,'forget pagination records'),paging)
  await open(a)
  pass('page selection is scoped to the current eight entries')
  await logout(b)
  await login(b,'读者乙')
  await open(b)
  await scope(b,pid,agentB)
  await tap(b,'[data-id="'+prefB.id+'"] button')
  check((await b.textContent('#text')).includes('归纳结论'),'B restored private preference')
  const owned = await call(b,async ({m,ok,pin},{project_id,doc})=>{
    const candidate = await m.create({category:'observation',project_id,source:{kind:'block',...doc},
      content:'入口温度是评估效率时的观测量。'})
    const row = await m.confirm(candidate)
    ok(row.origin==='source','member source')
    return pin(row)
  },{project_id:pid,doc})
  await call(a,async ({c,body},{id,userId})=>{
    await body(c.api.DELETE('/api/v1/projects/{id}/members/{userId}',{params:{path:{id,userId}}}))
  },{id:pid,userId:member})
  await tap(b,'#filter button',{allowError:true})
  check(!(await b.textContent('#text')) && !await b.locator('#list .row').count(),'revoked clears detail')
  await call(b,async ({m,ok,fails},{owned,prefB})=>{
    await fails(()=>m.get(owned.id),[403,404])
    await fails(()=>m.get(prefB.id),[403,404])
    const mine=(await m.ownership()).items.find(i=>i.id===owned.id)
    ok(mine && mine.version===owned.version && !('content' in mine),'minimal ownership')
    const removal=await m.forget(mine)
    ok(removal.status==='forgotten' && !(await m.ownership()).items.some(i=>i.id===mine.id),'owner forget after access loss')
  },{owned,prefB})
  pass('project removal clears UI, metadata-only ownership still allows forgetting inaccessible source')
  await open(b)
  check(await b.locator('#project option').count()===1,'hidden project after reload')
}
