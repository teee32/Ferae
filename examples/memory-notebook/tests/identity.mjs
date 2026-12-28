import { check,pass,open,call,register,secret,logout,login,kitContract,tap } from './harness.mjs'

export default async function identity(s) {
  const {a,b} = s
  await open(a)
  check(await a.isVisible('#entry') && !await a.isVisible('#login'),'blank instance only')
  const publicInfo = await call(a,async ({c,user,ok})=>{
    const cap = await c.capabilities()
    ok(!user && cap.scope === 'anonymous' && !cap.account && !cap.project,'anonymous isolation')
    ok(cap.memory.available && !cap.memory.default_enabled && cap.memory.scopes.length === 5,'discovery')
    return [cap.product,cap.version,cap.contract_version,cap.memory.modes.join('/')]
  })
  pass('anonymous capabilities ' + publicInfo.join(' '))
  await register(a,'读者甲',await secret('bootstrap_token'))
  const contract = await kitContract()
  s.owner = await call(a,async ({c,user,m,ok},expected)=>{
    const r = await c.request('/api/v1/openapi.json')
    ok(r.ok,'live contract')
    const live = await r.json()
    const paths = Object.entries(live.paths).filter(([path])=>path.startsWith('/api/v1/memory/'))
    const hash = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(paths)))
    const hex = new Uint8Array(hash).toHex()
    ok(hex === expected.digest && expected.version === live.info.version && paths.length === expected.count,'kit alignment')
    const prefs = await m.settings()
    ok(prefs.version === 0 && !prefs.enabled && !prefs.provider_revision_ids.length,'defaults')
    ok(user.role === 'owner' && (await c.capabilities()).account.can_manage_workspace,'owner')
    return user.id
  },contract)
  pass('owner registration and matching OpenAPI memory paths ' + contract.count)
  await logout(a)
  await login(a,'读者甲')
  await open(b)
  const invitation = await call(a,async ({c,body})=>(await body(c.api.POST('/api/v1/invitations',{
    body:{role:'member',expires_in_days:1}
  }))).token)
  await register(b,'读者乙',invitation)
  s.member = await call(b,async ({user,ok,m})=>{
    ok(user.role === 'member' && (await m.settings()).version === 0,'member defaults')
    return user.id
  })
  check(s.owner !== s.member,'separate accounts')
  await logout(b)
  await login(b,'读者乙')
  pass('member invitation and both passkey logins')
  for (const page of [a,b]) {
    await page.check('#enabled')
    await tap(page,'#save')
    await call(page,async ({m,ok,fails})=>{
      const p = await m.settings()
      ok(p.enabled && p.version === 1 && p.token_budget === 512 && p.provider_revision_ids.length === 0,'enabled')
      await fails(()=>m.configure({expected_version:0,enabled:false}),409,'memory_conflict')
      ok((await m.settings()).enabled,'settings collision')
    })
  }
  pass('explicit opt in and stale settings')
}
