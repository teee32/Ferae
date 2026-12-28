import { check,pass,call,open,tap,scope } from './harness.mjs'
import { fileURLToPath } from 'node:url'

export default async function evidence(s) {
  const {a,pid}=s
  await open(a)
  await scope(a,pid)
  await a.selectOption('#status','confirmed')
  await tap(a,'#filter button')
  await tap(a,'[data-id="'+s.records.project.id+'"] button')
  await a.fill('#question','涡轮')
  await tap(a,'#recall')
  check((await a.textContent('#answer')).includes('核心指标'),'project preview')
  check(!await a.isVisible('#entry') && await a.inputValue('#token')==='' &&
    !(await a.locator('#destinations').isVisible()),'no authorization material visible')
  if (process.env.CAPTURE_SCREEN === '1') {
    await a.evaluate(()=>window.scrollTo(0,0))
    await a.screenshot({path:fileURLToPath(new URL('../preview.png',import.meta.url))})
  }
  for (const width of [390,820]) {
    await a.setViewportSize({width,height:900})
    check(await a.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'responsive width '+width)
  }
  await a.setViewportSize({width:1400,height:1040})
  pass('desktop, tablet and mobile widths')
  for (const page of [a,s.b]) {
    await call(page,async ({ok})=>{
      ok(localStorage.length===0 && sessionStorage.length===0,'no local or session storage')
    })
  }
  pass('no sessionStorage or localStorage')
}
