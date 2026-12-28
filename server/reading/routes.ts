import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { db, transaction, type PoolClient } from '../db.js';
import { requireUser } from '../auth.js';
import { documentReadSql, projectReadSql } from '../access.js';
import { HttpError } from '../errors.js';
import { matchesUuid, object, uuid, version, locator as checkedLocator } from '../validation.js';
import { canonicalJson, digest } from '../research/text.js';
import type { User } from '../types.js';
import { array, id, integer, nullable, obj, str, timestamp, locator, error, type ContractMap } from '../api-schema.js';

const conflictDto = obj({ id, revision_id:id, locator, progress:{ type:'number',minimum:0,maximum:1 }, base_version:integer, created_at:timestamp }, ['id','revision_id','locator','progress','base_version','created_at']);
const positionDto = obj({ user_id:id, document_id:id, revision_id:id, locator, progress:{ type:'number',minimum:0,maximum:1 }, version:integer, updated_at:timestamp, conflicts:array(conflictDto) }, ['user_id','document_id','revision_id','locator','progress','version','updated_at','conflicts']);
export const readingContracts: ContractMap = {
  'GET /reading/recent': { summary:'Read the current account’s accessible recent reading', querystring:obj({ limit:{ ...integer,minimum:1,maximum:20,default:6 } }), response:{ 200:obj({ items:array(obj({ document_id:id,title:str,format:str,progress:nullable({ type:'number',minimum:0,maximum:1 }),last_read_at:timestamp },['document_id','title','format','progress','last_read_at'])) },['items']) } },
  'POST /documents/:id/reading-activity': { summary:'Record one successfully displayed foreground reading event without changing position', body:obj({ revision_id:id,operation_id:id },['revision_id','operation_id']), response:{ 200:obj({ last_read_at:timestamp },['last_read_at']) } },
  'GET /documents/:id/position': { summary:'Read current account position and unresolved competing positions', response:{ 200:nullable(positionDto) } },
  'PUT /documents/:id/position': { summary:'Save a versioned position; explicit conflict resolution never clears unseen conflicts', body:obj({ revision_id:id,locator,progress:{ type:'number',minimum:0,maximum:1 },version:{ ...integer,minimum:0 },operation_id:id,resolve_conflicts:{ ...array(id),maxItems:32,uniqueItems:true } },['revision_id','locator','progress','version']),response:{ 200:positionDto,409:error } },
};
interface Position { revision_id:string; locator:Record<string,unknown>; progress:number; version:number }
interface Result { status:number; body:Record<string,unknown> }
const conflictResult = (code='VERSION_CONFLICT', message='阅读进度已变化，请重新读取并明确选择位置'):Result => ({ status:409,body:{ error:{ code,message } } });

/** Lock the actual ACL and source rows until the reading write commits. */
async function lockAccess(client:PoolClient,user:User,documentId:string,revisionId:string):Promise<void> {
  // Lock in account -> document -> revision order. The dependencies keep
  // all three locks through commit, but require one round trip on the owner path.
  const { rows: [access] }=await client.query<{
    account: string | null; owner_id: string | null; revision: string | null;
  }>(`WITH account AS (
      SELECT id FROM users WHERE id=$1 AND workspace_id=$2 AND active FOR SHARE
    ), doc AS (
      SELECT d.id,d.owner_id FROM documents d CROSS JOIN account
      WHERE d.id=$3 AND d.workspace_id=$2 FOR SHARE OF d
    ), revision AS (
      SELECT r.id FROM document_revisions r JOIN doc ON r.document_id=doc.id
      WHERE r.id=$4 FOR SHARE OF r
    )
    SELECT (SELECT id FROM account) AS account, (SELECT owner_id FROM doc) AS owner_id,
      (SELECT id FROM revision) AS revision`,[user.id,user.workspace_id,documentId,revisionId]);
  if(!access?.account) throw new HttpError(403,'READING_ACCESS_REVOKED','账号已停用');
  if(!access.owner_id) throw new HttpError(404,'DOCUMENT_NOT_FOUND','资料不存在');
  if(!access.revision) throw new HttpError(404,'REVISION_NOT_FOUND','找不到资料版本');
  if(access.owner_id===user.id) return;
  const project=(await client.query<{id:string;owner_id:string;visibility:string}>(`SELECT p.id,p.owner_id,p.visibility FROM projects p JOIN project_documents pd ON pd.project_id=p.id
    WHERE pd.document_id=$2 AND p.workspace_id=$3 AND ${projectReadSql('p')}
    ORDER BY p.id LIMIT 1 FOR SHARE OF p,pd`,[user.id,documentId,user.workspace_id])).rows[0];
  if(!project) throw new HttpError(404,'DOCUMENT_NOT_FOUND','资料不存在');
  if(project.owner_id===user.id||project.visibility==='workspace') return;
  if(!(await client.query('SELECT user_id FROM project_members WHERE project_id=$1 AND user_id=$2 FOR SHARE',[project.id,user.id])).rowCount) throw new HttpError(404,'DOCUMENT_NOT_FOUND','资料不存在');
}

const touchActivity = `ON CONFLICT(user_id,document_id) DO UPDATE SET revision_id=EXCLUDED.revision_id,
  last_read_at=greatest(reading_activity.last_read_at,EXCLUDED.last_read_at)`;
async function activity(client:PoolClient,userId:string,documentId:string,revisionId:string) {
  return (await client.query<{last_read_at:Date}>(`INSERT INTO reading_activity(user_id,document_id,revision_id,last_read_at)
    VALUES($1,$2,$3,clock_timestamp()) ${touchActivity} RETURNING last_read_at`,[userId,documentId,revisionId])).rows[0]!;
}

async function mutate(user:User,documentId:string,revisionId:string,operationId:string|null,fingerprint:string,run:(client:PoolClient)=>Promise<Result>):Promise<Result> {
  return transaction(async client=>{
    // PostgreSQL UUID equality is case insensitive. Use that same identity
    // for both locks. Always acquire operation before document, then use a
    // fresh READ COMMITTED snapshot for access and replay after any wait.
    const documentKey=`${user.id}:document:${documentId.toLowerCase()}`;
    if(operationId) {
      await client.query(`WITH operation AS MATERIALIZED (
          SELECT pg_advisory_xact_lock(hashtextextended($1,7631015))
        ) SELECT pg_advisory_xact_lock(hashtextextended($2,7631015)) FROM operation`,
        [`${user.id}:operation:${operationId.toLowerCase()}`,documentKey]);
    } else {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,7631015))',[documentKey]);
    }
    await lockAccess(client,user,documentId,revisionId);
    if(operationId) {
      const previous=(await client.query<{fingerprint:string;status_code:number;response:Record<string,unknown>}>('SELECT fingerprint,status_code,response FROM reading_operations WHERE user_id=$1 AND operation_id=$2',[user.id,operationId])).rows[0];
      if(previous) {
        if(previous.fingerprint!==fingerprint) return conflictResult('IDEMPOTENCY_CONFLICT','此操作 ID 已用于其他内容');
        return {status:previous.status_code,body:previous.response};
      }
    }
    const result=await run(client);
    if(operationId) await client.query('INSERT INTO reading_operations(user_id,operation_id,document_id,fingerprint,status_code,response) VALUES($1,$2,$3,$4,$5,$6)',[user.id,operationId,documentId,fingerprint,result.status,JSON.stringify(result.body)]);
    return result;
  });
}

export async function registerReading(app:FastifyInstance):Promise<void> {
  app.get('/api/v1/reading/recent',async(request,reply)=>{
    const user=requireUser(request);const query=request.query as {limit?:unknown};
    const raw=query.limit;const limit=raw===undefined?6:typeof raw==='string'&&/^(?:[1-9]|1[0-9]|20)$/u.test(raw)?Number(raw):NaN;
    if(!Number.isInteger(limit)) throw new HttpError(400,'INVALID_LIMIT','limit 须为 1–20 的整数');
    const {rows}=await db.query(`WITH RECURSIVE archived_tree AS (
      SELECT id FROM projects WHERE workspace_id=$2 AND status='archived'
      UNION SELECT p.id FROM projects p JOIN archived_tree a ON p.parent_id=a.id
    ), readable_projects AS (
      SELECT p.id FROM projects p WHERE p.workspace_id=$2 AND ${projectReadSql('p')} AND p.id NOT IN(SELECT id FROM archived_tree)
    ) SELECT d.id AS document_id,d.title,d.format,
      CASE WHEN EXISTS(SELECT 1 FROM reading_position_conflicts c WHERE c.user_id=$1 AND c.document_id=d.id) THEN NULL ELSE coalesce(pos.progress,0) END AS progress,a.last_read_at
      FROM reading_activity a JOIN documents d ON d.id=a.document_id
      LEFT JOIN reading_positions pos ON pos.user_id=a.user_id AND pos.document_id=a.document_id
      WHERE a.user_id=$1 AND d.workspace_id=$2 AND d.status='active' AND (
        EXISTS(SELECT 1 FROM project_documents pd JOIN readable_projects p ON p.id=pd.project_id WHERE pd.document_id=d.id)
        OR (d.owner_id=$1 AND NOT EXISTS(SELECT 1 FROM project_documents pd WHERE pd.document_id=d.id))
      ) ORDER BY a.last_read_at DESC,d.id LIMIT $3`,[user.id,user.workspace_id,limit]);
    return reply.header('Cache-Control','private, no-store').send({items:rows});
  });
  app.post('/api/v1/documents/:id/reading-activity',async(request,reply)=>{
    const user=requireUser(request);const documentId=uuid((request.params as {id:string}).id);const body=object(request.body);
    const revisionId=uuid(body.revision_id,'revision_id');const operationId=uuid(body.operation_id,'operation_id');
    const fingerprint=digest(canonicalJson({kind:'activity',documentId,revisionId}));
    const result=await mutate(user,documentId,revisionId,operationId,fingerprint,async client=>({status:200,body:await activity(client,user.id,documentId,revisionId)}));
    return reply.code(result.status).send(result.body);
  });
  app.get('/api/v1/documents/:id/position',async request=>{
    const user=requireUser(request);
    const documentId=uuid((request.params as {id:string}).id);
    const {rows}=await db.query(`SELECT p.user_id,p.document_id,p.revision_id,p.locator,p.progress,p.version,p.updated_at,
      coalesce((SELECT jsonb_agg(jsonb_build_object('id',c.id,'revision_id',c.revision_id,'locator',c.locator,'progress',c.progress,'base_version',c.base_version,'created_at',c.created_at) ORDER BY c.created_at,c.id)
        FROM reading_position_conflicts c WHERE c.user_id=p.user_id AND c.document_id=p.document_id),'[]'::jsonb) AS conflicts
      FROM documents d LEFT JOIN reading_positions p ON p.document_id=d.id AND p.user_id=$1
      WHERE d.id=$2 AND d.workspace_id=$3 AND ${documentReadSql('$1')}`,[user.id,documentId,user.workspace_id]);
    if(!rows[0]) throw new HttpError(404,'DOCUMENT_NOT_FOUND','Document not found');
    return rows[0].user_id ? rows[0] : null;
  });
  app.put('/api/v1/documents/:id/position',async(request,reply)=>{
    const user=requireUser(request);const documentId=uuid((request.params as {id:string}).id);const body=object(request.body);
    const revisionId=uuid(body.revision_id,'revision_id');const expected=version(body.version);const location=checkedLocator(body.locator);
    if(location.revision_id!==undefined&&!matchesUuid(location.revision_id,revisionId)) throw new HttpError(400,'REVISION_MISMATCH','位置与资料版本不一致');
    const progress=body.progress;
    if(typeof progress!=='number'||!Number.isFinite(progress)||progress<0||progress>1) throw new HttpError(400,'INVALID_PROGRESS','进度须为 0–1 的有限数字');
    const operationId=body.operation_id===undefined?null:uuid(body.operation_id,'operation_id');
    if(body.resolve_conflicts!==undefined&&(!Array.isArray(body.resolve_conflicts)||body.resolve_conflicts.length>32)) throw new HttpError(400,'INVALID_CONFLICTS','冲突选择无效');
    const resolved=body.resolve_conflicts===undefined?[]:(body.resolve_conflicts as unknown[]).map(value=>uuid(value,'resolve_conflicts'));
    const resolvedIds=new Set(resolved.map(id=>id.toLowerCase()));
    if(resolvedIds.size!==resolved.length) throw new HttpError(400,'INVALID_CONFLICTS','冲突选择不能重复');
    const fingerprint=digest(canonicalJson({kind:'position',documentId,revisionId,expected,location,progress,resolved:[...resolved].sort()}));
    const result=await mutate(user,documentId,revisionId,operationId,fingerprint,async client=>{
      const { current, pending }=(await client.query<{current:number|null; pending:string[]}>(`SELECT
        (SELECT version FROM reading_positions WHERE user_id=$1 AND document_id=$2) AS current,
        ARRAY(SELECT id FROM reading_position_conflicts WHERE user_id=$1 AND document_id=$2) AS pending`,
        [user.id,documentId])).rows[0]!;
      if((current??0)!==expected) {
        // A non-existent or future version is not a competing observed position.
        // In particular, never create an unresolvable conflict without a current row.
        if(current===null||expected>current) return conflictResult();
        const candidateFingerprint=digest(canonicalJson({revisionId,expected,location,progress}));
        if(pending.length>=32&&!(await client.query('SELECT 1 FROM reading_position_conflicts WHERE user_id=$1 AND document_id=$2 AND fingerprint=$3',[user.id,documentId,candidateFingerprint])).rowCount) return conflictResult('READING_CONFLICT_LIMIT','待确认位置过多，请先解决现有冲突');
        await client.query(`INSERT INTO reading_position_conflicts(id,user_id,document_id,revision_id,base_version,locator,progress,fingerprint)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(user_id,document_id,fingerprint) DO NOTHING`,[randomUUID(),user.id,documentId,revisionId,expected,JSON.stringify(location),progress,candidateFingerprint]);
        return conflictResult();
      }
      if(pending.length!==resolved.length||pending.some(id=>!resolvedIds.has(id))) return conflictResult('READING_CONFLICTS_CHANGED','待确认位置已变化，请重新读取并明确选择');
      const saved=(await client.query<Position>(`WITH saved AS (
          INSERT INTO reading_positions(user_id,document_id,revision_id,locator,progress) VALUES($1,$2,$3,$4,$5)
          ON CONFLICT(user_id,document_id) DO UPDATE SET revision_id=EXCLUDED.revision_id,locator=EXCLUDED.locator,
            progress=EXCLUDED.progress,version=reading_positions.version+1,updated_at=clock_timestamp()
          RETURNING user_id,document_id,revision_id,locator,progress,version,updated_at
        ), touched AS (
          INSERT INTO reading_activity(user_id,document_id,revision_id,last_read_at)
          SELECT user_id,document_id,revision_id,clock_timestamp() FROM saved ${touchActivity}
        ) SELECT * FROM saved`,[user.id,documentId,revisionId,JSON.stringify(location),progress])).rows[0]!;
      if(resolved.length) await client.query('DELETE FROM reading_position_conflicts WHERE user_id=$1 AND document_id=$2 AND id=ANY($3::uuid[])',[user.id,documentId,resolved]);
      return {status:200,body:{...saved,conflicts:[]}};
    });
    return reply.code(result.status).send(result.body);
  });
}
