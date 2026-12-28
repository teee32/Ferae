import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  generateRegistrationOptions, verifyRegistrationResponse,
  generateAuthenticationOptions, verifyAuthenticationResponse,
  type RegistrationResponseJSON, type AuthenticationResponseJSON,
  type AuthenticatorTransport,
} from '@simplewebauthn/server';
import { db, transaction, type PoolClient } from './db.js';
import { config } from './config.js';
import { HttpError } from './errors.js';
import { requireManager } from './access.js';
import type { User } from './types.js';
import { object, oneOf, text, uuid } from './validation.js';
import { issueRecovery } from './recovery.js';
import { revokePluginGrants } from './plugins/secret-grants.js';

export const SESSION_COOKIE = 'ferae_session';
const CHALLENGE_COOKIE = 'ferae_challenge';
const previousCookies = { [SESSION_COOKIE]: 'vibe_session', [CHALLENGE_COOKIE]: 'vibe_challenge' };
type AuthCookie = keyof typeof previousCookies;
const cookieOptions = { path: '/', httpOnly: true, sameSite: 'strict' as const, secure: config.secureCookies };

function readCookie(request: FastifyRequest, name: AuthCookie) {
  // Even an empty, expired or revoked current cookie wins. Never try a
  // different account or challenge after checking the selected token.
  return request.cookies[name] ?? request.cookies[previousCookies[name]];
}

function updateCookie(reply: FastifyReply, name: AuthCookie, token?: string) {
  // Replace cookies only at an explicit authentication boundary. A delayed
  // background read must not restore a logged-out session or extend its TTL.
  if (token === undefined) reply.clearCookie(name, cookieOptions);
  else reply.setCookie(name, token, {
    ...cookieOptions, maxAge: name === SESSION_COOKIE ? config.sessionDays * 86400 : 300,
  });
  const previous = previousCookies[name];
  if (reply.request.cookies[previous] !== undefined) reply.clearCookie(previous, cookieOptions);
}

export function hashToken(token: string): string { return createHash('sha256').update(token).digest('hex'); }
// Existing clients bind in-flight requests to this session-specific context.
export function csrfForToken(token: string): string { return createHmac('sha256', Buffer.from(config.masterKey, 'base64')).update(`vibe-csrf:${token}`).digest('base64url'); }
function equal(left: string, right: string): boolean { return timingSafeEqual(Buffer.from(hashToken(left), 'hex'), Buffer.from(hashToken(right), 'hex')); }
function publicUser(row: Record<string, unknown>): User { return { id: String(row.id), workspace_id: String(row.workspace_id), name: String(row.name), role: row.role as User['role'] }; }

export function requireUser(request: FastifyRequest): User {
  if (!request.user) throw new HttpError(401, 'AUTH_REQUIRED', 'Sign in to continue');
  return request.user;
}

async function newSession(client: PoolClient, user: User, request: FastifyRequest): Promise<{ token: string; csrf_token: string }> {
  const token = randomBytes(32).toString('base64url');
  await client.query(`INSERT INTO sessions(id,token_hash,user_id,user_agent,expires_at) VALUES($1,$2,$3,$4,now()+($5::text || ' days')::interval)`, [randomUUID(), hashToken(token), user.id, String(request.headers['user-agent'] ?? '').slice(0,500), config.sessionDays]);
  return { token, csrf_token: csrfForToken(token) };
}

interface Challenge { challenge: string; purpose: string; user_id: string | null; session_id: string | null; payload: Record<string, unknown> }
async function challenge(reply: FastifyReply, purpose: string, expected: string, payload: Record<string, unknown>, request?: FastifyRequest): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  await db.query(`INSERT INTO auth_challenges(token_hash,challenge,purpose,payload,user_id,session_id,expires_at) VALUES($1,$2,$3,$4,$5,$6,now()+interval '5 minutes')`, [hashToken(token), expected, purpose, JSON.stringify({ ...payload, client_origin: reply.request.headers.origin ?? config.publicOrigin }), request?.user?.id ?? null, request?.session?.id ?? null]);
  updateCookie(reply, CHALLENGE_COOKIE, token);
  return token;
}
async function takeChallenge(request: FastifyRequest, reply: FastifyReply, purpose: string, input: unknown): Promise<Challenge> {
  const token = text(input, 'challenge_id', 100);
  const browserToken = readCookie(request, CHALLENGE_COOKIE);
  if (!browserToken || !equal(token, browserToken)) throw new HttpError(400, 'CHALLENGE_INVALID', 'Challenge is not valid for this browser');
  updateCookie(reply, CHALLENGE_COOKIE);
  const { rows } = await db.query(`UPDATE auth_challenges SET used_at=now() WHERE token_hash=$1 AND purpose=$2 AND used_at IS NULL AND expires_at>now() AND (session_id IS NULL OR session_id=$3) RETURNING *`, [hashToken(token), purpose, request.session?.id ?? null]);
  if (!rows[0]) throw new HttpError(400, 'CHALLENGE_EXPIRED', 'Challenge expired or was already used. Please try again');
  const saved = rows[0] as Challenge;
  if ((saved.payload.client_origin ?? config.publicOrigin) !== (request.headers.origin ?? config.publicOrigin))
    throw new HttpError(400, 'CHALLENGE_INVALID', 'Finish the challenge on the client that started it');
  return saved;
}

async function savePasskey(client: PoolClient, userId: string, registration: NonNullable<Awaited<ReturnType<typeof verifyRegistrationResponse>>['registrationInfo']>, name: string): Promise<void> {
  const credential = registration.credential;
  await client.query(`INSERT INTO passkeys(id,user_id,name,public_key,counter,transports,device_type,backed_up) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [credential.id, userId, name || 'Passkey', Buffer.from(credential.publicKey), credential.counter, JSON.stringify(credential.transports ?? []), registration.credentialDeviceType, registration.credentialBackedUp]);
}

async function registrationResult(response: unknown, saved: Challenge) {
  try {
    const verification = await verifyRegistrationResponse({ response: object(response) as unknown as RegistrationResponseJSON, expectedChallenge: saved.challenge, expectedOrigin: String(saved.payload.client_origin ?? config.publicOrigin), expectedRPID: config.rpId, requireUserVerification: true });
    if (!verification.verified || !verification.registrationInfo) throw new Error('Registration was not verified');
    return verification.registrationInfo;
  } catch { throw new HttpError(400, 'PASSKEY_INVALID', 'Passkey registration could not be verified'); }
}

async function authenticate(response: unknown, saved: Challenge): Promise<{ user: User; credential_id: string }> {
  const data = object(response) as unknown as AuthenticationResponseJSON;
  const credentialId = text(data.id, 'credential id', 2048);
  return transaction(async (client) => {
    const { rows } = await client.query(`SELECT k.*,u.id AS uid,u.workspace_id,u.name AS user_name,u.role,u.active FROM passkeys k JOIN users u ON u.id=k.user_id WHERE k.id=$1 FOR UPDATE OF k`, [credentialId]);
    const key = rows[0];
    if (!key || !key.active || (saved.user_id && saved.user_id !== key.user_id) || (saved.payload.credential_id && saved.payload.credential_id !== credentialId)) throw new HttpError(400, 'PASSKEY_INVALID', 'Passkey could not be verified');
    try {
      const result = await verifyAuthenticationResponse({
        response: data,
        expectedChallenge: saved.challenge,
        expectedOrigin: String(saved.payload.client_origin ?? config.publicOrigin),
        expectedRPID: config.rpId,
        requireUserVerification: true,
        credential: { id: key.id, publicKey: new Uint8Array(key.public_key), counter: Number(key.counter), transports: key.transports as AuthenticatorTransport[] },
      });
      if (!result.verified) throw new Error('Not verified');
      await client.query('UPDATE passkeys SET counter=$2,last_used_at=now(),backed_up=$3 WHERE id=$1', [key.id, result.authenticationInfo.newCounter, result.authenticationInfo.credentialBackedUp]);
    } catch { throw new HttpError(400, 'PASSKEY_INVALID', 'Passkey could not be verified'); }
    return { user: publicUser({ id: key.uid, workspace_id: key.workspace_id, name: key.user_name, role: key.role }), credential_id: key.id as string };
  });
}

const genericBody = { type: 'object', additionalProperties: true } as const;
const authSchema = (summary: string) => ({ tags: ['Authentication'], summary, body: genericBody });

export async function registerAuth(app: FastifyInstance): Promise<void> {
  app.decorateRequest('user', null);
  app.decorateRequest('session', null);
  app.addHook('onRequest', async (request) => {
    // These two routes authenticate a project-scoped bearer independently.
    // Never let a browser session accompany it or bypass a browser origin check.
    if ((request.method === 'POST' && request.routeOptions.url === '/api/v1/external/call') ||
        request.routeOptions.url === '/api/v1/external/mcp') {
      if (request.headers.cookie !== undefined || request.headers['sec-fetch-site'] === 'cross-site' ||
          (request.headers.origin !== undefined && request.headers.origin !== config.publicOrigin))
        throw new HttpError(403, 'ORIGIN_REJECTED', 'Use a separate client without session cookies');
      return;
    }
    const token = readCookie(request, SESSION_COOKIE);
    if (token && token.length <= 100) {
      // Authenticate every request. Use the database clock for the five-minute
      // activity window so a busy session does not issue an empty UPDATE per hit.
      const { rows } = await db.query(`SELECT s.id AS session_id,s.token_hash,u.id,u.workspace_id,u.name,u.role,
        s.last_seen_at<now()-interval '5 minutes' AS touch_due
        FROM sessions s JOIN users u ON u.id=s.user_id
        WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>now() AND u.active`, [hashToken(token)]);
      if (rows[0]) {
        request.user = publicUser(rows[0]);
        request.session = { id: rows[0].session_id, token_hash: rows[0].token_hash, csrf_token: csrfForToken(token) };
        if (rows[0].touch_due) {
          // Several clients can observe the same old timestamp before any
          // one of them writes. Only the first eligible UPDATE advances it.
          await db.query(`UPDATE sessions SET last_seen_at=now() WHERE id=$1
            AND revoked_at IS NULL AND expires_at>now() AND last_seen_at<now()-interval '5 minutes'`, [request.session.id]);
        }
      }
    }
    const csrf = request.headers['x-csrf-token'];
    if (!['GET','HEAD','OPTIONS'].includes(request.method)) {
      const source = request.headers.origin;
      if (source !== undefined) {
        if (!config.trustedOrigins.includes(source)) throw new HttpError(403, 'ORIGIN_REJECTED', 'Request origin is not allowed');
      } else if (csrf === undefined) {
        throw new HttpError(403, 'CSRF_REQUIRED', 'Send the configured Origin or your session X-CSRF-Token');
      }
      if (request.headers['sec-fetch-site'] === 'cross-site') throw new HttpError(403, 'ORIGIN_REJECTED', 'Cross-site requests are not allowed');
    }
    // A tab can outlive its login while the browser switches cookies. An
    // explicit session binding must hold even on same-origin requests.
    if (csrf !== undefined && (!request.session || typeof csrf !== 'string' || !equal(csrf, request.session.csrf_token))) {
      throw new HttpError(401, 'SESSION_CHANGED', 'Your session has changed. Reload before continuing.');
    }
  });

  app.get('/api/v1/system/status', { schema: { tags: ['System'], summary: 'Public setup state' } }, async () => {
    const { rows } = await db.query('SELECT EXISTS(SELECT 1 FROM users) AS initialized');
    return { initialized: rows[0].initialized, registration: rows[0].initialized ? 'invitation' : 'bootstrap', public_origin: config.publicOrigin, rp_id: config.rpId };
  });
  app.get('/api/v1/auth/me', async (request) => ({ user: request.user, csrf_token: request.session?.csrf_token ?? null }));

  app.post('/api/v1/auth/register/options', { schema: authSchema('Start invited or controlled bootstrap registration'), config: { rateLimit: { max: 12, timeWindow: '1 minute' } } }, async (request, reply) => {
    const body = object(request.body);
    const name = text(body.name, 'name', 80);
    const { rows } = await db.query('SELECT EXISTS(SELECT 1 FROM users) AS initialized');
    const payload: Record<string, unknown> = { name, user_id: randomUUID() };
    if (!rows[0].initialized) {
      if (!config.bootstrapToken || typeof body.bootstrap_token !== 'string' || !equal(body.bootstrap_token, config.bootstrapToken)) throw new HttpError(403, 'BOOTSTRAP_REQUIRED', 'A valid deployment bootstrap token is required');
      payload.bootstrap = true;
    } else {
      if (typeof body.invitation_token !== 'string') throw new HttpError(403, 'INVITATION_REQUIRED', 'A valid invitation is required');
      const invite = await db.query('SELECT id FROM invitations WHERE token_hash=$1 AND expires_at>now() AND used_at IS NULL AND revoked_at IS NULL', [hashToken(body.invitation_token)]);
      if (!invite.rows[0]) throw new HttpError(403, 'INVITATION_INVALID', 'Invitation is expired or unavailable');
      payload.invitation_id = invite.rows[0].id;
    }
    const options = await generateRegistrationOptions({ rpName: 'Ferae', rpID: config.rpId, userID: new TextEncoder().encode(String(payload.user_id)), userName: name, userDisplayName: name, attestationType: 'none', extensions:{prf:{}}, authenticatorSelection: { residentKey: 'required', userVerification: 'required' } });
    const challenge_id = await challenge(reply, 'register', options.challenge, payload);
    return { options, challenge_id };
  });
  app.post('/api/v1/auth/register/verify', { schema: authSchema('Verify registration and create session') }, async (request, reply) => {
    const body = object(request.body);
    const saved = await takeChallenge(request, reply, 'register', body.challenge_id);
    const verified = await registrationResult(body.response, saved);
    const result = await transaction(async (client) => {
      let workspaceId: string;
      let role: User['role'];
      if (saved.payload.bootstrap) {
        await client.query('SELECT pg_advisory_xact_lock(7631002)');
        if ((await client.query('SELECT 1 FROM users LIMIT 1')).rowCount) throw new HttpError(409, 'ALREADY_INITIALIZED', 'The workspace has already been initialized');
        workspaceId = randomUUID(); role = 'owner';
        await client.query('INSERT INTO workspaces(id,name) VALUES($1,$2)', [workspaceId, 'Research workspace']);
      } else {
        const invitation = await client.query(`UPDATE invitations SET used_at=now() WHERE id=$1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at>now() RETURNING workspace_id,role`, [saved.payload.invitation_id]);
        if (!invitation.rows[0]) throw new HttpError(403, 'INVITATION_INVALID', 'Invitation is expired or unavailable');
        workspaceId = invitation.rows[0].workspace_id; role = invitation.rows[0].role;
      }
      const user: User = { id: String(saved.payload.user_id), workspace_id: workspaceId, name: String(saved.payload.name), role };
      await client.query('INSERT INTO users(id,workspace_id,name,role) VALUES($1,$2,$3,$4)', [user.id,user.workspace_id,user.name,user.role]);
      await savePasskey(client, user.id, verified, 'First passkey');
      return { user, session: await newSession(client,user,request) };
    });
    updateCookie(reply, SESSION_COOKIE, result.session.token);
    return { user: result.user, csrf_token: result.session.csrf_token };
  });

  app.post('/api/v1/auth/login/options', { schema: authSchema('Start discoverable passkey login'), config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (_request, reply) => {
    const options = await generateAuthenticationOptions({ rpID: config.rpId, userVerification: 'required' });
    return { options, challenge_id: await challenge(reply, 'login', options.challenge, {}) };
  });
  app.post('/api/v1/auth/recovery/options', {schema:authSchema('Start an expiring account recovery'),config:{rateLimit:{max:10,timeWindow:'1 minute'}}},async(request,reply)=>{
    const body=object(request.body);const token=text(body.recovery_token,'recovery_token',100);
    const {rows}=await db.query(`SELECT r.id,u.id AS user_id,u.name FROM account_recoveries r JOIN users u ON u.id=r.user_id WHERE r.token_hash=$1 AND r.used_at IS NULL AND r.revoked_at IS NULL AND r.expires_at>now() AND u.active`,[hashToken(token)]);
    if(!rows[0]) throw new HttpError(403,'RECOVERY_INVALID','Recovery link is expired or unavailable');
    const row=rows[0];
    const options=await generateRegistrationOptions({rpName:'Ferae',rpID:config.rpId,userID:new TextEncoder().encode(row.user_id),userName:row.name,attestationType:'none',extensions:{prf:{}},authenticatorSelection:{residentKey:'required',userVerification:'required'}});
    return {options,challenge_id:await challenge(reply,'recovery',options.challenge,{recovery_id:row.id,user_id:row.user_id})};
  });
  app.post('/api/v1/auth/recovery/verify', {schema:authSchema('Replace lost login credentials without unlocking encrypted vaults')},async(request,reply)=>{
    const body=object(request.body);const saved=await takeChallenge(request,reply,'recovery',body.challenge_id);
    const verified=await registrationResult(body.response,saved);
    const result=await transaction(async(client)=>{
      const recovered=await client.query(`UPDATE account_recoveries SET used_at=now() WHERE id=$1 AND user_id=$2 AND used_at IS NULL AND revoked_at IS NULL AND expires_at>now() RETURNING user_id`,[saved.payload.recovery_id,saved.payload.user_id]);
      if(!recovered.rows[0]) throw new HttpError(403,'RECOVERY_INVALID','Recovery link is expired or unavailable');
      const account=await client.query('SELECT id,workspace_id,name,role FROM users WHERE id=$1 AND active FOR UPDATE',[recovered.rows[0].user_id]);
      if(!account.rows[0]) throw new HttpError(403,'RECOVERY_INVALID','Account is unavailable');
      const user=publicUser(account.rows[0]);
      await client.query('DELETE FROM passkeys WHERE user_id=$1',[user.id]);
      await savePasskey(client,user.id,verified,'Recovered passkey');
      await client.query('UPDATE sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL',[user.id]);
      await client.query('UPDATE execution_grants SET revoked_at=now(),encrypted_key=NULL WHERE created_by=$1 AND revoked_at IS NULL',[user.id]);
      await revokePluginGrants(client,user.id);
      await client.query('UPDATE account_recoveries SET revoked_at=now() WHERE user_id=$1 AND id<>$2 AND revoked_at IS NULL',[user.id,saved.payload.recovery_id]);
      await client.query('INSERT INTO auth_events(id,user_id,action) VALUES($1,$2,$3)',[randomUUID(),user.id,'account_recovered']);
      return {user,session:await newSession(client,user,request)};
    });
    updateCookie(reply, SESSION_COOKIE, result.session.token);
    return {user:result.user,csrf_token:result.session.csrf_token};
  });
  app.post('/api/v1/auth/login/verify', { schema: authSchema('Verify passkey login') }, async (request, reply) => {
    const body = object(request.body);
    const saved = await takeChallenge(request, reply, 'login', body.challenge_id);
    const { user } = await authenticate(body.response, saved);
    const session = await transaction((client) => newSession(client,user,request));
    updateCookie(reply, SESSION_COOKIE, session.token);
    return { user, csrf_token: session.csrf_token };
  });
  app.post('/api/v1/auth/logout', async (request, reply) => {
    if (request.session) await db.query('UPDATE sessions SET revoked_at=now() WHERE id=$1', [request.session.id]);
    updateCookie(reply, SESSION_COOKIE);
    return { logged_out: true };
  });
  app.post('/api/v1/auth/logout-all', async (request, reply) => {
    const user = requireUser(request);
    await db.query('UPDATE sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL', [user.id]);
    updateCookie(reply, SESSION_COOKIE);
    return { logged_out: true };
  });
  app.get('/api/v1/auth/sessions', async (request) => {
    const user = requireUser(request);
    const result = await db.query('SELECT id,user_agent,created_at,last_seen_at,expires_at FROM sessions WHERE user_id=$1 AND revoked_at IS NULL AND expires_at>now() ORDER BY created_at DESC', [user.id]);
    return { items: result.rows.map((row) => ({ ...row, current: row.id === request.session?.id })) };
  });
  app.delete<{ Params: { id: string } }>('/api/v1/auth/sessions/:id', async (request, reply) => {
    const user = requireUser(request);
    await db.query('UPDATE sessions SET revoked_at=now() WHERE id=$1 AND user_id=$2', [uuid(request.params.id),user.id]);
    if (request.params.id === request.session?.id) updateCookie(reply, SESSION_COOKIE);
    return { revoked: true };
  });

  app.get('/api/v1/auth/passkeys', async (request) => {
    const user = requireUser(request);
    const { rows } = await db.query('SELECT id,id AS credential_id,name,created_at,last_used_at,backed_up,device_type FROM passkeys WHERE user_id=$1 ORDER BY created_at', [user.id]);
    return { items: rows };
  });
  app.post('/api/v1/auth/passkeys/options', { schema: authSchema('Add another passkey to the signed-in account') }, async (request, reply) => {
    const user = requireUser(request);
    const body = object(request.body ?? {});
    const name = body.name === undefined ? 'Passkey' : text(body.name,'name',80);
    const { rows } = await db.query('SELECT id,transports FROM passkeys WHERE user_id=$1', [user.id]);
    const options = await generateRegistrationOptions({ rpName:'Ferae',rpID:config.rpId,userID:new TextEncoder().encode(user.id),userName:user.name,attestationType:'none',extensions:{prf:{}},excludeCredentials:rows.map((row)=>({id:row.id,transports:row.transports})),authenticatorSelection:{residentKey:'required',userVerification:'required'} });
    return { options, challenge_id: await challenge(reply,'add_passkey',options.challenge,{name},request) };
  });
  app.post('/api/v1/auth/passkeys/verify', { schema: authSchema('Verify additional passkey') }, async (request,reply) => {
    const user = requireUser(request); const body=object(request.body);
    const saved=await takeChallenge(request,reply,'add_passkey',body.challenge_id);
    if (saved.user_id!==user.id) throw new HttpError(403,'PASSKEY_INVALID','Passkey belongs to another account');
    const result=await registrationResult(body.response,saved);
    await transaction((client)=>savePasskey(client,user.id,result,String(saved.payload.name)));
    return { user,csrf_token:request.session!.csrf_token,credential_id:result.credential.id };
  });
  app.patch<{Params:{id:string}}>('/api/v1/auth/passkeys/:id',async(request)=>{
    const user=requireUser(request);const body=object(request.body);
    const result=await db.query('UPDATE passkeys SET name=$3 WHERE id=$1 AND user_id=$2 RETURNING id,name',[request.params.id,user.id,text(body.name,'name',80)]);
    if(!result.rows[0]) throw new HttpError(404,'PASSKEY_NOT_FOUND','Passkey not found');
    return result.rows[0];
  });
  app.delete<{Params:{id:string}}>('/api/v1/auth/passkeys/:id',async(request)=>{
    const user=requireUser(request);
    await transaction(async(client)=>{
      await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[user.id]);
      const keys=await client.query('SELECT id FROM passkeys WHERE user_id=$1',[user.id]);
      if(!keys.rows.some((key)=>key.id===request.params.id)) throw new HttpError(404,'PASSKEY_NOT_FOUND','Passkey not found');
      if(keys.rows.length<=1) throw new HttpError(409,'LAST_PASSKEY','Add a replacement passkey before removing the last one');
      await client.query('DELETE FROM passkeys WHERE id=$1 AND user_id=$2',[request.params.id,user.id]);
    });
    return {deleted:true};
  });
  app.post('/api/v1/auth/unlock/options', {schema:authSchema('Verify the signed-in owner before unlocking a client-side vault')}, async(request,reply)=>{
    const user=requireUser(request);const body=object(request.body);
    const key=await db.query('SELECT id,transports FROM passkeys WHERE id=$1 AND user_id=$2',[text(body.credential_id,'credential_id',2048),user.id]);
    if(!key.rows[0]) throw new HttpError(404,'PASSKEY_NOT_FOUND','Passkey not found');
    const options=await generateAuthenticationOptions({rpID:config.rpId,userVerification:'required',allowCredentials:[{id:key.rows[0].id,transports:key.rows[0].transports}]});
    return {options,challenge_id:await challenge(reply,'unlock',options.challenge,{credential_id:key.rows[0].id},request)};
  });
  app.post('/api/v1/auth/unlock/verify', {schema:authSchema('Verify a vault unlock assertion without receiving PRF output')}, async(request,reply)=>{
    const user=requireUser(request);const body=object(request.body);
    const saved=await takeChallenge(request,reply,'unlock',body.challenge_id);
    const result=await authenticate(body.response,saved);
    if(result.user.id!==user.id) throw new HttpError(403,'PASSKEY_INVALID','Passkey belongs to another account');
    return {verified:true,user_id:user.id,credential_id:result.credential_id};
  });

  app.get('/api/v1/invitations',async(request)=>{
    const user=requireUser(request);requireManager(user);
    const {rows}=await db.query('SELECT id,role,created_by,created_at,expires_at,used_at,revoked_at FROM invitations WHERE workspace_id=$1 ORDER BY created_at DESC',[user.workspace_id]);
    return {items:rows};
  });
  app.post('/api/v1/invitations',async(request)=>{
    const user=requireUser(request);requireManager(user);const body=object(request.body);
    const role=oneOf(body.role??'member',['admin','member','viewer'] as const,'role');
    if(role==='admin'&&user.role!=='owner') throw new HttpError(403,'OWNER_REQUIRED','Only the owner can invite administrators');
    const days=body.expires_in_days??7;
    if(typeof days!=='number'||!Number.isInteger(days)||days<1||days>30) throw new HttpError(400,'INVALID_EXPIRY','Invitation expiry must be 1 to 30 days');
    const token=randomBytes(32).toString('base64url');const id=randomUUID();
    const {rows}=await db.query(`INSERT INTO invitations(id,workspace_id,token_hash,role,created_by,expires_at) VALUES($1,$2,$3,$4,$5,now()+($6::text || ' days')::interval) RETURNING id,role,expires_at`,[id,user.workspace_id,hashToken(token),role,user.id,days]);
    return {...rows[0],token};
  });
  app.delete<{Params:{id:string}}>('/api/v1/invitations/:id',async(request)=>{
    const user=requireUser(request);requireManager(user);
    await db.query('UPDATE invitations SET revoked_at=now() WHERE id=$1 AND workspace_id=$2',[uuid(request.params.id),user.workspace_id]);
    return {revoked:true};
  });
  app.get('/api/v1/members',async(request)=>{
    const user=requireUser(request);
    const {rows}=await db.query('SELECT id,workspace_id,name,role,active,created_at FROM users WHERE workspace_id=$1 ORDER BY created_at',[user.workspace_id]);
    return {items:rows};
  });
  app.post<{Params:{id:string}}>('/api/v1/members/:id/recovery',async(request)=>{
    const user=requireUser(request);requireManager(user);const body=object(request.body??{});
    const {rows}=await db.query('SELECT id,role FROM users WHERE id=$1 AND workspace_id=$2 AND active',[uuid(request.params.id),user.workspace_id]);
    if(!rows[0]) throw new HttpError(404,'MEMBER_NOT_FOUND','Active workspace member not found');
    if(user.role!=='owner'&&['owner','admin'].includes(rows[0].role)) throw new HttpError(403,'OWNER_REQUIRED','Only the owner can recover administrator accounts');
    const minutes=body.expires_in_minutes??30;
    if(typeof minutes!=='number'||!Number.isInteger(minutes)||minutes<5||minutes>60) throw new HttpError(400,'INVALID_EXPIRY','Recovery expiry must be 5 to 60 minutes');
    return issueRecovery(rows[0].id,user.id,minutes);
  });
  app.patch<{Params:{id:string}}>('/api/v1/members/:id',async(request)=>{
    const user=requireUser(request);requireManager(user);const body=object(request.body);
    return transaction(async(client)=>{
      const {rows}=await client.query('SELECT * FROM users WHERE id=$1 AND workspace_id=$2 FOR UPDATE',[uuid(request.params.id),user.workspace_id]);
      const member=rows[0];if(!member) throw new HttpError(404,'MEMBER_NOT_FOUND','Member not found');
      if(member.role==='owner'||(member.role==='admin'&&user.role!=='owner')) throw new HttpError(403,'OWNER_REQUIRED','This account cannot be changed here');
      const role=body.role===undefined?member.role:oneOf(body.role,['admin','member','viewer'] as const,'role');
      if(role==='admin'&&user.role!=='owner') throw new HttpError(403,'OWNER_REQUIRED','Only the owner can appoint administrators');
      const active=body.active===undefined?member.active:body.active;
      if(typeof active!=='boolean') throw new HttpError(400,'INVALID_FIELD','Invalid active state');
      const name=body.name===undefined?member.name:text(body.name,'name',80);
      const updated=await client.query('UPDATE users SET role=$3,active=$4,name=$5 WHERE id=$1 AND workspace_id=$2 RETURNING id,workspace_id,name,role,active,created_at',[member.id,user.workspace_id,role,active,name]);
      if(!active||role!==member.role) await client.query('UPDATE sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL',[member.id]);
      if(!active||(member.role==='admin'&&role!=='admin')) await revokePluginGrants(client,member.id);
      if(!active) await client.query('UPDATE execution_grants SET revoked_at=now(),encrypted_key=NULL WHERE created_by=$1 AND revoked_at IS NULL',[member.id]);
      return updated.rows[0];
    });
  });
}
