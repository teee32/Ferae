import { check,pass,logout } from './harness.mjs'

export default async function final(s){
  check(s.errors.length===0,'page exceptions '+s.errors.length)
  const second = await s.a.context().newPage()
  try {
    await second.goto('http://localhost:4334/')
    await second.waitForSelector('#book')
    await logout(s.a)
    await second.locator('#filter button').click()
    await second.waitForSelector('#entry')
    check(!(await second.textContent('#who')) && !(await second.textContent('#list')),'tab cleanup')
  } finally { await second.close() }
  await logout(s.b)
  pass('cross-tab logout clears private state, both sessions ended')
}
