import { createHash, randomUUID } from 'node:crypto';
import { localQueues } from '../research/availability.js';
import { processingPlan } from '../processing/context.js';
import { db, transaction, type PoolClient } from '../db.js';
import { getProject, projectReadSql } from '../access.js';
import { HttpError } from '../errors.js';
import { object, text, uuid } from '../validation.js';
import { uploadFormat } from '../uploads/formats.js';
import { uploadConfig } from '../uploads/config.js';
import type { User } from '../types.js';

const lock = 7631012; // Same ordering as upload allocation/publication/cancellation.
interface Batch { id: string; user_id: string; workspace_id: string; project_id: string | null; status: 'active' | 'cancelled'; created_at: Date; updated_at: Date; request_fingerprint: string }
interface Item { id: string; batch_id: string; ordinal: number; filename: string; byte_size: string; sha256: string | null; attempt: number; cancelled: boolean; upload_id: string | null; document_id: string | null; revision_id: string | null; job_id: string | null; saved_at: Date | null }
const missing = () => new HttpError(404,'IMPORT_NOT_FOUND','导入批次或条目不存在');
function writable(user: User) { if (user.role === 'viewer') throw new HttpError(403,'READ_ONLY','当前账号不能导入资料'); }
async function owned(user: User, id: string): Promise<Batch> {
  const row = (await db.query<Batch>('SELECT * FROM import_batches WHERE id=$1 AND user_id=$2 AND workspace_id=$3',[uuid(id),user.id,user.workspace_id])).rows[0];
  if (!row) throw missing();
  return row;
}
export function pageNumber(value: unknown, fallback: number, maximum: number, minimum = 0): number {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(String(value))) throw new HttpError(400,'IMPORT_PAGINATION','分页参数无效');
  const parsed=Number(value);
  if (!Number.isSafeInteger(parsed) || parsed<minimum || parsed>maximum) throw new HttpError(400,'IMPORT_PAGINATION','分页参数无效');
  return parsed;
}
export async function createBatch(user: User,input: unknown,key: unknown) {
  writable(user); const body=object(input);
  const requestKey=text(key,'Idempotency-Key',200);
  if (!Array.isArray(body.items) || body.items.length<1 || body.items.length>1000) throw new HttpError(400,'IMPORT_ITEMS','每批需要 1–1000 个文件');
  const projectId=body.project_id ? uuid(body.project_id) : null;
  if(projectId) await getProject(user,projectId,true);
  const items=body.items.map(value=>{
    const item=object(value); const filename=uploadFormat(text(item.filename,'filename',1024)).filename;
    if(typeof item.byte_size!=='number'||!Number.isSafeInteger(item.byte_size)||item.byte_size<=0||item.byte_size>uploadConfig.maxFileBytes) throw new HttpError(400,'IMPORT_SIZE','文件大小超出上传范围');
    return {filename,byte_size:item.byte_size};
  });
  const fingerprint=createHash('sha256').update(JSON.stringify({projectId,items})).digest('hex');
  const id=await transaction(async client=>{
    await client.query('SELECT pg_advisory_xact_lock($1)',[lock]);
    const prior=(await client.query<Batch>('SELECT * FROM import_batches WHERE user_id=$1 AND idempotency_key=$2',[user.id,requestKey])).rows[0];
    if(prior){if(prior.request_fingerprint!==fingerprint)throw new HttpError(409,'IDEMPOTENCY_CONFLICT','幂等键已用于其他导入清单');return prior.id;}
    const id=randomUUID();
    await client.query('INSERT INTO import_batches(id,user_id,workspace_id,project_id,idempotency_key,request_fingerprint) VALUES($1,$2,$3,$4,$5,$6)',[id,user.id,user.workspace_id,projectId,requestKey,fingerprint]);
    await client.query(`INSERT INTO import_batch_items(id,batch_id,ordinal,filename,byte_size)
      SELECT x.id,$1,x.ordinal,x.filename,x.byte_size FROM jsonb_to_recordset($2::jsonb) AS x(id uuid,ordinal integer,filename text,byte_size bigint)`,[id,JSON.stringify(items.map((item,ordinal)=>({...item,id:randomUUID(),ordinal})))]);
    return id;
  });
  return readBatch(user,id,0,100);
}
export async function listBatches(user:User,offset=0,limit=20){
  const {rows}=await db.query(`SELECT b.id,b.project_id,b.status,b.created_at,b.updated_at,count(i.id)::int AS total,
    count(i.id) FILTER(WHERE i.saved_at IS NOT NULL)::int AS saved
    FROM import_batches b LEFT JOIN import_batch_items i ON i.batch_id=b.id
    WHERE b.user_id=$1 AND b.workspace_id=$2 GROUP BY b.id ORDER BY b.created_at DESC,b.id LIMIT $3 OFFSET $4`,[user.id,user.workspace_id,limit,offset]);
  return {items:rows,offset,limit};
}
export async function readBatch(user:User,id:string,offset=0,limit=100){
  const batch=await owned(user,id);
  const {rows}=await db.query<Item & {upload_status:string|null;error_message:string|null;parse_status:string|null;parse_error:string|null;job_status:string|null;cancel_requested:boolean|null;indexed:boolean;accessible:boolean}>(`SELECT i.*,u.status AS upload_status,u.error_message,r.parse_status,r.error AS parse_error,j.status AS job_status,j.cancel_requested,
    EXISTS(SELECT 1 FROM document_indexes dx WHERE dx.revision_id=i.revision_id) AS indexed,
    (i.document_id IS NULL OR EXISTS(SELECT 1 FROM documents d WHERE d.id=i.document_id AND d.workspace_id=$5 AND
      (d.owner_id=$4 OR EXISTS(SELECT 1 FROM project_documents pd JOIN projects p ON p.id=pd.project_id
        WHERE pd.document_id=d.id AND p.workspace_id=$5 AND ${projectReadSql('p','$4')})))) AS accessible
    FROM import_batch_items i LEFT JOIN upload_sessions u ON u.id=i.upload_id LEFT JOIN document_revisions r ON r.id=i.revision_id LEFT JOIN research_jobs j ON j.id=i.job_id
    WHERE i.batch_id=$1 ORDER BY i.ordinal LIMIT $2 OFFSET $3`,[batch.id,limit,offset,user.id,user.workspace_id]);
  const total=Number((await db.query<{count:string}>('SELECT count(*) FROM import_batch_items WHERE batch_id=$1',[batch.id])).rows[0]!.count);
  const items=[];
  for(const row of rows){
    const accessible=row.accessible;
    const stage=row.saved_at ? (!accessible||!row.document_id?'unavailable':row.indexed?'ready':row.cancel_requested||row.job_status==='cancelled'?'saved':row.job_status==='failed'||row.parse_status==='failed'?'error':'parsing')
      : row.cancelled||batch.status==='cancelled'?'cancelled':!row.upload_id?'waiting':row.upload_status==='failed'?'error':row.upload_status==='expired'?'expired':row.upload_status==='cancelled'?'cancelled':row.upload_status??'waiting';
    items.push({id:row.id,ordinal:row.ordinal,filename:row.filename,byte_size:Number(row.byte_size),sha256:row.sha256,attempt:row.attempt,upload_id:accessible?row.upload_id:null,
      document_id:accessible?row.document_id:null,revision_id:accessible?row.revision_id:null,job_id:accessible?row.job_id:null,saved:!!row.saved_at,stage,
      error:accessible?(row.parse_error??row.error_message):'原件已不可访问'});
  }
  return {id:batch.id,project_id:batch.project_id,status:batch.status,created_at:batch.created_at,updated_at:batch.updated_at,total,offset,limit,items};
}
export async function cancelBatch(user:User,id:string){
  await owned(user,id);
  await transaction(async client=>{
    await client.query('SELECT pg_advisory_xact_lock($1)',[lock]);
    await client.query("UPDATE import_batches SET status='cancelled',updated_at=now() WHERE id=$1 AND user_id=$2",[id,user.id]);
    await client.query('UPDATE import_batch_items SET cancelled=true WHERE batch_id=$1 AND saved_at IS NULL',[id]);
    await client.query("UPDATE upload_sessions SET status='cancelled',updated_at=now() WHERE import_item_id IN(SELECT id FROM import_batch_items WHERE batch_id=$1) AND status IN('uploading','assembling','failed')",[id]);
    await client.query(`UPDATE research_jobs SET cancel_requested=true,
      status=CASE WHEN status IN('queued','waiting_authorization') THEN 'cancelled' ELSE status END,updated_at=now()
      WHERE id IN(SELECT job_id FROM import_batch_items WHERE batch_id=$1) AND user_id=$2 AND status IN('queued','running','waiting_authorization')`,[id,user.id]);
  });
  return readBatch(user,id);
}
export async function retryItem(user:User,id:string,itemId:string){
  writable(user); const batch=await owned(user,id); if(batch.project_id)await getProject(user,batch.project_id,true);
  const queued=await transaction(async client=>{
    await client.query('SELECT pg_advisory_xact_lock($1)',[lock]);
    const item=(await client.query<Item>('SELECT * FROM import_batch_items WHERE batch_id=$1 AND id=$2 FOR UPDATE',[id,uuid(itemId)])).rows[0];
    if(!item)throw missing();
    const current=(await client.query<Batch>('SELECT * FROM import_batches WHERE id=$1',[id])).rows[0]!;
    if(current.status==='cancelled')throw new HttpError(409,'IMPORT_CANCELLED','已取消批次不能重试，请创建新批次');
    if(item.saved_at){
      if(!item.document_id||!item.revision_id)throw new HttpError(409,'IMPORT_SOURCE_GONE','已导入原件已删除，不能重新发布');
      // Keep permission checks on the transaction connection: concurrent retries
      // must not exhaust the pool while waiting for the allocation lock.
      const source=await client.query('SELECT id FROM documents WHERE id=$1 AND workspace_id=$2 AND owner_id=$3 FOR KEY SHARE',[item.document_id,user.workspace_id,user.id]);
      if(!source.rowCount)throw new HttpError(404,'DOCUMENT_NOT_FOUND','资料不存在或当前账号无权修改');
      if((await client.query('SELECT 1 FROM document_indexes WHERE revision_id=$1',[item.revision_id])).rowCount)return;
      // A manual reparse may already own the revision, independently of this item's last job.
      const active=(await client.query<{id:string}>("SELECT id FROM research_jobs WHERE revision_id=$1 AND kind='parse' AND status IN('queued','running','waiting_authorization')",[item.revision_id])).rows[0];
      if(active){await client.query('UPDATE import_batch_items SET job_id=$2 WHERE id=$1',[item.id,active.id]);return;}
      const job=(await client.query<{id:string}>(`INSERT INTO research_jobs(id,user_id,workspace_id,kind,document_id,revision_id,processing_plan) VALUES($1,$2,$3,'parse',$4,$5,$6)
        ON CONFLICT(revision_id,kind) WHERE kind='parse' AND status IN('queued','running','waiting_authorization')
        DO UPDATE SET updated_at=research_jobs.updated_at RETURNING id`,[randomUUID(),user.id,user.workspace_id,item.document_id,item.revision_id,JSON.stringify(processingPlan())])).rows[0]!.id;
      await client.query("UPDATE document_revisions SET parse_status='queued',error=NULL WHERE id=$1",[item.revision_id]);
      await client.query('UPDATE import_batch_items SET job_id=$2,attempt=attempt+1,cancelled=false WHERE id=$1',[item.id,job]);
    }else{
      // Replaying a successful retry cannot allocate a second attempt before an upload starts.
      if(!item.upload_id&&!item.cancelled)return;
      if(item.upload_id){const upload=(await client.query<{status:string}>('SELECT status FROM upload_sessions WHERE id=$1',[item.upload_id])).rows[0];
        if(upload&&['uploading','assembling','completed'].includes(upload.status))return;}
      await client.query('UPDATE import_batch_items SET upload_id=NULL,attempt=attempt+1,cancelled=false WHERE id=$1',[item.id]);
    }
    await client.query('UPDATE import_batches SET updated_at=now() WHERE id=$1',[id]);
    return !!item.saved_at;
  });
  if(queued)localQueues.batch.notify();
  return readBatch(user,id);
}

/** Called only under the upload allocation lock. Original digest survives failed attempts. */
export async function bindImportUpload(client:PoolClient,user:User,itemId:string,filename:string,bytes:number,sha256:string,projectId:string|null):Promise<string|null>{
  const row=(await client.query<Item & {user_id:string;workspace_id:string;project_id:string|null;batch_status:string}>(`SELECT i.*,b.user_id,b.workspace_id,b.project_id,b.status AS batch_status FROM import_batch_items i JOIN import_batches b ON b.id=i.batch_id WHERE i.id=$1 FOR UPDATE OF i`,[uuid(itemId)])).rows[0];
  if(!row||row.user_id!==user.id||row.workspace_id!==user.workspace_id)throw missing();
  if(row.batch_status==='cancelled'||row.cancelled)throw new HttpError(409,'IMPORT_CANCELLED','导入条目已取消');
  if(row.filename!==filename||Number(row.byte_size)!==bytes||row.project_id!==projectId)throw new HttpError(409,'IMPORT_FILE_MISMATCH','文件与导入清单不符');
  if(row.sha256&&row.sha256!==sha256)throw new HttpError(409,'IMPORT_FILE_MISMATCH','文件内容与首次校验不同，请选择原文件');
  if(row.saved_at&&!row.upload_id)throw new HttpError(409,'IMPORT_ALREADY_SAVED','原件已保存，不能再次创建');
  if(row.upload_id)return row.upload_id;
  await client.query('UPDATE import_batch_items SET sha256=$2 WHERE id=$1',[row.id,sha256]);
  return null;
}
