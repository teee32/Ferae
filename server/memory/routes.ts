import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireUser } from '../auth.js';
import { agents, changeSettings, newAgent, preferences, updateAgent } from './access.js';
import { deleteAgent, forget } from './erase.js';
import { transaction } from '../db.js';
import { proposal, rememberTask } from './experience.js';
import { cancel, jobById, jobs, schedule } from './jobs.js';
import { reflect } from './organize.js';
import { uses } from './lineage.js';
import { exportMemory, importMemory, ownership } from './portable.js';
import { approveChange, invokeTool } from './tools.js';
import { counts, searchItems } from './query.js';
import { getItem, history } from './read.js';
import { expected, id, parse, search, targetKind, version } from './schema.js';
import { indexMemory, recallMemory } from './vectors.js';
import { editMemory, retainMemory, reviewMemory, shareMemory } from './write.js';

const root = '/api/v1/memory';
type Identified = {Params:{id:string}};
const before = z.strictObject({ before: z.coerce.number().pipe(version).optional() });

export async function registerMemory(app: FastifyInstance) {
  app.get(root+'/ownership', request => ownership(requireUser(request),request.query));
  app.post(root+'/export', request => exportMemory(requireUser(request),request.body));
  app.post(root+'/import', request => importMemory(requireUser(request),request.body));
  app.post(root+'/tools', request => invokeTool(requireUser(request),request.body));
  app.post(root+'/tools/approve', request => approveChange(requireUser(request),request.body));
  app.get(root+'/jobs', request => jobs(requireUser(request)));
  app.post(root+'/jobs', async (request,reply) =>
    reply.code(202).send(await schedule(requireUser(request),request.body,request.headers['idempotency-key'])));
  app.get<Identified>(root+'/jobs/:id', request => jobById(requireUser(request),parse(id,request.params.id)));
  app.post<Identified>(root+'/jobs/:id/cancel', request => {
    parse(z.strictObject({}), request.body ?? {});
    return cancel(requireUser(request),parse(id,request.params.id));
  });
  app.post(root+'/experience', request => rememberTask(requireUser(request),request.body));
  app.get<Identified>(root+'/items/:id/reflect', request =>
    transaction(client => reflect(requireUser(request),client,parse(id,request.params.id))));
  app.post<Identified>(root+'/items/:id/proposal', request =>
    proposal(requireUser(request),parse(id,request.params.id),parse(expected,request.body).expected_version));
  app.get(root+'/settings', request => preferences(requireUser(request)));
  app.patch(root+'/settings', request => changeSettings(requireUser(request), request.body));
  app.get(root+'/agents', async request => ({ items: await agents(requireUser(request)) }));
  app.post(root+'/agents', async (request,reply) =>
    reply.code(201).send(await newAgent(requireUser(request), request.body)));
  app.patch<Identified>(root+'/agents/:id', request =>
    updateAgent(requireUser(request), parse(id,request.params.id), request.body));
  app.delete<Identified>(root+'/agents/:id', request =>
    deleteAgent(requireUser(request), parse(id,request.params.id), parse(expected,request.body).expected_version));
  app.post(root+'/recall', request => recallMemory(requireUser(request),request.body));
  app.post<Identified>(root+'/items/:id/index', request =>
    indexMemory(requireUser(request),parse(id,request.params.id),request.body));
  app.post(root+'/search', request => searchItems(requireUser(request),request.body));
  app.post(root+'/stats', request => counts(requireUser(request),parse(search,request.body)));
  app.post(root+'/items', async (request,reply) =>
    reply.code(201).send(await retainMemory(requireUser(request), request.body)));
  app.get<Identified>(root+'/items/:id', request => getItem(requireUser(request),parse(id,request.params.id)));
  app.patch<Identified>(root+'/items/:id', request => editMemory(requireUser(request),parse(id,request.params.id),request.body));
  app.delete<Identified>(root+'/items/:id', request =>
    forget(requireUser(request),parse(id,request.params.id),parse(expected,request.body).expected_version));
  app.post<Identified>(root+'/items/:id/review', request =>
    reviewMemory(requireUser(request),parse(id,request.params.id),request.body));
  app.post<Identified>(root+'/items/:id/share', request =>
    shareMemory(requireUser(request),parse(id,request.params.id),request.body));
  app.get<Identified>(root+'/items/:id/versions', request =>
    history(requireUser(request),parse(id,request.params.id),parse(before,request.query).before));
  app.get<{Params:{kind:string;targetId:string}}>(root+'/uses/:kind/:targetId', request =>
    uses(requireUser(request), {kind:parse(targetKind,request.params.kind),id:parse(id,request.params.targetId)}));
}
