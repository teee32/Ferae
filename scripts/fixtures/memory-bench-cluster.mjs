import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';

async function loopbackPort() {
  const server = createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

// No URL, existing cluster, credential, app directory or non-loopback endpoint
// is accepted. Import pg and the application *after* isolating the environment.
export async function disposable(run, serialPlans = false, probeLocks = false) {
  if (process.env.NODE_ENV === 'production' || Object.keys(process.env).some(key =>
    /^(?:PG[A-Z]|(?:FERAE_|VIBE_)?(?:DATABASE_|MASTER_KEY|BOOTSTRAP_TOKEN|DATA_DIR))/u.test(key)))
    throw Object.assign(new Error('Run without deployment or PostgreSQL settings'), { code: 'UNSAFE_ENVIRONMENT' });
  if (process.platform !== 'linux' || process.getuid() === 0)
    throw Object.assign(new Error('Run as a regular Linux user'), { code: 'REGULAR_LINUX_ACCOUNT_REQUIRED' });
  process.umask(0o077);
  for (const key of Object.keys(process.env)) if (key !== 'PATH') delete process.env[key];
  const program = (name, ...args) => execFileSync(name, args, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' }).trim();
  assert.match(program('initdb', '--version'), /PostgreSQL\) 17\./u);
  const port = await loopbackPort();
  const root = mkdtempSync('/tmp/ferae-memory-bench-');
  const pg = join(root, 'pg');
  const password = randomBytes(32).toString('hex');
  const username = 'memory_bench';
  const address = 'postgresql://' + username + ':' + password + '@127.0.0.1:' + port + '/';
  Object.assign(process.env, { HOME: root, TMPDIR: root, LANG: 'C.UTF-8', NODE_ENV: 'test',
    FERAE_INTEGRATION_TESTS: '1', DATABASE_URL: address + 'memory_test', DATA_DIR: join(root, 'data'),
    RATE_LIMIT_PER_MINUTE: '100000', RUN_WORKER: 'false' });
  const pidFile = join(pg, 'postmaster.pid');
  function cleanup() {
    if (existsSync(pidFile)) program('pg_ctl', '-D', pg, '-m', 'fast', '-w', 'stop');
    if (/^\/tmp\/ferae-memory-bench-[a-zA-Z0-9]{6}$/u.test(root)) rmSync(root, { recursive: true, force: true });
  }
  const interrupt = () => process.exit(130);
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  process.once('exit', cleanup);
  try {
    writeFileSync(join(root, 'pw'), password + '\n', { mode: 0o600, flag: 'wx' });
    program('initdb', '-D', pg, '-U', username, '-A', 'scram-sha-256', '--pwfile=' + join(root, 'pw'),
      '--encoding=UTF8', '--locale=C.UTF-8');
    const options = ['-h 127.0.0.1', '-p ' + port, '-k ' + root, '-c shared_buffers=64MB',
      '-c work_mem=2MB', '-c maintenance_work_mem=32MB', '-c max_connections=24',
      '-c max_wal_size=128MB', '-c min_wal_size=32MB', '-c log_line_prefix=%e',
      ...(probeLocks ? ['-c track_activity_query_size=4096'] : []),
      ...(serialPlans ? ['-c max_parallel_workers_per_gather=0'] : [])].join(' ');
    program('pg_ctl', '-D', pg, '-o', options, '-l', join(root, 'postgres.log'), '-w', 'start');
    const postgres = Number(readFileSync(pidFile, 'utf8').split('\n')[0]);
    assert.ok(postgres > 1);
    const { default: driver } = await import('pg');
    const admin = new driver.Client({ connectionString: address + 'postgres' });
    await admin.connect();
    try {
      const { rows: [target] } = await admin.query(`SELECT current_setting('data_directory') AS path,
        current_setting('server_version_num')::int/10000 AS major, host(inet_server_addr()) AS host,
        current_setting('listen_addresses') AS listen, current_setting('fsync') AS fsync,
        current_setting('full_page_writes') AS full_page_writes, current_setting('synchronous_commit') AS sync`);
      assert.deepEqual(target, { path: pg, major: 17, host: '127.0.0.1', listen: '127.0.0.1',
        fsync: 'on', full_page_writes: 'on', sync: 'on' });
      await admin.query('CREATE DATABASE memory_test');
      const disk = () => {
        const bytes = Number(program('du', '-s', '-B1', root).split(/\s/u)[0]);
        assert.ok(bytes > 0 && bytes < 1_400_000_000, 'Benchmark disk budget reached');
        return bytes;
      };
      // Count only known lock SQLSTATE values, never publish log content.
      const lockErrors = () => {
        const log = readFileSync(join(root, 'postgres.log'), 'utf8');
        return { deadlocks: (log.match(/^40P01ERROR/gmu) ?? []).length,
          lock_timeouts: (log.match(/^55P03ERROR/gmu) ?? []).length };
      };
      try { return await run({ postgres, disk, monitor: admin, lockErrors }); }
      catch (error) {
        console.error('Database lock diagnostics', lockErrors());
        throw error;
      }
    } finally { await admin.end(); }
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    process.off('exit', cleanup);
    cleanup();
  }
}
