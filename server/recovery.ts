import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {transaction} from './db.js';
import {config} from './config.js';

/** Caller must authenticate a manager or possess authorized server-shell access. */
export async function issueRecovery(userId:string,actorId:string|null,minutes=30):Promise<{token:string;user_id:string;expires_at:string;recovery_url:string}>{
  const token=randomBytes(32).toString('base64url');
  const expires=await transaction(async(client)=>{
    await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE',[userId]);
    await client.query('UPDATE account_recoveries SET revoked_at=now() WHERE user_id=$1 AND used_at IS NULL AND revoked_at IS NULL',[userId]);
    const {rows}=await client.query(`INSERT INTO account_recoveries(id,user_id,created_by,token_hash,expires_at) VALUES($1,$2,$3,$4,now()+($5::text || ' minutes')::interval) RETURNING expires_at`,[randomUUID(),userId,actorId,createHash('sha256').update(token).digest('hex'),minutes]);
    await client.query('INSERT INTO auth_events(id,actor_id,user_id,action,details) VALUES($1,$2,$3,$4,$5)',[randomUUID(),actorId,userId,'recovery_issued',{source:actorId?'workspace_manager':'server_cli'}]);
    return rows[0].expires_at as string;
  });
  return {token,user_id:userId,expires_at:expires,recovery_url:`${config.clientOrigin}/#recover=${encodeURIComponent(token)}`};
}
