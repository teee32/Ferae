import type { FastifyInstance, FastifyRequest } from 'fastify';
import { randomUUID, createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rm, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { db, transaction } from '../db.js';
import { config } from '../config.js';
import { resolveRange } from '../byte-range.js';
import { requireUser } from '../auth.js';
import { guardAgentProjectDeletion } from '../platform/orchestration/project.js';
import { getDocument, getProject, projectReadSql, documentPublishSql, requireProjectManager, filterDocumentIds } from '../access.js';
import { HttpError } from '../errors.js';
import { object, oneOf, text, uuid, version, locator, documentMetadata } from '../validation.js';
import { externalCancelRequested } from '../runs/cancellation.js';
import { retireInaccessibleProjectWaits } from '../research/jobs.js';
import { queuePersistedParse } from '../research/enqueue.js';
import type { User } from '../types.js';
import { createAnnotation, createProjectNote, filterNoteAttachments, requestKey } from '../research/reading-notes.js';
import { uploadFormat, validateUploadHeader } from '../uploads/formats.js';
import { uploadConfig } from '../uploads/config.js';
import { persistDirectRevision } from '../uploads/direct-revisions.js';

const prefix = '/api/v1';
const idParams = (request: FastifyRequest): Record<string,string> => request.params as Record<string,string>;
const query = (request: FastifyRequest): Record<string,string|undefined> => request.query as Record<string,string|undefined>;
const conflict = () => new HttpError(409,'VERSION_CONFLICT','This record changed in another window. Reload it before saving');
function writableUser(user: User): void { if(user.role==='viewer') throw new HttpError(403,'READ_ONLY','Your account cannot change shared content'); }
async function revisionFor(documentId: string, revisionId: unknown): Promise<Record<string,unknown>> {
  const result=await db.query('SELECT * FROM document_revisions WHERE id=$1 AND document_id=$2',[uuid(revisionId,'revision_id'),documentId]);
  if(!result.rows[0]) throw new HttpError(404,'REVISION_NOT_FOUND','Document revision not found');
  return result.rows[0];
}

interface Upload { id:string; storage_path:string; filename:string; mime:string; byte_size:number; hash:string; format:'pdf'|'epub'|'markdown'|'latex'|'office'|'csv'; fields:Record<string,string> }
async function receiveUpload(request: FastifyRequest): Promise<Upload> {
  if(!request.isMultipart()) throw new HttpError(415,'MULTIPART_REQUIRED','Upload a file using multipart/form-data');
  await mkdir(join(config.dataDir,'assets'),{recursive:true});
  const fields:Record<string,string>={};
  let result:Upload|undefined;
  let ownedPath:string|undefined;
  try {
    for await(const part of request.parts({limits:{fileSize:uploadConfig.legacyMaxBytes,files:1,fields:8,fieldSize:4096,parts:9}})) {
      if(part.type==='field') { fields[part.fieldname]=String(part.value);continue; }
      if(part.fieldname!=='file') throw new HttpError(400,'INVALID_FILE_FIELD','The uploaded file field must be named file');
      const {filename,extension,format,mime}=uploadFormat(part.filename);
      const id=randomUUID(),finalPath=join(config.dataDir,'assets',`${id}${extension}`);
      const hash=createHash('sha256');let bytes=0;let leading=Buffer.alloc(0);
      const meter=new Transform({transform(chunk:Buffer,_encoding,done){bytes+=chunk.length;hash.update(chunk);if(leading.length<512) leading=Buffer.concat([leading,chunk]).subarray(0,512);done(null,chunk);}});
      // No reader can resolve this UUID until the revision commits.
      const output=createWriteStream(finalPath,{flags:'wx',mode:0o600});
      output.once('open',()=>{ownedPath=finalPath;});
      await pipeline(part.file,meter,output);
      if(part.file.truncated) throw new HttpError(413,'FILE_TOO_LARGE',`Maximum multipart upload size is ${uploadConfig.legacyMaxBytes} bytes; use resumable uploads for larger files`);
      validateUploadHeader(format,extension,leading,bytes);
      result={id,storage_path:finalPath,filename,mime,byte_size:bytes,hash:hash.digest('hex'),format,fields};
    }
    if(!result||!ownedPath) throw new HttpError(400,'FILE_REQUIRED','Choose a file to upload');
    return result;
  } catch(error) {
    if(ownedPath) await rm(ownedPath,{force:true}).catch(()=>undefined);
    throw error;
  }
}
function safeStoragePath(path:string,root=config.dataDir):string{
  const result=resolve(path);const rel=relative(root,result);
  if(rel.startsWith('..')||isAbsolute(rel)||!rel) throw new HttpError(404,'FILE_NOT_FOUND','File not found');
  return result;
}

export async function registerLibrary(app:FastifyInstance):Promise<void>{
  app.get(`${prefix}/projects`,async(request)=>{
    const user=requireUser(request);const status=query(request).status;
    if(status) oneOf(status,['active','archived'],'status');
    const {rows}=await db.query(`SELECT p.*,(SELECT role FROM project_members WHERE project_id=p.id AND user_id=$1) AS member_role,(SELECT count(*)::int FROM project_documents WHERE project_id=p.id) AS document_count FROM projects p WHERE p.workspace_id=$2 AND ${projectReadSql('p')} AND ($3::text IS NULL OR p.status=$3) ORDER BY p.updated_at DESC`,[user.id,user.workspace_id,status??null]);
    return {items:rows.map((p)=>{const manage=p.owner_id===user.id||(p.visibility==='workspace'&&['owner','admin'].includes(user.role));return {...p,can_manage:manage,can_write:user.role!=='viewer'&&(manage||p.member_role==='editor')};})};
  });
  app.post(`${prefix}/projects`,async(request,reply)=>{
    const user=requireUser(request);writableUser(user);const body=object(request.body);
    const parentId=body.parent_id?uuid(body.parent_id,'parent_id'):null;
    if(parentId) await getProject(user,parentId,true);
    const id=randomUUID();
    await db.query(`INSERT INTO projects(id,workspace_id,owner_id,parent_id,title,goal,visibility) VALUES($1,$2,$3,$4,$5,$6,$7)`,[id,user.workspace_id,user.id,parentId,text(body.title,'title'),text(body.goal??'','goal',20_000,true),oneOf(body.visibility??'private',['private','workspace'],'visibility')]);
    reply.code(201);return getProject(user,id);
  });
  app.get(`${prefix}/projects/:id`,async(request)=>getProject(requireUser(request),idParams(request).id));
  app.patch(`${prefix}/projects/:id`,async(request)=>{
    const user=requireUser(request);const current=await getProject(user,idParams(request).id,true);const body=object(request.body);const expected=version(body.version);
    if(body.visibility!==undefined||body.parent_id!==undefined) await requireProjectManager(user,current.id);
    const parent=body.parent_id===undefined?current.parent_id:body.parent_id===null?null:uuid(body.parent_id,'parent_id');
    if(parent) await getProject(user,parent,true);
    await transaction(async(client)=>{
      // Serialize hierarchy edits so simultaneous A->B and B->A moves cannot
      // create a cycle after both requests inspect the old tree.
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)',[user.workspace_id]);
      if(parent){const cycle=await client.query(`WITH RECURSIVE descendants AS(SELECT id FROM projects WHERE id=$1 UNION SELECT p.id FROM projects p JOIN descendants d ON p.parent_id=d.id) SELECT 1 FROM descendants WHERE id=$2`,[current.id,parent]);if(cycle.rowCount) throw new HttpError(400,'PROJECT_CYCLE','A project cannot be moved under itself or a descendant');}
      const {rowCount}=await client.query(`UPDATE projects SET title=$3,goal=$4,status=$5,visibility=$6,parent_id=$7,version=version+1,updated_at=now() WHERE id=$1 AND version=$2`,[current.id,expected,body.title===undefined?current.title:text(body.title,'title'),body.goal===undefined?current.goal:text(body.goal,'goal',20_000,true),body.status===undefined?current.status:oneOf(body.status,['active','archived'],'status'),body.visibility===undefined?current.visibility:oneOf(body.visibility,['private','workspace'],'visibility'),parent]);
      if(!rowCount) throw conflict();
    });return getProject(user,current.id);
  });
  app.delete(`${prefix}/projects/:id`,async(request)=>{
    const user = requireUser(request);
    const id = uuid(idParams(request).id);
    return transaction(async client => {
      const actor = (await client.query<User>(
        'SELECT id,workspace_id,name,role FROM users WHERE id=$1 AND workspace_id=$2 AND active FOR SHARE',
        [user.id, user.workspace_id],
      )).rows[0];
      if (!actor) throw new HttpError(403, 'access_changed', '账户权限已变化');
      // Admission takes a shared project lock. Wait for it, then inspect a fresh
      // snapshot. The wait cleanup skips locked jobs to avoid inverting publication locks.
      const locked = await client.query(
        `SELECT p.id, (SELECT count(*) FROM research_conversations WHERE project_id=$1) AS answers
         FROM projects p WHERE p.id=$1 AND p.workspace_id=$2 AND ${projectReadSql('p', '$3')} FOR UPDATE OF p`,
        [id, actor.workspace_id, actor.id],
      );
      if (!locked.rowCount) throw new HttpError(404, 'PROJECT_NOT_FOUND', 'Project not found');
      await requireProjectManager(actor, id, client);
      await retireInaccessibleProjectWaits(client, id);
      const { rows: [pending] } = await client.query(`SELECT
        EXISTS(SELECT 1 FROM projects WHERE parent_id=$1) AS children,
        (EXISTS(SELECT 1 FROM research_threads WHERE project_id=$1) OR
          (SELECT count(*) FROM research_conversations WHERE project_id=$1)<>$2) AS conversations,
        EXISTS(SELECT 1 FROM research_jobs WHERE project_id=$1 AND queue IN ('batch','interactive')
          AND status NOT IN ('succeeded','failed','cancelled')) AS jobs,
        EXISTS(SELECT 1 FROM research_jobs j LEFT JOIN executor_runs x ON x.job_id=j.id
          WHERE j.project_id=$1 AND j.queue='external' AND (
            j.status NOT IN ('succeeded','failed','cancelled') OR
            (x.dispatched_at IS NOT NULL AND x.cancel_sent_at IS NULL AND ${externalCancelRequested})
          )) AS runs`, [id, locked.rows[0].answers]);
      if (pending.children) throw new HttpError(409, 'PROJECT_HAS_CHILDREN', 'Move or delete child projects first');
      if (pending.conversations) throw new HttpError(409, 'PROJECT_HAS_CONVERSATIONS', '项目有研究会话或新回答，请刷新核对，或归档项目以保留资料');
      if (pending.jobs) throw new HttpError(409, 'PROJECT_HAS_ACTIVE_JOBS', '请等待项目任务结束或先取消任务');
      if (pending.runs) throw new HttpError(409, 'PROJECT_HAS_ACTIVE_RUNS', '请等待外部任务结束或执行器确认取消后再删除项目');
      await guardAgentProjectDeletion(client, id);
      await client.query('DELETE FROM projects WHERE id=$1', [id]);
      return { deleted: true };
    });
  });
  app.get(`${prefix}/projects/:id/members`,async(request)=>{
    const user=requireUser(request);const project=await getProject(user,idParams(request).id);
    const {rows}=await db.query(`SELECT m.user_id,u.name,m.role FROM project_members m JOIN users u ON u.id=m.user_id WHERE m.project_id=$1 ORDER BY u.name`,[project.id]);return {items:rows};
  });
  app.post(`${prefix}/projects/:id/members`,async(request)=>{
    const user=requireUser(request);const project=await requireProjectManager(user,idParams(request).id);const body=object(request.body);
    const userId=uuid(body.user_id,'user_id');const role=oneOf(body.role,['editor','viewer'],'role');
    if(!(await db.query('SELECT 1 FROM users WHERE id=$1 AND workspace_id=$2 AND active',[userId,user.workspace_id])).rowCount) throw new HttpError(404,'MEMBER_NOT_FOUND','Workspace member not found');
    await db.query(`INSERT INTO project_members(project_id,user_id,role) VALUES($1,$2,$3) ON CONFLICT(project_id,user_id) DO UPDATE SET role=EXCLUDED.role`,[project.id,userId,role]);return {project_id:project.id,user_id:userId,role};
  });
  app.delete(`${prefix}/projects/:id/members/:userId`,async(request)=>{
    const user=requireUser(request);const project=await requireProjectManager(user,idParams(request).id);
    await db.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',[project.id,uuid(idParams(request).userId)]);return {deleted:true};
  });
  app.get(`${prefix}/projects/:id/notes`,async(request)=>{
    const user=requireUser(request);const project=await getProject(user,idParams(request).id);
    const {rows}=await db.query('SELECT n.*,u.name AS author_name FROM project_notes n JOIN users u ON u.id=n.user_id WHERE project_id=$1 ORDER BY updated_at DESC',[project.id]);return {items:await Promise.all(rows.map(row=>filterNoteAttachments(user,row)))};
  });
  app.post(`${prefix}/projects/:id/notes`,async(request,reply)=>{
    const user=requireUser(request);const projectId=uuid(idParams(request).id).toLowerCase();const body=object(request.body);
    const note=await createProjectNote(user,projectId,body,requestKey(request.headers['idempotency-key']));reply.code(201);return filterNoteAttachments(user,note);
  });
  app.patch(`${prefix}/projects/:id/notes/:noteId`,async(request)=>{
    const user=requireUser(request);const project=await getProject(user,idParams(request).id,true);const body=object(request.body);
    const note=await db.query('SELECT * FROM project_notes WHERE id=$1 AND project_id=$2',[uuid(idParams(request).noteId),project.id]);
    if(!note.rows[0]) throw new HttpError(404,'NOTE_NOT_FOUND','Note not found');
    const {rows}=await db.query('UPDATE project_notes SET title=$4,body=$5,version=version+1,updated_at=now() WHERE id=$1 AND project_id=$2 AND version=$3 RETURNING *',[idParams(request).noteId,project.id,version(body.version),body.title===undefined?note.rows[0].title:text(body.title,'title'),body.body===undefined?note.rows[0].body:text(body.body,'body',500_000,true)]);
    if(!rows[0]) throw conflict();return filterNoteAttachments(user,rows[0]);
  });
  app.delete(`${prefix}/projects/:id/notes/:noteId`,async(request)=>{
    const project=await getProject(requireUser(request),idParams(request).id,true);const expected=version(Number(query(request).version));
    const {rowCount}=await db.query('DELETE FROM project_notes WHERE id=$1 AND project_id=$2 AND version=$3',[uuid(idParams(request).noteId),project.id,expected]);
    if(!rowCount) throw conflict();return {deleted:true};
  });

  app.get(`${prefix}/documents`,async(request)=>{
    const user=requireUser(request);const q=query(request);const ids=await filterDocumentIds(user,{...q,include_archived:q.include_archived==='true'});
    const limit=Math.min(Math.max(Number(q.limit)||100,1),200);const offset=Math.max(Number(q.offset)||0,0);
    const [{rows},count]=await Promise.all([
      db.query(`SELECT d.*,${documentPublishSql('$5', '$6')} AS can_reparse,r.parse_status,r.error,r.filename,r.byte_size,r.mime FROM documents d LEFT JOIN document_revisions r ON r.id=d.current_revision_id WHERE d.id=ANY($1::uuid[]) AND ($2::text IS NULL OR d.title ILIKE '%' || $2 || '%') ORDER BY d.updated_at DESC,d.id LIMIT $3 OFFSET $4`,[ids,q.q??null,limit,offset,user.id,user.role]),
      db.query(`SELECT count(*)::int AS total FROM documents d WHERE d.id=ANY($1::uuid[]) AND ($2::text IS NULL OR d.title ILIKE '%' || $2 || '%')`,[ids,q.q??null]),
    ]);
    return {items:rows.map((row)=>({...row,can_write:user.role!=='viewer'&&row.owner_id===user.id})),total:count.rows[0].total};
  });
  app.post(`${prefix}/documents`,async(request,reply)=>{
    const user=requireUser(request);writableUser(user);
    const documentId=randomUUID(),upload=await receiveUpload(request);
    await persistDirectRevision(user,documentId,upload,()=>{
      const projectId=upload.fields.project_id||query(request).project_id;
      const project=projectId?uuid(projectId,'project_id'):undefined;
      const title=upload.fields.title?text(upload.fields.title,'title'):upload.filename.replace(/\.[^.]+$/,'');
      let metadata=documentMetadata({});
      if(upload.fields.metadata){let decoded:unknown;try{decoded=JSON.parse(upload.fields.metadata);}catch{throw new HttpError(400,'INVALID_METADATA','The metadata multipart field must contain valid JSON');}metadata=documentMetadata(decoded);}
      return {kind:'create',project,title,format:upload.format,metadata};
    });
    const queued=await queuePersistedParse(documentId,upload.id,user.id);reply.code(201);
    return {...await getDocument(user,documentId),revision_id:upload.id,...queued};
  });
  app.get(`${prefix}/documents/:id`,async(request)=>{
    const document=await getDocument(requireUser(request),idParams(request).id);
    const {rows}=await db.query('SELECT id,document_id,hash,filename,mime,byte_size,parse_status,error,created_at FROM document_revisions WHERE document_id=$1 ORDER BY created_at DESC',[document.id]);
    const current=rows.find((row)=>row.id===document.current_revision_id);
    return {...document,parse_status:current?.parse_status,filename:current?.filename,byte_size:current?.byte_size,revisions:rows};
  });
  app.patch(`${prefix}/documents/:id`,async(request)=>{
    const user=requireUser(request);const document=await getDocument(user,idParams(request).id,true);const body=object(request.body);
    const metadata=body.metadata===undefined?document.metadata:documentMetadata(body.metadata,document.metadata);
    const {rowCount}=await db.query('UPDATE documents SET title=$3,status=$4,metadata=$5,version=version+1,updated_at=now() WHERE id=$1 AND version=$2',[document.id,version(body.version),body.title===undefined?document.title:text(body.title,'title'),body.status===undefined?document.status:oneOf(body.status,['active','archived'],'status'),metadata]);
    if(!rowCount) throw conflict();return getDocument(user,document.id);
  });
  app.delete(`${prefix}/documents/:id`,async(request)=>{
    const user=requireUser(request);const document=await getDocument(user,idParams(request).id,true);
    const paths=await transaction(async(client)=>{const {rows}=await client.query('SELECT storage_path FROM document_revisions WHERE document_id=$1',[document.id]);await client.query('DELETE FROM documents WHERE id=$1',[document.id]);return rows.map((row)=>String(row.storage_path));});
    await Promise.allSettled(paths.map((path)=>rm(safeStoragePath(path),{force:true})));
    return {deleted:true};
  });
  app.post(`${prefix}/documents/:id/revisions`,async(request,reply)=>{
    const user=requireUser(request);const document=await getDocument(user,idParams(request).id,true);const upload=await receiveUpload(request);
    await persistDirectRevision(user,document.id,upload,()=>{
      if(upload.format!==document.format) throw new HttpError(400,'FORMAT_MISMATCH','A revision must use the same document format');
      return {kind:'replace',expected:document.current_revision_id};
    });
    const queued=await queuePersistedParse(document.id,upload.id,user.id);reply.code(201);
    return {...await getDocument(user,document.id),revision_id:upload.id,...queued};
  });
  app.put(`${prefix}/projects/:id/documents/:documentId`,async(request)=>{
    const user=requireUser(request);const project=await getProject(user,idParams(request).id,true);const document=await getDocument(user,idParams(request).documentId,true);
    await db.query('INSERT INTO project_documents(project_id,document_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[project.id,document.id]);return {project_id:project.id,document_id:document.id};
  });
  app.delete(`${prefix}/projects/:id/documents/:documentId`,async(request)=>{
    const project=await getProject(requireUser(request),idParams(request).id,true);
    await db.query('DELETE FROM project_documents WHERE project_id=$1 AND document_id=$2',[project.id,uuid(idParams(request).documentId)]);return {removed:true};
  });
  app.get(`${prefix}/documents/:id/file`, { config: { swagger: { exposeHeadRoute: true } } }, async(request,reply)=>{
    const document=await getDocument(requireUser(request),idParams(request).id);
    const revision=await revisionFor(document.id,query(request).revision_id??document.current_revision_id);
    let filePath:string;let fileStat:Awaited<ReturnType<typeof stat>>;
    try {
      // A saved path uses the configured spelling of DATA_DIR. Compare each
      // pair in the same namespace, even when the parent has a system alias.
      const stored=safeStoragePath(String(revision.storage_path));
      const [root, file]=await Promise.all([realpath(config.dataDir),realpath(stored)]);
      filePath=safeStoragePath(file,root);
      fileStat=await stat(filePath);
    }
    catch{throw new HttpError(404,'FILE_NOT_FOUND','The stored file is unavailable');}
    if(!fileStat.isFile()) throw new HttpError(404,'FILE_NOT_FOUND','File not found');
    const size=fileStat.size;const etag=`"${revision.hash}"`;
    reply.header('Content-Type',String(revision.mime)).header('Accept-Ranges','bytes').header('ETag',etag).header('Cache-Control','private, no-cache').header('Content-Disposition',`inline; filename*=UTF-8''${encodeURIComponent(String(revision.filename))}`).header('X-Content-Type-Options','nosniff');
    if(request.headers['if-none-match']===etag&&!request.headers.range) return reply.code(304).send();
    let range=request.headers.range;
    if(request.headers['if-range']&&request.headers['if-range']!==etag) range=undefined;
    if(range){
      const selected=resolveRange(reply,size,range);
      if (!selected) return reply.send();
      return request.method === 'HEAD' ? reply.send(Readable.from([])) : reply.send(createReadStream(filePath,selected));
    }
    // Match the GET Content-Length without opening a stream on the source.
    reply.header('Content-Length', size);
    return request.method === 'HEAD' ? reply.send(Readable.from([])) : reply.send(createReadStream(filePath));
  });

  app.get(`${prefix}/documents/:id/annotations`,async(request)=>{
    const user=requireUser(request);const document=await getDocument(user,idParams(request).id);const q=query(request);
    const {rows}=await db.query(`SELECT a.*, (COALESCE((a.analysis_snapshot->'selection'->>'revision_id')::uuid,a.revision_id) IS DISTINCT FROM d.current_revision_id OR (a.analysis_snapshot IS NOT NULL AND a.analysis_snapshot->'selection'->>'source_fingerprint' IS DISTINCT FROM i.fingerprint)) AS stale
      FROM annotations a JOIN documents d ON d.id=a.document_id LEFT JOIN document_indexes i ON i.revision_id=COALESCE((a.analysis_snapshot->'selection'->>'revision_id')::uuid,a.revision_id)
      WHERE a.user_id=$1 AND a.document_id=$2 AND ($3 OR a.deleted_at IS NULL) AND ($4::uuid IS NULL OR a.revision_id=$4) ORDER BY a.created_at`,[user.id,document.id,q.include_deleted==='true',q.revision_id?uuid(q.revision_id):null]);return {items:rows};
  });
  app.post(`${prefix}/documents/:id/annotations`,async(request,reply)=>{
    const result=await createAnnotation(requireUser(request),idParams(request).id,object(request.body),requestKey(request.headers['idempotency-key']));reply.code(201);return result;
  });
  app.patch(`${prefix}/annotations/:id`,async(request)=>{
    const user=requireUser(request);const body=object(request.body);
    const found=await db.query('SELECT * FROM annotations WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL',[uuid(idParams(request).id),user.id]);
    const old=found.rows[0];if(!old) throw new HttpError(404,'ANNOTATION_NOT_FOUND','Annotation not found');await getDocument(user,old.document_id);
    if(old.analysis_snapshot && (body.quote!==undefined || body.locator!==undefined)) throw new HttpError(400,'immutable_source','分析摘录的原文与定位不能修改，请编辑个人笔记');
    const {rows}=await db.query(`UPDATE annotations SET kind=$4,quote=$5,note=$6,color=$7,locator=$8,version=version+1,updated_at=now() WHERE id=$1 AND user_id=$2 AND version=$3 AND deleted_at IS NULL RETURNING *`,[old.id,user.id,version(body.version),body.kind===undefined?old.kind:oneOf(body.kind,['highlight','note','bookmark'],'kind'),body.quote===undefined?old.quote:text(body.quote,'quote',100_000,true),body.note===undefined?old.note:text(body.note,'note',100_000,true),body.color===undefined?old.color:text(body.color,'color',32),body.locator===undefined?old.locator:locator(body.locator)]);
    if(!rows[0]) throw conflict();return rows[0];
  });
  app.delete(`${prefix}/annotations/:id`,async(request)=>{
    const user=requireUser(request);const expected=version(Number(query(request).version));
    const found=await db.query('SELECT document_id FROM annotations WHERE id=$1 AND user_id=$2',[uuid(idParams(request).id),user.id]);
    if(!found.rows[0]) throw new HttpError(404,'ANNOTATION_NOT_FOUND','Annotation not found');await getDocument(user,found.rows[0].document_id);
    const {rows}=await db.query('UPDATE annotations SET deleted_at=now(),updated_at=now(),version=version+1 WHERE id=$1 AND user_id=$2 AND version=$3 AND deleted_at IS NULL RETURNING version',[idParams(request).id,user.id,expected]);
    if(!rows[0]) throw conflict();return {deleted:true,version:rows[0].version};
  });
}
