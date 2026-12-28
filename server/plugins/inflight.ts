import { HttpError } from '../errors.js';

const components = new Map<string,Set<AbortController>>();
const calls = new Map<string,Set<AbortController>>();
const preparations = new Map<string,AbortController>();

// MCP credentials are not used by skills, local programs or frontend
// operations. Only a change to the installation itself invalidates both.
export function abortRemoteCalls(id:string) {
  const reason = new HttpError(409,'plugin_not_enabled','插件已停用或授权已更新');
  for (const controller of calls.get(id) ?? []) controller.abort(reason);
  preparations.get(id)?.abort(reason);
}

export function abortInstallation(id:string) {
  abortRemoteCalls(id);
  const reason = new HttpError(409,'plugin_not_enabled','插件已停用或授权已更新');
  for (const controller of components.get(id) ?? []) controller.abort(reason);
}

export function cancelPreparation(id:string) {
  preparations.get(id)?.abort(new HttpError(409,'plugin_prepare_cancelled','已取消准备'));
}

export function stopPlugins() {
  for (const id of calls.keys()) abortRemoteCalls(id);
  // Shutdown alone says nothing about a dispatched call's receipt.
  const reason = new HttpError(409,'interrupted','插件调用已中断');
  for (const set of components.values()) for (const controller of set) controller.abort(reason);
}

type Operation<T> = (signal:AbortSignal)=>Promise<T>;

export function tracked<T>(id:string, preparing:boolean, signal:AbortSignal, run:Operation<T>) {
  return track(calls, id, preparing, signal, run);
}

export function trackComponent<T>(id:string, signal:AbortSignal, run:Operation<T>) {
  return track(components, id, false, signal, run);
}

async function track<T>(registry:typeof calls, id:string, preparing:boolean, signal:AbortSignal,
  run:Operation<T>):Promise<T> {
  const controller = new AbortController();
  if (preparing && preparations.has(id)) throw new HttpError(409,'plugin_state_conflict','安装正在准备中');
  if (preparing) preparations.set(id,controller);
  const set = registry.get(id) ?? new Set();
  set.add(controller);
  registry.set(id,set);
  const combined = AbortSignal.any([signal,controller.signal]);
  try {
    combined.throwIfAborted();
    const result = await run(combined);
    combined.throwIfAborted();
    return result;
  } catch (error) {
    if (error instanceof HttpError && error.code==='plugin_catalog_changed') throw error;
    if (combined.aborted) {
      if (combined.reason instanceof HttpError) throw combined.reason;
      throw new HttpError(409,signal.reason?.name==='TimeoutError'?'call_timeout':'interrupted','插件调用已中断');
    }
    throw error;
  } finally {
    set.delete(controller);
    if (preparing) preparations.delete(id);
    if (!set.size) registry.delete(id);
  }
}
