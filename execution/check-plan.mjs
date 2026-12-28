/** Opt-in integration check with the actual Workbench planner and a disposable Linux target. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { execute } from '../server/execution/client.ts';
import { LinuxEnvironment } from '../server/execution/environment.ts';
import { Engine } from '../server/workbench/engine.ts';
import { environment } from '../server/workbench/extensions/manifest.ts';
import { Store } from '../server/workbench/store.ts';

const [owner, target, mode = 'container'] = process.argv.slice(2);
assert.ok(owner && target && process.env.FERAE_TEST_LINUX_FEM === '1', 'Enable only on an authorized test target');
const id = randomUUID();
const binding = { id, owner, target, mode, directory: '' };
const host = new LinuxEnvironment(async selected => {
  assert.equal(selected, id);
  return binding;
});
const store = new Store(':memory:');
const space = store.open('tester', store.create('tester', 'Proposals').id);
const session = space.session('Configure').id;
const engine = new Engine({ extensions: [environment], host, environments: [id] });
async function run(template, tool, goal, inputs = []) {
  const task = engine.submit(space, { session, environment: id, template, tools: [tool], goal, inputs,
    budget: { seconds: 300 } });
  const signal = AbortSignal.timeout(310000);
  while (['running', 'queued'].includes(space.task(task.id).status)) await delay(100, null, { signal });
  const done = space.task(task.id);
  assert.equal(done.status, template === 'configure' ? 'waiting' : 'succeeded', done.error);
  return done;
}

await execute({ ...binding, op: 'attach' });
try {
  const goal = '再加 pandas 和绘图工具';
  const proposed = await run('configure', 'plan_environment', goal);
  assert.equal(proposed.steps[0].validation, 'human');
  const accepted = engine.review(space, proposed.id, proposed.steps[0].outputs[0]).accepted;
  assert.equal(space.task(proposed.id).status, 'succeeded');
  const approved = space.read(accepted);
  const manifest = JSON.parse(execFileSync('python3', ['execution/manifest.py', '--mode', mode,
    '--workbench', '-', '--suggest', goal], { input: approved, encoding: 'utf8' }));
  const catalog = await execute({ owner, op: 'catalog' });
  assert.deepEqual(manifest.modules.slice(0, 3), catalog.template.modules);
  for (const name of ['pandas', 'matplotlib']) {
    assert.deepEqual(manifest.modules.find(m => m.name === name), catalog.extras.find(m => m.name === name));
  }
  assert.equal(manifest.modules.length, 5);
  console.log('Reviewed proposal and exact catalog definitions', manifest.modules.map(m => m.name));
  const task = randomUUID();
  await execute({ ...binding, op: 'apply', task, spec: { kind: 'apply', manifest } });
  const signal = AbortSignal.timeout(1800000);
  for (;;) {
    const info = await execute({ ...binding, op: 'status', task });
    if (info.state !== 'running') {
      assert.equal(info.state, 'succeeded', info.log.slice(-500));
      for (const module of manifest.modules) assert.ok(info.log.includes('ok verify ' + module.name));
      break;
    }
    await delay(2000, null, { signal });
  }
  const verified = await run('verify', 'verify_environment', '验证绘图工具', [accepted]);
  assert.equal(verified.steps[0].validation, 'passed', verified.answer);
  const lock = JSON.parse(space.read(verified.pins['environment.lock.json']).toString());
  const plot = lock.tools.find(item => item.tool === 'matplotlib');
  assert.equal(plot.verify, 'render');
  assert.equal(plot.version, manifest.modules.find(m => m.name === 'matplotlib').version);
  console.log('Linux installation, verification and Workbench render passed', plot);
} finally {
  await engine.close();
  store.db.close();
  await execute({ ...binding, op: 'delete', confirm: id });
}
