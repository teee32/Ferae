import { check,pass,call,scope,tap,open } from './harness.mjs'

export async function add(page,content,slot='') {
  await page.fill('#content',content)
  await page.fill('#slot',slot)
  await tap(page,'#add button')
  check(await page.textContent('#text') === content && (await page.textContent('#facts')).includes('待确认'),'pending detail')
  return page.locator('.current').getAttribute('data-id')
}
export default async function review(s) {
  const {a,b,pid,agentA,agentB} = s
  const q = 'What affects gas turbine efficiency?'
  for (const [page,agent_id,key,content] of [
    [a,agentA,'prefA','我偏好先列出涡轮效率的结论，再说明证据。'],
    [b,agentB,'prefB','我偏好先给出涡轮效率的证据，再归纳结论。']
  ]) {
    const id = await add(page,content,'format')
    check(JSON.parse(await page.textContent('#source')).kind === 'manual','manual source')
    await page.fill('#question',q)
    await tap(page,'#recall')
    check(!(await page.textContent('#answer')).includes(content),'pending hidden')
    await tap(page,'#confirm')
    await tap(page,'#recall')
    check((await page.textContent('#answer')).includes(content),'confirmed recall')
    s[key] = await call(page,async ({m,ok,pin},{id,agent_id,project_id})=>{
      const i=await m.get(id)
      ok(i.status === 'confirmed' && i.scope === 'agent_project' && i.agent_id === agent_id &&
        i.project_id === project_id && i.use_count === 0,'scope and idle preview')
      return pin(i)
    },{id,agent_id,project_id:pid})
  }
  pass('pending vs confirmed, two different preferences, preview use counts unchanged')
  for (const [page,other] of [[a,s.prefB],[b,s.prefA]]) {
    await call(page,async ({m,fails,ok},other)=>{
      await fails(()=>m.get(other.id),[403,404])
      await fails(()=>m.versions(other.id),[403,404])
      ok(!(await m.ownership()).items.some(i=>i.id===other.id),'private ownership')
    },other)
  }
  pass('member and workspace owner cannot read each other’s private records')
  const old = s.prefA
  const next = '我偏好分点列出涡轮效率结论，然后列举支持证据。'
  const secondView = await a.context().newPage()
  try {
    await open(secondView)
    await scope(secondView,pid,agentA)
    await tap(secondView,'.row button')
    await secondView.fill('#correction','我偏好表格对照和附录。')
    await a.fill('#correction',next)
    await tap(a,'#edit button:not(#forget)')
    check(await a.textContent('#text') === next && (await a.textContent('#versions')).includes('再说明证据'),'version history')
    await tap(secondView,'#edit button:not(#forget)',{allowError:true})
    check((await secondView.textContent('#notice')).includes('memory_conflict') && await secondView.textContent('#text') === next &&
      await secondView.inputValue('#correction') === '我偏好表格对照和附录。','409 refreshed preserving draft')
    if (await a.isVisible('#confirm')) await tap(a,'#confirm')
  } finally { await secondView.close() }
  pass('two actual tabs, stale write rejected, refreshed item and retained draft')
  const replacement = await add(a,'我偏好先说明涡轮效率结论，然后附上两条依据。','format')
  check((await a.textContent('#compare')).includes(next),'show conflicting version')
  await call(a,async ({m,ok,fails},id)=>{
    const row = await m.get(id)
    ok(row.conflict && row.status === 'pending','replacement conflict')
    await fails(()=>m.confirm(row),409,'memory_conflict')
  },replacement)
  await tap(a,'#confirm')
  s.prefA = await call(a,async ({m,ok,pin},{replacement,old})=>{
    const item = await m.get(replacement)
    ok(item.status === 'confirmed' && item.replaces === old.id && (await m.get(old.id)).status === 'superseded','explicit replacement')
    const history = await m.versions(old.id)
    ok(history.items.length >= 2 && history.items[0].version > history.items[1].version,'ordered versions')
    return pin(item)
  },{replacement,old})
  await tap(a,'[data-id="'+old.id+'"] button')
  check(await a.isDisabled('#correction') && await a.isDisabled('#saveEdit') && await a.isEnabled('#forget') &&
    (await a.textContent('#versions')).includes(next), 'superseded history stays readable and erasable')
  await tap(a,'[data-id="'+replacement+'"] button')
  check(await a.isEnabled('#correction') && await a.isEnabled('#saveEdit'), 'editing re-enabled for replacement')
  pass('slot conflict requires current prior version and supersedes the old record')
  const rejected = await add(a,'我希望参考图放入附表。','illustration')
  await tap(a,'#reject',{approve:true})
  const forgotten = await add(a,'我希望页脚保留涡轮规格。','footer')
  await tap(a,'#confirm')
  await tap(a,'#forget',{approve:false})
  check(await a.isVisible('#detail'),'reject deletion dialog')
  await tap(a,'#forget',{approve:true})
  await call(a,async ({m,ok,fails},{rejected,forgotten,project_id,agent_id,q})=>{
    const available = (await m.ownership()).items
    const preview = await m.recall({project_id,agent_id,q})
    for (const id of [rejected,forgotten]) {
      await fails(()=>m.get(id),[403,404])
      await fails(()=>m.versions(id),[403,404])
      ok(!available.some(i=>i.id===id) && !preview.items.some(i=>i.item.id===id),'removal')
    }
  },{rejected,forgotten,project_id:pid,agent_id:agentA,q})
  pass('rejection and confirmed forgetting clear ownership, prior versions and recall')
}
