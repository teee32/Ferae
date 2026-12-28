import { HttpError } from '../../errors.js';
import { safeStdioArgument } from './credentials.js';
import { inspectExecution, verifiedFiles } from './manifest.js';
import { prepare, snapshotInputs } from './prepare.js';
import { bounded, run, timedOut } from './runner.js';
import type { PluginRequest, PluginResult } from './types.js';

/** No publication inside the runner. The host rechecks the same grant under its version transaction. */
export async function executePlugin(request: PluginRequest): Promise<PluginResult> {
  const { authorize, packageDigest, signal: stop, environment = { kind: 'bubblewrap' } } = request;
  stop.throwIfAborted();
  const files = verifiedFiles(request.files, packageDigest);
  const tool = inspectExecution(files, request.model).tools.find(entry => entry.name === request.tool);
  const mcp = request.mcp && structuredClone(request.mcp);
  if (!tool || tool.stdio !== !!mcp) throw new HttpError(403, 'plugin_tool_denied', '未声明此执行工具或传输方式');
  if (mcp?.action === 'call' && !safeStdioArgument(mcp.arguments)) {
    throw new HttpError(400, 'arguments_invalid', 'stdio 参数不能携带凭据');
  }
  const inputs = snapshotInputs(tool, request.inputs);
  const revoked = new AbortController();
  const deadline = AbortSignal.timeout(tool.timeout_ms);
  const signal = AbortSignal.any([stop, deadline, revoked.signal]);
  const check = async () => {
    signal.throwIfAborted();
    await bounded(authorize(), signal);
    signal.throwIfAborted();
  };
  let checking = false;
  const poll = setInterval(() => {
    if (checking || signal.aborted) return;
    checking = true;
    void check().catch(error => revoked.abort(error)).finally(() => { checking = false; });
  }, 200);
  const started = performance.now();
  try {
    await check();
    const sources = await prepare(files, inputs, tool, check);
    const result = await run(environment, sources, tool, { signal, check }, mcp);
    await check();
    return {
      stdout: result.stdout, stderr: result.stderr, exit_code: result.exit_code,
      outputs: result.outputs, execution_ms: Math.round(performance.now() - started),
      dependencies: tool.dependencies, ...(result.mcp ? { mcp: result.mcp } : {}),
    };
  } catch (error) {
    stop.throwIfAborted();
    revoked.signal.throwIfAborted();
    if (deadline.aborted) throw timedOut();
    throw error;
  } finally { clearInterval(poll); }
}
