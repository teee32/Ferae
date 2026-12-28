import { pass,call } from './harness.mjs'

export default async function scopes(s) {
  const {a,pid,agentA,second,prefA,doc} = s
  s.records = await call(a,async ({m,ok,pin,fails},{project_id,agent_id,second,prefA})=>{
    const create = async (scope,content,slot,policy='auto') => {
      const i = await m.create({...scope,category:'preference',content,confirmed:true,slot,policy})
      ok(i.status === 'confirmed' && i.policy === policy,'direct approval')
      return i
    }
    const personal = await create({},'我喜欢温度统一使用摄氏度。','units')
    const agent = await create({agent_id},'我偏好检查压力比的有效数字。','precision')
    const project = await create({project_id},'我偏好先给出气体涡轮的核心指标。','metrics')
    const other = await create({project_id:second},'我偏好第二项目使用单独的目录。','structure')
    const local = await create({project_id},'我偏好在本地整理涡轮草稿。','notes','local')
    const manual = await create({project_id},'我偏好在必要时附上气体涡轮效率图例。','legend','selected')
    for (const [scope,expected] of [
      [{},[personal]], [{agent_id},[agent]], [{project_id},[project,local,manual]],
      [{agent_id,project_id},[prefA]], [{project_id:second},[other]]
    ]) {
      const result = await m.search({...scope,status:'confirmed',limit:1})
      const ids = result.items.map(i=>i.id)
      if (result.has_more) ids.push(...(await m.search({...scope,status:'confirmed',offset:1})).items.map(i=>i.id))
      const stats = await m.stats({...scope,status:'confirmed'})
      ok(stats.total === expected.length && expected.every(i=>ids.includes(i.id)) && ids.length === new Set(ids).size,'pagination and scope')
    }
    const query = {project_id,agent_id,q:'涡轮'}
    const ids = async ()=>(await m.recall(query)).items.map(i=>i.item.id)
    const before = await ids()
    ok([prefA,project].every(i=>before.includes(i.id)) && [personal,agent,other,local,manual].every(i=>!before.includes(i.id)),'isolated recall')
    await fails(()=>m.recall({...query,items:[pin(personal)]}),[400,403,404,409])
    const settings = await m.settings()
    const enabled = await m.configure({expected_version:settings.version,across_projects:true})
    const cross = await ids()
    ok([other,local,manual].every(i=>!cross.includes(i.id)),'cross project exclusions')
    const broad = await m.recall({...query,items:[prefA,project,personal,agent].map(pin)})
    ok([prefA,project,personal,agent].every(i=>broad.items.some(t=>t.item.id === i.id)),'cross project opt in')
    const one = await m.recall({...query,items:[pin(manual)]})
    ok(one.mode === 'selected' && one.items.length === 1 && one.items[0].item.id === manual.id,'selected only')
    for (const row of [other,local]) await fails(()=>m.recall({...query,items:[pin(row)]}),[400,403,404,409])
    const restored = await m.configure({expected_version:enabled.version,across_projects:false})
    ok(!restored.across_projects,'restore isolated recall')
    return {personal:pin(personal),agent:pin(agent),project:pin(project),other:pin(other),local:pin(local),manual:pin(manual)}
  },{project_id:pid,agent_id:agentA,second,prefA})
  pass('four private scopes, second project, paging, stats, cross-project opt in, local and manual policies')
  s.source = await call(a,async ({m,c,ok,pin,body,fails},{project_id,doc})=>{
    let item = await m.create({project_id,category:'observation',content:'压力比与涡轮入口温度影响气体涡轮效率。',source:{kind:'block',...doc}})
    const src=item.source
    ok(item.status === 'pending' && item.origin === 'source' && src.kind === 'block' &&
      src.fingerprint && src.source_fingerprint && src.content_hash && src.source_block_id === doc.source_block_id,'source details')
    item = await m.confirm(item)
    ok(item.policy !== 'auto' && item.status === 'confirmed','source restrictions')
    const blocks = await body(c.api.GET('/api/v1/documents/{id}/blocks',{params:{path:{id:src.document_id},
      query:{revision_id:src.revision_id,block_id:src.source_block_id}}}))
    const found=blocks.items[0]
    ok(found.id === src.source_block_id && found.revision_id === src.revision_id && found.document_id === src.document_id &&
      found.text.includes('pressure ratio') && (!found.content_hash || found.content_hash === src.content_hash),'re-read evidence')
    await fails(()=>m.share(item,[]),[400,403,409])
    return pin(item)
  },{project_id:pid,doc})
  pass('source-backed record validated against immutable Markdown, no sharing')
}
