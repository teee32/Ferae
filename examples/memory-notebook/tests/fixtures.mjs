import { call,check,secret,pass,open,tap } from './harness.mjs'

export async function release(s) {
  if (!s.providers) return
  await call(s.a,async ({c,ok},refs)=>{
    for (const p of Object.values(refs)) {
      const rows = []
      for await (const row of c.credentials.grants({provider_id:p.id})) rows.push(row)
      const target = rows.find(g=>g.id === p.grant_id)
      ok(target?.can_revoke || target?.active === false,'review grant')
      if (target.active) await c.credentials.revoke(p.grant_id)
      for await (const row of c.credentials.grants({provider_id:p.id})) ok(!row.active,'revoke temporary grant')
    }
  },s.providers)
  pass('temporary grants inactive on re-read')
}
export default async function fixture(s) {
  const {a,b,pid} = s
  // Test authorization applies only to this disposable workspace and the exact local
  // fixture profiles. The generated test vault intentionally has no retained recovery.
  s.providers = await call(a,async ({c,ok,user},key)=>{
    ok(user.role === 'owner' && (await c.capabilities()).account.can_manage_workspace,'workspace fixture issuer')
    const {vault} = await c.credentials.createVault({
      name:'临时协议测试',scope:'workspace',primary:{kind:'password',password:crypto.randomUUID()}
    })
    const refs = {}
    try {
      for (const purpose of ['chat','embedding']) {
        const model = 'fixture-' + purpose
        const base_url = 'http://127.0.0.1:4335/v1'
        const p = await c.credentials.createProvider({scope:'workspace',vault_id:vault.id,protocol:'openai',
          base_url,name:'本地协议 ' + purpose,model,purpose},key)
        ok(p.base_url === base_url && p.scope === 'workspace' && p.purpose === purpose && p.model === model &&
          p.protocol === 'openai' && p.vault_id===vault.id && p.revision_id,'verify destination')
        const before = (await c.capabilities()).account.providers.find(i=>i.id===p.id)
        ok(before?.execution === 'grant_required','before grant ' + before?.execution)
        const grant = await c.credentials.grant(p,{mode:'temporary',expires_at:new Date(Date.now()+8*60_000).toISOString()})
        refs[purpose]={id:p.id,revision_id:p.revision_id,grant_id:grant.id}
        ok(grant.mode === 'temporary' && grant.revision_id === p.revision_id,'temporary grant')
      }
      return refs
    } catch(e) {
      for (const item of Object.values(refs)) await c.credentials.revoke(item.grant_id)
      throw e
    } finally { c.credentials.lock(vault.id) }
  },await secret('fixture_key'))
  const {chat,embedding}=s.providers
  for (const page of [a,b]) {
    const purpose=await call(page,async ({c,m,ok},{chat,projectId})=>{
      const cap = await c.capabilities({projectId})
      const p = cap.account.providers.find(i=>i.id === chat.id && i.revision_id === chat.revision_id)
      ok((await m.settings()).provider_revision_ids.length===0,'no implicit consent')
      return p?.execution
    },{chat,projectId:pid})
    check(purpose === 'authorized','workspace grant visible ' + purpose)
  }
  pass('workspace fixture profiles temporarily authorized without granting memory consent')
  const baseline = await call(a,async ({c,m,ok},{project_id,document_id,provider_id})=>{
    const answer = await c.project(project_id).ask('What affects gas turbine efficiency?',{
      provider_id,document_ids:[document_id],retrieval_mode:'fulltext'
    })
    ok(answer.answer?.length && answer.citations?.length,'old client request')
    const uses = await m.uses('conversation',answer.id)
    return uses.items.length
  },{project_id:pid,document_id:s.doc.document_id,provider_id:chat.id})
  check(baseline===0,'no memory before revision consent')
  pass('old request shape without memory and no model permission for memory')
  for (const page of [a,b]) {
    await open(page)
    await page.locator('#prefs summary').click()
    const revisions = page===a ? [chat.revision_id,embedding.revision_id] : [chat.revision_id]
    for (const id of revisions) await page.check('#destinations input[value="'+id+'"]')
    if (page === b) await page.check('#include_shared')
    if (page === a) await page.check('#auto_capture')
    await tap(page,'#save',{approve:false})
    check(await call(page,async ({m})=>(await m.settings()).provider_revision_ids.length)===0,'deny data sharing')
    await tap(page,'#save',{approve:true})
    await call(page,async ({m,ok},revisions)=>{
      const p = await m.settings()
      ok(p.provider_revision_ids.length===revisions.length && revisions.every(id=>p.provider_revision_ids.includes(id)),'exact revision consent')
    },revisions)
  }
  pass('separate deny and allow model-revision consent for both accounts')
}
