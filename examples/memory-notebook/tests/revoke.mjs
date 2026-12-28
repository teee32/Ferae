import { call,pass } from './harness.mjs'
import { release } from './fixtures.mjs'
export default async function revoke(s) {
  await release(s)
  for (const page of [s.a,s.b]) {
    await call(page,async ({c,m,ok},{pid,refs})=>{
      const profiles=(await c.capabilities({projectId:pid})).account.providers
      for (const profile of Object.values(refs)) {
        ok(profiles.find(p=>p.id===profile.id)?.execution==='grant_required','grant gone')
      }
      const p=await m.settings()
      ok(p.enabled && p.provider_revision_ids.length>0,'grant and permission independent')
      await m.configure({expected_version:p.version,provider_revision_ids:[],auto_capture:false,include_shared:false})
      ok(!(await m.settings()).provider_revision_ids.length,'clear consent')
    },{pid:s.pid,refs:s.providers})
  }
  s.released=true
  pass('model execution revoked independently of account settings on both sessions')
}
