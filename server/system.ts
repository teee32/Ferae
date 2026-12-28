import { appVersion } from './product.js';
import type { FastifyInstance } from 'fastify';
import { readFile, readdir, lstat, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import { isIP } from 'node:net';
import { config } from './config.js';
import { db } from './db.js';
import { requireUser } from './auth.js';
import { requireManager } from './access.js';
import { allowedModelOrigins } from './model-origins.js';

const queueStatuses = ['queued','running','waiting_authorization','succeeded','failed','cancelled'] as const;
type QueueCounts = Record<typeof queueStatuses[number], number>;
interface TlsStatus {
  status: 'verified' | 'unavailable' | 'not_https';
  issuer: string | null;
  valid_from: string | null;
  valid_to: string | null;
  remaining_days: number | null;
  reason?: string;
}
interface StorageStatus {
  status: 'ok' | 'partial' | 'unavailable';
  data_bytes: number | null;
  file_count: number | null;
  filesystem_total_bytes: number | null;
  filesystem_available_bytes: number | null;
  error_code?: string;
}

const releaseManifest = readFile(new URL('./release.json', import.meta.url), 'utf8').then(text => JSON.parse(text) as Record<string, unknown>).catch(() => null);

function unavailableTls(reason: string): TlsStatus {
  return { status:'unavailable', issuer:null, valid_from:null, valid_to:null, remaining_days:null, reason };
}

/** Inspect only the configured origin. Never relax chain or hostname validation. */
async function inspectTls(): Promise<TlsStatus> {
  const origin = new URL(config.publicOrigin);
  if(origin.protocol !== 'https:') return { ...unavailableTls('The configured origin uses HTTP'), status:'not_https' };
  return new Promise((resolve) => {
    const hostname = origin.hostname.replace(/^\[|\]$/g,'');
    let settled = false;
    const socket = tlsConnect({ host:hostname, port:Number(origin.port || 443), ...(isIP(hostname) ? {} : { servername:hostname }), rejectUnauthorized:true });
    const finish = (result: TlsStatus) => {
      if(settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.destroy();
      resolve(result);
    };
    // An absolute deadline also covers DNS lookup and unreachable NAT hairpin routes.
    const timeout = setTimeout(() => finish(unavailableTls('TLS inspection timed out; the configured origin may be unreachable from this server')), 3000);
    socket.once('error',(error: NodeJS.ErrnoException) => {
      const certificateFailure = /CERT|TLS|SSL/.test(error.code ?? '');
      finish(unavailableTls(certificateFailure ? 'Certificate or TLS verification failed' : 'The configured HTTPS origin could not be reached from this server'));
    });
    socket.once('secureConnect',() => {
      if(!socket.authorized) return finish(unavailableTls('Certificate verification failed'));
      const certificate = socket.getPeerCertificate();
      const expiry = Date.parse(certificate.valid_to);
      const start = Date.parse(certificate.valid_from);
      if(!Number.isFinite(expiry) || !Number.isFinite(start)) return finish(unavailableTls('The peer did not supply readable certificate dates'));
      const names = [certificate.issuer?.O, certificate.issuer?.CN].flat().filter((name):name is string => typeof name === 'string');
      finish({ status:'verified', issuer:[...new Set(names)].join(' / ').slice(0,500) || 'Unknown issuer', valid_from:new Date(start).toISOString(), valid_to:new Date(expiry).toISOString(), remaining_days:Math.floor((expiry-Date.now())/86_400_000) });
    });
  });
}

async function inspectStorage(): Promise<StorageStatus> {
  const result:StorageStatus = { status:'ok', data_bytes:0, file_count:0, filesystem_total_bytes:null, filesystem_available_bytes:null };
  try {
    const filesystem = await statfs(config.dataDir);
    result.filesystem_total_bytes = filesystem.blocks * filesystem.bsize;
    result.filesystem_available_bytes = filesystem.bavail * filesystem.bsize;
    const pending = [config.dataDir];
    const deadline = Date.now()+2000;
    let visited = 0;
    while(pending.length) {
      if(Date.now()>deadline || visited>100_000) { result.status='partial';result.error_code='SCAN_LIMIT';break; }
      const directory = pending.pop()!;
      let entries;
      try { entries=await readdir(directory,{withFileTypes:true}); }
      catch { result.status='partial';result.error_code='UNREADABLE_ENTRY';continue; }
      for(const entry of entries) {
        if(Date.now()>deadline || visited>100_000) {result.status='partial';result.error_code='SCAN_LIMIT';pending.length=0;break;}
        visited++;
        const path=join(directory,entry.name);
        // Do not follow symlinks out of the data directory or count their targets.
        if(entry.isDirectory()) pending.push(path);
        else if(entry.isFile()) {
          try {const file=await lstat(path);if(file.isFile()){result.data_bytes!+=file.size;result.file_count!++;}}
          catch {result.status='partial';result.error_code='UNREADABLE_ENTRY';}
        }
      }
    }
    return result;
  } catch {
    return {status:'unavailable',data_bytes:null,file_count:null,filesystem_total_bytes:null,filesystem_available_bytes:null,error_code:'STORAGE_UNAVAILABLE'};
  }
}

export async function registerSystem(app:FastifyInstance):Promise<void> {
  app.get('/api/v1/admin/system',{config:{rateLimit:{max:30,timeWindow:'1 minute'}}},async(request,reply)=>{
    const user=requireUser(request);
    requireManager(user);
    const [version,database,storage,tls,queue]=await Promise.all([
      appVersion,
      db.query(`SELECT current_setting('server_version') AS version`).then(({rows})=>({connected:true,version:String(rows[0].version)})).catch(()=>({connected:false,version:null})),
      inspectStorage(),
      inspectTls().catch(()=>unavailableTls('TLS inspection is unavailable')),
      db.query(`SELECT status,count(*)::int AS count FROM research_jobs WHERE workspace_id=$1 GROUP BY status`,[user.workspace_id]).then(({rows})=>{
        const counts=Object.fromEntries(queueStatuses.map((status)=>[status,0])) as QueueCounts;
        for(const row of rows) if(queueStatuses.includes(row.status)) counts[row.status as keyof QueueCounts]=Number(row.count);
        return {available:true,total:Object.values(counts).reduce((sum,count)=>sum+count,0),counts};
      }).catch(()=>({available:false,total:0,counts:Object.fromEntries(queueStatuses.map((status)=>[status,0])) as QueueCounts})),
    ]);
    reply.header('Cache-Control','no-store');
    return {version,release:await releaseManifest,checked_at:new Date().toISOString(),public_origin:config.publicOrigin,rp_id:config.rpId,database,storage,worker:{enabled:config.runWorker},queue,tls,model_allowed_origins:allowedModelOrigins()};
  });
}
