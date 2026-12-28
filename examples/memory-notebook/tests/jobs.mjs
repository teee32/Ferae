import { call,check,pass,open } from './harness.mjs'
export default async function jobs(s) {
  const {a,b} = s
  const state = await call(a,async ({m,ok})=>{
    const key = crypto.randomUUID()
    const first = await m.organize({key})
    const again = await m.organize({key})
    ok(first.id === again.id,'job idempotency')
    const {id} = first
    const signal=AbortSignal.timeout(45000)
    let cursor,terminal
    for await (const item of m.jobEvents(id,{signal})) {
      ok(item.id === id && typeof item.event_cursor === 'string' && /^\d+$/.test(item.event_cursor),'cursor')
      cursor = item.event_cursor
      break
    }
    const recovered = await m.job(id)
    ok(cursor && BigInt(recovered.event_cursor)>=BigInt(cursor),'recover snapshot')
    for await (const item of m.jobEvents(id,{signal,cursor})) {
      ok(item.id === id && BigInt(item.event_cursor)>=BigInt(cursor),'reconnected cursor')
      if (['succeeded','cancelled','failed'].includes(item.status)) terminal = item
    }
    ok(terminal?.status === 'succeeded','organize terminal ' + terminal?.status)
    let replay
    for await (const item of m.jobEvents(id,{signal,cursor:terminal.event_cursor})) replay = item
    ok(replay?.status === terminal.status && replay.event_cursor === terminal.event_cursor,'terminal replay')
    const recent = await m.jobs()
    ok(recent.items.filter(t=>t.id===id).length === 1,'unique job')
    return {id,from:cursor,to:terminal.event_cursor}
  })
  await call(b,async ({m,fails},id)=>{ await fails(()=>m.job(id),404,'memory_job_not_found') },state.id)
  pass('job idempotency, snapshot recovery, SSE resume and terminal replay ' + state.from + ' -> ' + state.to)
  await open(a)
  check((await a.textContent('#job')).includes('succeeded'),'job restored on refresh')
  const cancel = await call(a,async ({m,ok})=>{
    const {id} = await m.organize({key:crypto.randomUUID()})
    try { await m.cancelJob(id) } catch(e) { if (e.status !== 409) throw e }
    const terminal = await m.waitForJob(id,{signal:AbortSignal.timeout(45000)})
    const readback = await m.job(id)
    ok(terminal.status === readback.status && ['cancelled','succeeded'].includes(readback.status),'cancel result')
    return readback.status
  })
  s.cancel = cancel
  pass('cancel requested, actual terminal ' + cancel)
}
