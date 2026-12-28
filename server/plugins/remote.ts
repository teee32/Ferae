import { HttpError } from '../errors.js';
import type { User } from '../types.js';
import { tracked } from './inflight.js';
import { connection, verifyServer } from './catalog.js';
import { assertPinned, checkPin, type Pin } from './skills.js';
import type { RemoteSelection } from './remote-types.js';
import { secretReady } from './secrets.js';

export function resolveRemote(pins:Pin[],name:string) {
  for (const pin of pins) {
    const tool = pin.tools.find(t=>t.model_name===name);
    if (tool) return {pin,tool};
  }
}

// Cover both a local revocation event and a different worker/process changing
// durable authorization while a remote HTTPS request is in flight.
export class RemoteProvider {
  // The provider lives for one worker attempt. Replaying the ledger must not
  // replay a stale directory check as authority for a new dispatch.
  private readonly verified = new Set<string>();
  constructor(private user:User,private check:()=>Promise<void>) {}

  async active(pin:Pin,tool:RemoteSelection) {
    const i = await checkPin(this.user,pin);
    const grant = i.permissions.servers?.[tool.server];
    if (!grant || !grant.tools.includes(tool.name) || i.server_status[tool.server]!=='ok' ||
      !pin.confirmed_origins.includes(tool.origin)) throw new HttpError(409,'plugin_grant_changed','远程工具授权范围已变更');
    if (grant.auth && !(await secretReady(i,tool.server))) throw new HttpError(409,'authorization_required','插件密钥需要授权');
    return grant;
  }

  async watch<T>(pin:Pin,tool:RemoteSelection,signal:AbortSignal,run:(signal:AbortSignal)=>Promise<T>) {
    const guard = new AbortController();
    let checking = false;
    const check = async () => {
      await this.check();
      await this.active(pin,tool);
    };
    const timer = setInterval(() => {
      if (checking) return;
      checking = true;
      void check().catch(e => guard.abort(e)).finally(()=>{checking=false;});
    },350);
    try {
      return await tracked(pin.installation_id,false,AbortSignal.any([signal,guard.signal]),async active => {
        await check();
        const result = await run(active);
        await check();
        return result;
      });
    } finally { clearInterval(timer); }
  }

  async verify(pin:Pin,tool:RemoteSelection,signal:AbortSignal,bytes:number) {
    return this.watch(pin,tool,signal,async active => {
      const i = await assertPinned(this.user,pin);
      const meter = {egress_bytes:bytes,used:0};
      await verifyServer(i,tool.server,active,meter,this.check);
      this.verified.add(pin.installation_id+':'+tool.server);
      return meter.used;
    });
  }

  async call(pin:Pin,tool:RemoteSelection,args:Record<string,unknown>,signal:AbortSignal,bytes:number) {
    return this.watch(pin,tool,signal,async active => {
      const { callRemoteTool } = await import('./mcp.js');
      active.throwIfAborted();
      const i = await assertPinned(this.user,pin);
      const grant = i.permissions.servers?.[tool.server];
      if (!grant) throw new HttpError(409,'plugin_grant_changed','远程工具授权范围已变更');
      const key = pin.installation_id+':'+tool.server;
      const meter = {egress_bytes:Math.min(bytes,131072),used:0};
      if (!this.verified.has(key)) {
        await verifyServer(i,tool.server,active,meter,this.check);
        this.verified.add(key);
      }
      const target = await connection(i,tool.server,grant,this.check);
      if (new URL(target.url).origin!==tool.origin) throw new HttpError(409,'origin_not_allowed','外发地址不匹配');
      const result = await callRemoteTool(target,tool,args,{signal:active,timeout_ms:grant.limits.call_timeout_ms,
        max_output_bytes:grant.limits.max_output_bytes,egress_bytes:bytes-meter.used});
      return {...result,egress_bytes:meter.used+result.egress_bytes};
    });
  }
}
