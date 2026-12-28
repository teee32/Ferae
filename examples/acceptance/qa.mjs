// 通过正式页面执行操作。只收集脱敏的请求路径、状态和事件计数。
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'
import { serve } from './serve.mjs'

const [, , api, port, bootstrapFile, model, keyFile, executablePath] = process.argv
if (!api || !port || !bootstrapFile || !executablePath || new URL(model).hostname !== '127.0.0.1') {
  throw new Error('需要隔离实例地址、前端端口、注册文件、回环模型地址、夹具密钥文件和 Chromium 路径')
}
const now = () => new Date().toISOString()
// Chromium 的 Unix 套接字路径受长度限制。不要嵌在任意深度的应用目录。
const scratch = await mkdtemp(join(tmpdir(), 'ferae-qa-'))
process.env.TMPDIR = scratch
// 只改变本客户端自己发出的静态页面或 Worker 响应策略。API 请求原样发送。
const policy = { blocked: '' }
let server, browser
const origin = 'http://localhost:' + port
const started = Date.now()
const http = []
const problems = []
// The suite performs many page loads from one loopback address. Respect the
// server's actual budget between scenarios, never retrying a user's action.
let resumeAt = 0
function observe(page) {
  page.setDefaultTimeout(12_000)
  page.on('pageerror', (e) => problems.push(e.name))
  page.on('response', (resp) => {
    const url = new URL(resp.url())
    if (url.origin !== api || !url.pathname.startsWith('/api/v1/')) return
    const headers = resp.headers()
    const limit = Number(headers['x-ratelimit-limit'])
    const remaining = Number(headers['x-ratelimit-remaining'])
    const reset = Number(headers['x-ratelimit-reset'])
    if (limit > 0 && remaining < limit / 4 && reset >= 0 && reset <= 60) {
      resumeAt = Math.max(resumeAt, Date.now() + reset * 1000)
    }
    const path = url.pathname.replaceAll(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, '{id}')
    const row = { method: resp.request().method(), path, status: resp.status() }
    http.push(row)
  })
}
async function viewer() {
  const context = await browser.newContext({ locale: 'zh-CN' })
  const page = await context.newPage()
  observe(page)
  const cdp = await context.newCDPSession(page)
  await cdp.send('WebAuthn.enable')
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      ctap2Version: 'ctap2_1',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      automaticPresenceSimulation: true,
      isUserVerified: true,
    },
  })
  return page
}
const shared = { policy, api, origin, bootstrapFile, model, keyFile, http, problems, observe, viewer }
try {
  shared.step = '启动静态服务'
  server = await serve(api, Number(port), worker => policy.blocked === (worker ? 'worker' : 'page'))
  shared.step = '启动 Chromium'
  browser = await chromium.launch({
    executablePath,
    headless: true,
    env: { PATH: process.env.PATH, TMPDIR: scratch, HOME: scratch, XDG_CACHE_HOME: scratch, XDG_CONFIG_HOME: scratch },
  })
  console.log(now(), 'Chromium', browser.version())
  shared.a = await viewer()
  const tests = await import('./checks.mjs')
  for (const name of tests.steps) {
    if (resumeAt > Date.now()) {
      console.log(now(), '等待下一轮服务限额窗口', Math.ceil((resumeAt - Date.now()) / 1000), '秒')
      await delay(resumeAt - Date.now())
    }
    shared.step = name
    await tests[name](shared)
  }
  if (problems.length) throw new Error('acceptance')
  console.log(
    now(),
    '全部完成',
    Math.round((Date.now() - started) / 1000) + ' 秒',
    http.length,
    '个主服务 API 响应',
  )
} catch (e) {
  await failure(e)
  process.exitCode = 1
} finally {
  try { await browser?.close() }
  finally {
    server?.close()
    await rm(scratch, { recursive: true, force: true })
  }
}
async function failure(e) {
  // Playwright 的原始错误可能含表单值，避免直接输出。
  const trace = e.stack
    ?.split('\n')
    .filter((line) => line.includes('/checks.mjs') || line.includes('/qa.mjs'))
    .map((line) =>
      line
        .match(/(checks|qa)\.mjs[^:]*:(\d+):(\d+)/)
        ?.slice(1)
        .join(' '),
    )
    .filter(Boolean)
  console.log(now(), '检查失败', shared.step, e.name, trace, '页面异常', problems, '最近路由', http.slice(-4))
  for (const page of [shared.a, shared.b, shared.tab].filter((p) => p && !p.isClosed())) {
    const error = await page
      .locator('#error')
      .textContent({ timeout: 1000 })
      .catch(() => '')
    if (/^(([0-9]{3} )?[A-Za-z_]+|检查失败 [\p{Script=Han}0-9 ]+)$/u.test(error)) console.log('页面', error)
  }
}
