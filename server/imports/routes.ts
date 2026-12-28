import type { FastifyInstance } from 'fastify';
import { array, bool, choice, id, integer, nullable, obj, str, timestamp, type ContractMap } from '../api-schema.js';
import { requireUser } from '../auth.js';
import { createBatch, readBatch, listBatches, cancelBatch, retryItem, pageNumber } from './store.js';
const item=obj({id,ordinal:integer,filename:str,byte_size:integer,sha256:nullable(str),attempt:integer,upload_id:nullable(id),document_id:nullable(id),revision_id:nullable(id),job_id:nullable(id),saved:bool,stage:str,error:nullable(str)},['id','ordinal','filename','byte_size','sha256','attempt','upload_id','document_id','revision_id','job_id','saved','stage','error']);
const summary=obj({id,project_id:nullable(id),status:choice('active','cancelled'),created_at:timestamp,updated_at:timestamp,total:integer,saved:integer},['id','project_id','status','created_at','updated_at','total','saved']);
const batch=obj({id,project_id:nullable(id),status:choice('active','cancelled'),created_at:timestamp,updated_at:timestamp,total:integer,offset:integer,limit:integer,items:array(item)},['id','project_id','status','created_at','updated_at','total','offset','limit','items']);
const query=obj({offset:{type:'integer',minimum:0},limit:{type:'integer',minimum:1,maximum:100}});
export const importContracts:ContractMap={
  'POST /import-batches':{summary:'Create a private, durable import manifest without allocating uploads',headers:obj({'idempotency-key':str},['idempotency-key']),body:obj({project_id:id,items:{...array(obj({filename:str,byte_size:{type:'integer',minimum:1,maximum:2147483648}},['filename','byte_size'])),minItems:1,maxItems:1000}},['items']),response:{201:batch}},
  'GET /import-batches':{summary:'List only the current account’s import batches',querystring:query,response:{200:obj({items:array(summary),offset:integer,limit:integer},['items','offset','limit'])}},
  'GET /import-batches/:id':{summary:'Read paginated import progress, independently of upload completion',querystring:query,response:{200:batch}},
  'POST /import-batches/:id/cancel':{summary:'Cancel unfinished imports without deleting saved originals',response:{200:batch}},
  'POST /import-batches/:id/items/:itemId/retry':{summary:'Retry failed upload or parse without duplicating a saved original',response:{200:batch}},
};
export async function registerImportRoutes(app:FastifyInstance):Promise<void>{
  app.post('/api/v1/import-batches',async(request,reply)=>{const result=await createBatch(requireUser(request),request.body,request.headers['idempotency-key']);return reply.code(201).send(result);});
  app.get('/api/v1/import-batches',async request=>{const q=request.query as {offset?:string;limit?:string};return listBatches(requireUser(request),pageNumber(q.offset,0,1_000_000),pageNumber(q.limit,20,100,1));});
  app.get<{Params:{id:string};Querystring:{offset?:string;limit?:string}}>('/api/v1/import-batches/:id',async request=>readBatch(requireUser(request),request.params.id,pageNumber(request.query.offset,0,1000),pageNumber(request.query.limit,100,100,1)));
  app.post<{Params:{id:string}}>('/api/v1/import-batches/:id/cancel',async request=>cancelBatch(requireUser(request),request.params.id));
  app.post<{Params:{id:string;itemId:string}}>('/api/v1/import-batches/:id/items/:itemId/retry',async request=>retryItem(requireUser(request),request.params.id,request.params.itemId));
}
