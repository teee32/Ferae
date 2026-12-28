import {db,migrate,closeDb} from './db.js';
import {issueRecovery} from './recovery.js';
import {uuid} from './validation.js';

if(!process.argv.includes('--confirm')){
  process.stderr.write('Usage: node dist-server/recover-owner.js --confirm [--user-id OWNER_UUID]\nThis issues a 30-minute owner login recovery link. It does not unlock encrypted vaults.\n');
  process.exitCode=1;
}else{
  try{
    await migrate();
    const flag=process.argv.indexOf('--user-id');
    const ownerId=flag<0?null:uuid(process.argv[flag+1],'owner id');
    const {rows}=await db.query(`SELECT id FROM users WHERE role='owner' AND active AND ($1::uuid IS NULL OR id=$1)`,[ownerId]);
    if(rows.length!==1) throw new Error('Specify exactly one active owner using --user-id');
    const recovery=await issueRecovery(rows[0].id,null);
    process.stdout.write(`Single-use owner recovery link (expires ${new Date(recovery.expires_at).toISOString()}):\n${recovery.recovery_url}\nKeep this link private. Existing sessions and passkeys are revoked only after successful recovery.\n`);
  }catch(error){process.stderr.write(`${error instanceof Error?error.message:'Recovery failed'}\n`);process.exitCode=1;}
  finally{await closeDb();}
}
