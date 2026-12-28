import { call,check,open,scope,pass,tap } from './harness.mjs'

export default async function projects(s) {
  const {a,b,member} = s
  await a.locator('#newProject').evaluate(form=>{ form.parentElement.open=true })
  await a.fill('#content','仅属于全局范围的未提交候选')
  await a.fill('#projectName','涡轮效率研究')
  await tap(a,'#newProject button')
  s.pid = await a.inputValue('#project')
  check(s.pid,'new project')
  check(await a.inputValue('#content') === '', 'creating a project clears the previous draft')
  s.second = await call(a,async ({c,body,ok},pid)=>{
    const rights = (await c.capabilities({projectId:pid})).project
    ok(rights.id === pid && rights.can_manage && rights.can_write,'owner project rights')
    const other = await body(c.api.POST('/api/v1/projects',{body:{title:'独立项目',visibility:'private'}}))
    return other.id
  },s.pid)
  await call(b,async ({c,body,ok},ids)=>{
    const mine = await body(c.api.GET('/api/v1/projects'))
    ok(!mine.items.some(p=>ids.includes(p.id)),'hidden projects')
  },[s.pid,s.second])
  const role = async role=>call(a,async ({c,body,ok},{id,user_id,role})=>{
    const x = await body(c.api.POST('/api/v1/projects/{id}/members',{params:{path:{id}},body:{user_id,role}}))
    ok(x.role === role && x.user_id === user_id,'role assigned')
  },{id:s.pid,user_id:member,role})
  await role('viewer')
  await call(b,async ({c,ok},projectId)=>{
    const p = (await c.capabilities({projectId})).project
    ok(p.id === projectId && !p.can_write,'viewer')
  },s.pid)
  await role('editor')
  await call(b,async ({c,ok},projectId)=>{
    const p = (await c.capabilities({projectId})).project
    ok(p.id === projectId && p.can_write && !p.can_manage,'editor')
  },s.pid)
  pass('two private projects, viewer to editor transition')
  for (const [page,key] of [[a,'agentA'],[b,'agentB']]) {
    await open(page)
    await scope(page,s.pid)
    await page.locator('#newAgent').evaluate(form=>{ form.parentElement.open=true })
    await page.fill('#content','只供项目本人使用的草稿')
    await page.fill('#question','上一个范围的问题')
    const mode = page === a ? 'off' : 'selected'
    await page.selectOption('#mode',mode)
    await page.fill('#agentName','同行评阅')
    await tap(page,'#newAgent button')
    s[key] = await page.inputValue('#agent')
    check(s[key],'identity created')
    check(await page.inputValue('#content') === '' && await page.inputValue('#question') === '' &&
      await page.inputValue('#mode') === mode, 'creating an identity clears drafts without turning on automatic recall')
    await page.selectOption('#mode','auto')
  }
  check(s.agentA !== s.agentB,'same template independent identities')
  pass('same template, two separate identities')
  s.doc = await call(a,async ({c,body,ok},project_id)=>{
    const file = new File(['# Gas turbine\n\nGas turbine efficiency depends on the pressure ratio and turbine inlet temperature.'], 'turbine.md',{type:'text/markdown'})
    const {id,revision_id,job_id} = await c.upload(file,{project_id})
    if (job_id) {
      const job = await c.waitForJob(job_id,{signal:AbortSignal.timeout(90000)})
      ok(job.status === 'succeeded','parse job ' + job.status)
    }
    const blocks = await body(c.api.GET('/api/v1/documents/{id}/blocks',{params:{path:{id},query:{revision_id}}}))
    const b = blocks.items.find(row=>row.text.includes('pressure ratio'))
    ok(b?.id && b.revision_id === revision_id && b.document_id === id,'document source')
    return {document_id:id,revision_id,source_block_id:b.id}
  },s.pid)
  await call(b,async ({c,body,ok},{document_id:id,revision_id,source_block_id:block_id})=>{
    const blocks = await body(c.api.GET('/api/v1/documents/{id}/blocks',{params:{path:{id},query:{revision_id,block_id}}}))
    ok(blocks.items[0].id === block_id && blocks.items[0].text.includes('pressure ratio'),'team source')
  },s.doc)
  pass('Markdown upload and matching shared source block')
}
