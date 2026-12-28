// Exercise real unprivileged workspaces. Never use an existing service or credentials.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { sha } from './work-client.mjs';

const script = [
  'import csv, math, os, time',
  'assert all(os.environ[k] == "1" for k in ["OMP_NUM_THREADS", "MKL_NUM_THREADS", "RAYON_NUM_THREADS", "OPENBLAS_NUM_THREADS"])',
  'with open("input.csv") as f: x = float(next(csv.DictReader(f))["x"])',
  'with open("started", "x") as f: f.write(str(os.getpid()))',
  'value = math.fsum(math.sin(i*x/500000)**2 + math.cos(i*x/500000)**2 for i in range(500000))',
  'time.sleep(PAUSE)',
  'with open("answer.csv", "w") as f: f.write(f"x,y\\n{x:.0f},{value:.0f}\\n")',
].join('\n');
const durations = { numerical: 2, interruptible: 30, revoked: 30, followup: 0, disconnected: 0 };
export function solvers(actors, projects, environmentId) {
  return Object.entries(durations).map(([tool, seconds]) => ({
    binding: { user_id: actors.solver.id, project_id: projects.solve.id },
    environmentId, requireMode: 'workspace', environment: 'research', tool, version: '1',
    program: 'python', inputNames: ['input.csv'], inputKinds: ['csv'], output: 'answer.csv', kind: 'csv',
    args: ['-c', script.replace('PAUSE', seconds)], enabled: () => true,
  }));
}

async function until(check, label) {
  const deadline = performance.now() + 25000;
  do {
    const result = await check();
    if (result) return result;
    await delay(75);
  } while (performance.now() < deadline);
  throw new Error('Expected ' + label);
}

export async function launch(root, actors, cpus) {
  assert.ok(process.getuid() > 0);
  const ids = randomUUID();
  const path = join(root, 'project'), socket = join(root, 'bench.sock'), file = join(root, 'bench.json');
  assert.ok(socket.length < 104);
  const jobDir = job => join(path, ids, 'runs', 'agent-' + job.id);
  await writeFile(file, JSON.stringify({
    hosts: { local: { access: 'local' } },
    targets: { lab: { owner: actors.solver.id, host: 'local', label: 'trial', modes: {
      workspace: { account: 'self', base: path },
    } } },
  }), { mode: 0o600, flag: 'wx' });
  let service, closed, project, input, api, next, owner, db;
  const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  const jobsByName = new Map(), births = new Map();
  const trees = { executor: () => service?.exitCode === null && !service.signalCode ? service.pid : null };
  // The local broker creates a new session for each supervisor. A restart
  // leaves it reparented to init; use the broker's existing PID birth check.
  for (const name of Object.keys(durations)) {
    trees['solver_' + name] = table => {
      const job = jobsByName.get(name);
      if (!job) return;
      const file = join(jobDir(job), 'process.json');
      if (!births.has(name)) {
        if (!existsSync(file)) return;
        const { pid, birth } = JSON.parse(readFileSync(file, 'utf8'));
        assert.ok(Number.isSafeInteger(pid) && pid > 1 && birth?.startsWith(bootId + ':'));
        births.set(name, pid + '/' + birth.slice(bootId.length + 1));
      }
      return table.find(row => row.key === births.get(name))?.pid;
    };
  }
  async function boot() {
    service = spawn('taskset', ['-c', cpus, 'python3', 'execution/service.py', file, socket], {
      stdio: ['ignore','ignore','inherit'], env: { HOME: root, PATH: process.env.PATH, LANG: 'C.UTF-8' },
    });
    closed = once(service, 'close');
    await Promise.race([until(() => existsSync(socket), 'local socket'), closed.then(() => { throw new Error('Executor stopped'); })]);
  }
  async function close() {
    if (service?.exitCode === null && !service.signalCode) {
      service.kill();
    }
    await closed;
    if (existsSync(socket)) await unlink(socket);
  }
  await boot();
  const active = async job => {
    const marker = join(jobDir(job), 'files', 'started');
    await until(() => existsSync(marker), 'solver startup');
    const pid = Number(await readFile(marker, 'utf8'));
    assert.ok(pid > 1 && existsSync('/proc/' + pid));
    assert.ok(!existsSync(join(jobDir(job), 'exit.json')));
    return pid;
  };
  const receipt = async (job, pid) => {
    const row = (await db.query('SELECT cancel_sent_at FROM executor_runs WHERE job_id=$1', [job.id])).rows[0];
    if (!row.cancel_sent_at) return false;
    assert.ok(existsSync(join(jobDir(job), 'cancelled')));
    const proc = await readFile('/proc/' + pid + '/stat','utf8').catch(e => { if (e.code !== 'ENOENT') throw e; });
    return !proc || proc.split(') ')[1].startsWith('Z ');
  };
  async function submit(tool) {
    const key = randomUUID();
    const request = { project_id: project, kind: 'csv', version: '1', environment: 'research', tool, input_version_ids: [input.id] };
    const job = await api.submit(request, key);
    jobsByName.set(tool, job);
    assert.equal((await next.submit(request, key)).id, job.id);
    return job;
  }
  async function verify(job, afterOfflineSubmit = false) {
    const events = await Array.fromAsync(next.watch(job.id, '', AbortSignal.timeout(35000)));
    const result = events.at(-1);
    assert.equal(result.status, 'succeeded', result.error_code);
    if (afterOfflineSubmit) assert.equal(result.submit_reservations, 2);
    else assert.equal(result.submit_reservations, 1);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM work_versions WHERE run_id=$1', [job.id])).rows[0].n, 1);
    const row = await api.version(result.result.version_id);
    assert.equal(row.run_id, job.id);
    assert.deepEqual(row.input_version_ids, [input.id]);
    const actual = await (await next.content(row.id)).text();
    assert.equal(actual, 'x,y\n3,500000\n');
    assert.equal(sha(actual), row.sha256);
    return row;
  }

  return {
    ids, socket, close, trees,
    verifySamples(measurements) {
      // One supervisor and one Python process per program. A second launch
      // of the same run must not be hidden by an idempotent result upload.
      assert.ok(measurements.executor.observed >= 3);
      for (const tree of Object.keys(trees).filter(k => k !== 'executor'))
        assert.equal(measurements[tree].observed, 2, 'Unexpected process samples for ' + tree);
      assert.ok(measurements.points.some(p => p.executor.seen === 0 && p.solver_numerical.seen >= 2),
        'No detached solver observed while executor was down');
      return { trees: Object.keys(trees), scope: 'Broker and supervisor trees sampled separately, including across restart. Short processes can be missed.' };
    },
    async prepare(sessions, projects, observer) {
      db = observer;
      [api, next] = sessions('solver');
      [owner] = sessions('reader');
      project = projects.solve.id;
      await owner.post('/projects/' + project + '/members', { user_id: actors.solver.id, role: 'editor' });
      await api.post('/projects/' + project + '/execution/environments', { id: ids, target: 'lab', mode: 'workspace' });
      input = await api.save({ project_id: project, kind: 'csv' }, Buffer.from('x,y\n3,9\n'));
    },
    async run(measure, clock, report) {
      const timed = (name, fn) => measure(name, clock(), fn);
      const [long, cancel, short] = await Promise.all(['numerical', 'interruptible', 'followup'].map(tool =>
        timed('submit_' + tool, () => submit(tool))));
      // Separate losing the broker *after* acceptance from a submission
      // made while it is down. On a four-core host all three can start now.
      if (report.budget.cpuCores >= 4) {
        await until(() => [short, long, cancel].every(job => existsSync(join(jobDir(job), 'files', 'started'))),
          'three confirmed submissions before interruption');
      }
      const cancelJob = async () => {
        const pid = await active(cancel);
        await timed('cancel', () => next.post('/jobs/' + cancel.id + '/cancel'));
        await timed('stop', () => until(() => receipt(cancel, pid), 'cancel acknowledgement and process exit'));
        assert.equal((await api.get('/runs/' + cancel.id)).status, 'cancelled');
      };
      const restart = async () => {
        const pid = await active(long);
        await timed('restart', async () => {
          await close();
          await delay(600);
          assert.ok(existsSync('/proc/' + pid));
          await boot();
        });
      };
      await Promise.all([cancelJob(), restart()]);
      const [first, last] = await Promise.all([long, short].map(job => verify(job)));
      assert.notEqual(first.id, last.id);
      // Also reproduce the distinct case where the broker was unreachable
      // before it could accept work. Keep the first durable reservation until
      // lookup confirms absence; exactly one process may be launched later.
      await timed('offline_submit', async () => {
        await close();
        const offline = await submit('disconnected');
        await until(async () => {
          const row = (await db.query(`SELECT j.status,j.progress,x.submit_reservations FROM research_jobs j
            JOIN executor_runs x ON x.job_id=j.id JOIN local_execution_reservations l ON l.job_id=j.id
            WHERE j.id=$1 AND x.external_id IS NULL`, [offline.id])).rows[0];
          return row?.status === 'queued' && row.progress.stage === 'unknown' && row.submit_reservations === 1;
        }, 'a durable pre-acceptance reservation');
        assert.ok(!existsSync(jobDir(offline)));
        await boot();
        const recovered = await verify(offline, true);
        assert.notEqual(recovered.id, first.id);
        assert.notEqual(recovered.id, last.id);
      });
      const revoked = await submit('revoked');
      const pid = await active(revoked);
      await timed('revoke', () => owner.request('/projects/' + project + '/members/' + actors.solver.id, { method: 'DELETE' }));
      await assert.rejects(next.content(input.id), e => [403, 404].includes(e.status));
      await assert.rejects(api.get('/runs/' + revoked.id), e => [403, 404].includes(e.status));
      await timed('revoke_stop', () => until(() => receipt(revoked, pid), 'revoked job cleanup'));
      const jobs = (await db.query("SELECT status,error_code,result IS NULL AS unpublished FROM research_jobs WHERE id=ANY($1::uuid[]) ORDER BY status",
        [[cancel.id, revoked.id]])).rows;
      assert.equal(jobs.length, 2);
      assert.ok(jobs.every(row => row.unpublished && ['cancelled','failed'].includes(row.status)));
      assert.equal((await db.query('SELECT count(*)::int AS n FROM local_execution_reservations')).rows[0].n, 0);
      assert.equal(await (await owner.content(first.id)).text(), 'x,y\n3,500000\n');
      report.tools = { replayed: 5, published: 3, restarted: true, offline_reservations: 2, rejected: jobs, verified_sha256: first.sha256 };
    },
  };
}
