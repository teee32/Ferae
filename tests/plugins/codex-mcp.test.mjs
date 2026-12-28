import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { binding, setup } from '../execution/external-fixture.mjs';
import { beamTool, sampleBeam } from '../../domain-sdk/engineering.ts';

// Product transport check. Start an isolated, ephemeral Codex session with a
// loopback-only provider. No login, chat turn, MCP simulator or model request.
async function codex(origin, token) {
  const home = await mkdtemp(join(tmpdir(), 'reading-codex-'));
  await writeFile(
    join(home, 'config.toml'),
    `
check_for_update_on_startup = false
model_provider = "offline"
model = "transport-test"
[analytics]
enabled = false
[feedback]
enabled = false
[model_providers.offline]
name = "No inference"
base_url = "http://127.0.0.1:9/v1"
wire_api = "responses"
[projects.${JSON.stringify(home)}]
trust_level = "trusted"
[mcp_servers.reading]
url = "${origin}/api/v1/external/mcp"
bearer_token_env_var = "FERAE_TEST_EXTERNAL"
`,
    { mode: 0o600 },
  );
  const child = spawn('codex', ['app-server'], {
    cwd: home,
    env: {
      HOME: home,
      CODEX_HOME: home,
      PATH: process.env.PATH,
      FERAE_TEST_EXTERNAL: token,
      NO_PROXY: 'localhost,127.0.0.1',
      LANG: 'C.UTF-8',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const redact = (s) => s.replaceAll(token, '[omitted]').replaceAll(home, '[temp]');
  let diagnostics = '';
  child.stderr.on('data', (part) => {
    diagnostics = (diagnostics + part.toString()).slice(-1500);
  });
  const lines = createInterface({ input: child.stdout });
  let seq = 0;
  const waiting = new Map();
  function fail() {
    for (const request of waiting.values()) request.reject(Error('CLI exited ' + redact(diagnostics)));
    waiting.clear();
  }
  child.on('error', fail);
  child.on('exit', fail);
  lines.on('line', (line) => {
    const response = JSON.parse(line);
    if (response.method !== undefined) return;
    const p = waiting.get(response.id);
    if (!p) return;
    waiting.delete(response.id);
    if (response.error) p.reject(new Error(redact(response.error.message)));
    else p.resolve(response.result);
  });
  function send(message) {
    child.stdin.write(JSON.stringify(message) + '\n');
  }
  async function call(method, params) {
    const id = ++seq;
    const pending = Promise.withResolvers();
    const timer = setTimeout(
      () => pending.reject(Error('Timed out at ' + method + ' ' + redact(diagnostics))),
      30_000,
    );
    try {
      waiting.set(id, pending);
      send({ method, id, params });
      return await pending.promise;
    } finally {
      clearTimeout(timer);
      waiting.delete(id);
    }
  }
  async function close() {
    lines.close();
    if (child.exitCode === null && child.signalCode === null && child.pid) {
      const done = once(child, 'exit');
      child.kill();
      await done;
    }
    await rm(home, { recursive: true, force: true });
  }
  try {
    await call('initialize', {
      clientInfo: { name: 'ferae-integration', version: '1.0.0' },
      capabilities: { experimentalApi: true },
    });
    send({ method: 'initialized' });
    const { thread } = await call('thread/start', {
      ephemeral: true,
      cwd: home,
      approvalPolicy: 'never',
      sandbox: 'read-only',
    });
    const { data } = await call('mcpServerStatus/list', { threadId: thread.id, serverName: 'reading' });
    const server = data.find((item) => item.name === 'reading');
    assert.ok(server, 'Codex did not discover the configured Reading MCP server');
    const invoke = async (tool, args = {}) => {
      const result = await call('mcpServer/tool/call', {
        threadId: thread.id,
        server: 'reading',
        tool,
        arguments: args,
      });
      if (result.isError) throw Error(redact(result.content[0]?.text ?? 'MCP tool failed'));
      return JSON.parse(result.content[0].text);
    };
    return { tools: Object.keys(server.tools), invoke, close };
  } catch (error) {
    await close();
    throw error;
  }
}

test(
  'Codex CLI discovers and uses the scoped HTTP MCP server, then loses access on revocation',
  {
    skip: process.env.FERAE_INTEGRATION_TESTS !== '1' || process.env.FERAE_CODEX_TESTS !== '1',
  },
  async (t) => {
    const { alice, grant, revoke, project, base, terminal, origin } = await setup(t, async () => {
      const { installBeam } = await import('../../server/engineering/beam.ts');
      return [installBeam()];
    });
    const csv = Buffer.from('category,value\nA,2\nB,6');
    const version = await alice.save({ project_id: project, kind: 'csv' }, csv);
    const model = (width_mm) =>
      alice.save(
        { project_id: project, kind: 'beam-model' },
        Buffer.from(JSON.stringify({ ...sampleBeam, width_mm })),
      );
    const original = await model(40),
      heavy = await model(46);
    const limit = await alice.post(base + '/constraints', {
      title: '梁质量',
      reason: '试验限值',
      rule: {
        scope: { kind: 'beam-result' },
        check: {
          type: 'quantity',
          from: { source: 'result', validator: 'beam-v1' },
          field: 'mass',
          comparison: 'max',
          limit: { value: 3, unit: 'kg' },
        },
      },
    });
    await alice.post(base + '/constraints/' + limit.constraint_id + '/review', {
      action: 'approve',
      revision: limit.revision,
      reason: '确认试验限值',
    });
    const issued = await grant(alice, {
      scopes: ['project.read', 'file.read', 'run.submit', 'run.read', 'constraint.read'],
      version_ids: [version.id, original.id, heavy.id],
      tools: [binding, beamTool],
      output_kinds: ['svg', 'beam-result'],
    });
    const cli = await codex(origin, issued.token);
    try {
      assert.ok(cli.tools.includes('project_info') && cli.tools.includes('submit_run'), JSON.stringify(cli.tools));
      assert.ok(!cli.tools.includes('publish_file'));
      assert.equal((await cli.invoke('project_info')).id, project);
      const read = async (version_id) =>
        Buffer.from((await cli.invoke('read_version', { version_id })).data_base64, 'base64');
      assert.deepEqual(await read(version.id), csv);
      const job = await cli.invoke('submit_run', {
        ...binding,
        kind: 'svg',
        input_version_ids: [version.id],
        idempotency_key: randomUUID(),
      });
      assert.equal((await terminal(job.id)).status, 'succeeded');
      const result = await cli.invoke('get_run', { run_id: job.id });
      assert.equal(result.status, 'succeeded');
      assert.match((await read(result.result.version_id)).toString(), /<svg/);
      // No model verdict or RAG permission. Same project limit, two separately
      // pinned input versions. The second run has no accepted result to read.
      assert.ok(!cli.tools.includes('search_knowledge'));
      assert.equal((await cli.invoke('list_constraints')).items.length, 1);
      async function solve(id) {
        const submitted = await cli.invoke('submit_run', {
          ...beamTool,
          kind: 'beam-result',
          input_version_ids: [id],
          idempotency_key: randomUUID(),
        });
        await terminal(submitted.id);
        return cli.invoke('get_run', { run_id: submitted.id });
      }
      const accepted = await solve(original.id);
      const metrics = JSON.parse((await read(accepted.result.version_id)).toString());
      assert.equal(metrics.mass_kg, 2.7);
      assert.equal(metrics.samples_mm.length, 17);
      const rejected = await solve(heavy.id);
      assert.equal(rejected.error_code, 'constraint_violation');
      assert.equal(rejected.result, null);
      await revoke(issued.client.id);
      await assert.rejects(cli.invoke('project_info'), /401|unauthori[sz]ed|authentication|auth required/i);
    } finally {
      await cli.close();
    }
  },
);
