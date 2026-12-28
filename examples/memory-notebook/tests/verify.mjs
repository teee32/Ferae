import { launch, safeError, check } from './harness.mjs'
import { release } from './fixtures.mjs'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'

// First argument is the disposable lab directory containing the two
// one-use files. Neither credential is passed in argv or in the environment.
const digest = process.argv[3]
if (!process.argv[2] || !/^[a-f0-9]{64}$/u.test(digest ?? '') || process.argv.length !== 4)
  throw new Error('Usage: npm test -- SANDBOX_DIRECTORY KIT_CHECKSUM_FILE_SHA256')
const steps = ['identity','projects','review','scopes','sharing','jobs','fixtures','chat',
  'threads','compact','nodes','shared-model','semantic','revoke','tools','experience','evidence','expiry','final']
const start = performance.now()
console.log('UTC start',new Date().toISOString())
let current = 'preflight'
let state
const failures=[]
function failure(error) {
  console.log('FAIL',current,safeError(error))
  failures.push(current)
  process.exitCode=1
}

try {
  const manifest = await readFile(new URL('../../../SHA256SUMS',import.meta.url))
  check(createHash('sha256').update(manifest).digest('hex')===digest,'public kit checksum')
  state = await launch()
  for (current of steps) {
    await state.betweenGroups()
    const started=performance.now()
    console.log('BEGIN',current)
    try { await (await import('./'+current+'.mjs')).default(state) }
    catch (error) {
      failure(error)
      if (!['compact','nodes','semantic','experience','tools','evidence'].includes(current)) break
    }
    console.log('END',current,Math.round(performance.now()-started)+'ms')
  }
} catch (error) { failure(error) }
finally {
  if (state) {
    if (state.providers && !state.released) {
      current='grant cleanup'
      try { await release(state) } catch(e) { failure(e) }
    }
    if(failures.length) {
      for (const page of [state.a,state.b]) {
        if (await page.isVisible('#exit').catch(()=>false)) {
          await page.click('#exit',{timeout:5000}).catch(()=>{})
          await page.waitForSelector('#entry',{timeout:5000}).catch(()=>{})
        }
      }
    }
    console.log('Loopback HTTP responses',state.traffic)
    await state.close()
  }
  console.log('UTC end',new Date().toISOString(),'elapsed',Math.round(performance.now()-start)+'ms',
    failures.length ? 'failed '+failures.join(',') : 'passed '+steps.length+' groups')
}
