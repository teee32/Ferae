import { check,pass,call,tap,scope,choose } from './harness.mjs'

export default async function chat(s){
  const {a,b,pid,doc,providers:{chat}} = s
  for(const [page,agent,own,other] of [[a,s.agentA,s.prefA,s.prefB],[b,s.agentB,s.prefB,s.prefA]]) {
    await scope(page,pid,agent)
    await choose(page,'#doc',doc.document_id)
    await choose(page,'#model',chat.id)
    await page.fill('#question','What affects gas turbine efficiency?')
    await page.check('[data-pin="' + own.id + '"]')
    await choose(page,'#mode','selected')
    await tap(page,'#recall')
    check((await page.textContent('#answer')).includes('selected'),'selection preview UI')
    await tap(page,'#ask')
    check((await page.textContent('#answer')).includes('直接使用 · selected') &&
      (await page.textContent('#answer')).includes('原文 ·'),'selected receipt and verified quote UI')
    await call(page,async ({m,c,body,ok},{own,other,project_id,doc})=>{
      const turns = await body(c.api.GET('/api/v1/conversations',{params:{query:{project_id}}}))
      const turn = turns.items[0]
      ok(turn.answer && turn.citations.some(c=>c.document_id===doc.document_id && c.revision_id === doc.revision_id &&
        c.source_block_id===doc.source_block_id),'answer citations')
      const {items} = await m.uses('conversation',turn.id)
      ok(items.length===1 && items[0].relation==='direct' && items[0].id===own.id &&
        items[0].version===own.version && items[0].tokens>0 && !items.some(i=>i.id===other.id),'own exact pin')
      ok((await m.get(own.id)).use_count>0,'actual use recorded')
    },{own,other,project_id:pid,doc})
    await choose(page,'#mode','auto')
    await tap(page,'#ask')
    check((await page.textContent('#answer')).includes('直接使用'),'auto receipt visible')
    await call(page,async ({m,c,body,ok},{own,other,project_id})=>{
      const turns = await body(c.api.GET('/api/v1/conversations',{params:{query:{project_id}}}))
      const {items} = await m.uses('conversation',turns.items[0].id)
      ok(items.some(i=>i.relation==='direct' && i.id===own.id && i.version===own.version) &&
        !items.some(i=>i.id===other.id),'auto scoped receipt')
    },{own,other,project_id:pid})
    await choose(page,'#mode','off')
    await page.fill('#question','What affects gas turbine efficiency?')
    await tap(page,'#ask')
    check((await page.textContent('#answer')).includes('使用回执 · 0 项'),'temporary no receipt')
    pass((page===a?'A':'B') + ' UI selected and automatic receipts, source block verified, temporary request with zero uses')
  }
  const opts={project_id:pid,provider_id:chat.id,document_ids:[doc.document_id],retrieval_mode:'fulltext'}
  const report = await call(a,async ({c,m,ok},opts)=>{
    const history = await m.ownership()
    const question = '我偏好研究摘要使用短句。What affects gas turbine efficiency?'
    const file = new File(['# Style and gas turbine\n\n' + question +
      '\nGas turbine efficiency depends on the pressure ratio and turbine inlet temperature.'], 'style.md',{type:'text/markdown'})
    const upload = await c.upload(file,{project_id:opts.project_id})
    if (upload.job_id) ok((await c.waitForJob(upload.job_id,{signal:AbortSignal.timeout(60000)})).status==='succeeded','second document')
    const selected = {...opts,question,document_ids:[upload.id]}
    const temporary = await c.project(opts.project_id).ask(question,{...selected,memory:{mode:'off'}})
    ok(!(await m.uses('conversation',temporary.id)).items.length &&
      (await m.ownership()).items.length===history.items.length,'temporary never captures')
    const stages=[]
    let turn
    for await (const frame of c.conversation(selected,
      {signal:AbortSignal.timeout(60000)})) {
      if (frame.type==='progress') stages.push(frame.data.stage)
      if (frame.type==='complete') turn=frame.data
    }
    ok(stages.length && turn?.answer && turn.citations?.length,'SSE complete')
    const {items}=await m.uses('conversation',turn.id)
    const capture=items.find(i=>i.relation==='capture')
    if(capture) {
      const candidate=await m.get(capture.id)
      ok(!history.items.some(i=>i.id===candidate.id) && candidate.status==='pending' &&
        candidate.source.kind==='conversation' && candidate.source.id===turn.id,'new candidate provenance')
    }
    return {captured:!!capture,stages:stages.length,direct:items.filter(i=>i.relation==='direct').length}
  },opts)
  s.capture = report.captured
  check(report.captured,'candidate captured after opt in')
  pass('SSE old shape with '+report.stages+' progress events, direct '+report.direct+', capture '+report.captured)
  const counters = await call(a,async ({m,c,ok,fails},{opts,prefA,agentA})=>{
    const english = await m.create({project_id:opts.project_id,confirmed:true,category:'preference',slot:'reporting',
      content:'I prefer gas turbine efficiency summaries in small tables.'})
    const {project_id,...input} = opts
    const project = c.project(project_id)
    const q='What affects gas turbine efficiency?'
    const legacy = await project.ask(q,input)
    const receipt = await m.uses('conversation',legacy.id)
    ok(receipt.items.some(i=>i.id===english.id && i.version===english.version && i.relation==='direct'),'matching old shape')
    await m.forget(english)
    const old = await m.settings()
    const paused = await m.configure({expected_version:old.version,enabled:false})
    ok(!paused.enabled && (await m.get(prefA.id)).status==='confirmed','paused data kept')
    const answer=await project.ask(q,input)
    ok(answer.answer && !(await m.uses('conversation',answer.id)).items.length,'paused off')
    await fails(()=>project.ask(q,{...input,memory:m.select([prefA],agentA)}),409,['memory_disabled','memory_unavailable'])
    const current=await m.configure({expected_version:paused.version,enabled:true})
    const denied=await m.configure({expected_version:current.version,provider_revision_ids:[]})
    const plain=await project.ask(q,input)
    ok(plain.answer && !(await m.uses('conversation',plain.id)).items.length,'revoked memory permission')
    await fails(()=>project.ask(q,{...input,memory:m.select([prefA],agentA)}),409,['memory_disabled','memory_unavailable'])
    await m.configure({expected_version:denied.version,provider_revision_ids:old.provider_revision_ids})
    return true
  },{opts,prefA:s.prefA,agentA:s.agentA})
  check(counters,'pause and revoke')
  pass('pause and revoke: legacy questions continue, explicit pins fail closed')
}
