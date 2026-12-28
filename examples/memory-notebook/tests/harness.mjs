import { chromium } from 'playwright'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { start, origin } from '../serve.mjs'

export async function secret(name) {
  if (!['bootstrap_token','fixture_key'].includes(name)) throw new Error('unknown source')
  return (await readFile(join(process.argv[2], name), 'utf8')).trim()
}
export function check(value, label) {
  if (!value) throw new Error('CHECK ' + label)
}
export const pass = label => console.log('PASS',label)
export function safeError(e) {
  const lines = (e.stack ?? '').split('\n')
  return [lines[0].match(/(?:CHECK|API) [a-zA-Z0-9 ./_-]{1,90}/)?.[0] ?? e.name,
    ...lines.slice(1).filter(s=>s.includes('at ') && s.includes('.mjs:')).slice(0,4).map(s=>s.match(/[a-z0-9-]+\.mjs:\d+:\d+/i)?.[0])].join(' ')
}
export async function launch() {
  const server = await start()
  let browser
  try {
    browser = await chromium.launch({headless:true, executablePath:process.env.CHROME_BIN || undefined})
    console.log('Chromium', browser.version(), 'Node',process.version)
  } catch (e) { server.close(); throw e }
  const errors = []
  const traffic = { requests: 0, limited: 0, serverErrors: 0 }
  // Both virtual users and CORS preflights share one loopback address.
  // Wait between scenarios when the remaining allowance is small. Never
  // auto-replay writes or a model call after a refusal.
  let nextWindow = 0
  let allowance = Infinity
  let countAtReset = 0
  async function reader() {
    const context = await browser.newContext({viewport:{width:1400,height:1040},locale:'zh-CN'})
    const page = await context.newPage()
    page.setDefaultTimeout(15000)
    page.on('pageerror', e=>errors.push(e.name))
    page.on('response', response => {
      if (!response.url().startsWith('http://localhost:4333/api/')) return
      traffic.requests++
      const headers = response.headers()
      const limit = Number(headers['x-ratelimit-limit'])
      const left = Number(headers['x-ratelimit-remaining'])
      const reset = Number(headers['x-ratelimit-reset'])
      if (limit >= 200 && Number.isFinite(left) && reset >= 0 && reset <= 60) {
        allowance = left
        nextWindow = Date.now() + reset * 1000
      }
      if (response.status() === 429) traffic.limited++
      if (response.status() >= 500) traffic.serverErrors++
    })
    const cdp = await context.newCDPSession(page)
    await cdp.send('WebAuthn.enable')
    await cdp.send('WebAuthn.addVirtualAuthenticator',{options:{
      protocol:'ctap2', ctap2Version:'ctap2_1',transport:'internal',hasResidentKey:true,
      hasUserVerification:true,isUserVerified:true,automaticPresenceSimulation:true
    }})
    return page
  }
  async function betweenGroups() {
    if (allowance >= 200 && (nextWindow || traffic.requests - countAtReset < 320)) return
    const wait = nextWindow ? Math.max(0, nextWindow - Date.now()) + 500 : 61_000
    console.log('Pausing at a scenario boundary for the shared request limit',wait,'ms')
    await new Promise(resolve => setTimeout(resolve,wait))
    nextWindow = 0
    allowance = Infinity
    countAtReset = traffic.requests
  }
  return { a:await reader(),b:await reader(),errors,traffic,betweenGroups,close:async()=>{
    try { await browser.close() } finally { server.close(); server.closeAllConnections() }
  }}
}
export async function idle(page, allowError=false) {
  await page.waitForFunction(()=>document.body.dataset.busy === 'no')
  if (!allowError && await page.locator('#notice.error').count()) {
    const message = await page.locator('#notice').textContent()
    const code = message.match(/[a-z]+(?:_[a-z]+)+/i)?.[0]
    throw new Error('CHECK UI ' + (code || 'action'))
  }
}
export async function open(page) {
  await page.goto(origin)
  await idle(page)
}
export async function tap(page, selector, options={}) {
  if (options.approve !== undefined) page.once('dialog', d=>options.approve ? d.accept() : d.dismiss())
  await page.locator(selector).click()
  await idle(page, options.allowError)
}
export async function choose(page, selector, value) {
  await page.selectOption(selector,value)
  await idle(page)
}
export async function scope(page, pid='', aid='', shared=false) {
  if (await page.isChecked('#shared')) await tap(page,'#shared')
  await choose(page,'#project',pid)
  await choose(page,'#agent',aid)
  if (shared) await tap(page,'#shared')
}
export async function login(page, name) {
  await tap(page,'#login')
  check(await page.textContent('#who') === name && await page.isVisible('#book'),'passkey login')
}
export async function register(page, name, token) {
  await page.fill('#name',name)
  await page.fill('#token',token)
  await tap(page,'#registration .primary')
  check(await page.textContent('#who') === name && await page.isVisible('#book'),'register')
  check(await page.inputValue('#token') === '','input cleared')
}
export async function logout(page) {
  await Promise.all([page.waitForEvent('load'),page.locator('#exit').click()])
  await idle(page)
  check(await page.isVisible('#entry') && await page.textContent('#who') === '' &&
    !(await page.textContent('#list')).trim() && !await page.isVisible('#book'),'logout cleanup')
}
export async function kitContract() {
  const content = JSON.parse(await readFile(new URL('../../../docs/openapi.json',import.meta.url),'utf8'))
  const paths = Object.entries(content.paths).filter(([p])=>p.startsWith('/api/v1/memory/'))
  return {version:content.info.version,count:paths.length,
    digest:createHash('sha256').update(JSON.stringify(paths)).digest('hex')}
}
// This handle lives only in the current page's execution context. No SDK or test
// method is exposed by the static app, and nothing reads cookies or writes storage.
export async function handle(page) {
  return page.evaluateHandle(async () => {
    const {createFeraeClient,protocol} = await import('http://localhost:4334/sdk/browser.js')
    const c = createFeraeClient({baseUrl:'http://localhost:4333',credentials:'include'})
    const {user} = await c.auth.me()
    const ok = (value,label) => { if (!value) throw new Error('CHECK ' + label) }
    const body = async response => {
      const r = await response
      if (!r.response.ok || !r.data) throw new Error('API ' + r.response.status + ' ' + (r.error?.code ?? 'unknown'))
      return r.data
    }
    const fails = async (action,status,code) => {
      let seen
      try { await action() } catch (error) { seen = error }
      ok(seen && [status].flat().includes(seen.status) && (!code || [code].flat().includes(seen.code)),
        'expected ' + status + ' got ' + (seen?.status || 0) + ' ' + (seen?.code ?? 'unknown'))
      return seen.code
    }
    const pin = ({id,version})=>({id,version})
    return { c,m:c.memory,ok,body,fails,pin,user,protocol }
  })
}
export async function call(page, task, args) {
  const h = await handle(page)
  try { return await h.evaluate(task,args) }
  finally { await h.dispose().catch(()=>{}) }
}
